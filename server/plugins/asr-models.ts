// On-device ASR model management endpoints — users download/delete models from
// Settings → 本地模型 → 本地转写. Downloads reuse hf-proxy's multi-source
// accelerated fetch into the shared disk cache; progress is per-file
// granularity (bytes of completed files / total bytes).
//
//   GET  /api/asr-models              → catalog + per-model, per-engine downloaded state;
//                                       files not hashed yet count when their size matches
//                                       (?verify=1 waits for their hash, ?refresh=1 hashes
//                                       every file again)
//   POST /api/asr-models/download     → { id } start background download
//   GET  /api/asr-models/download/:id → task status { status, progress, … }
//   POST /api/asr-models/delete       → { id } remove cached files
import type { Plugin } from 'vite';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ASR_MODELS,
  asrModelEntry,
  type AsrDownloadTask,
  type AsrModelEntry,
  type AsrModelFile,
} from '../../shared/asr-models.ts';
import {
  GGML_SOURCE_MODEL_ID, ggmlCachePath, legacyGgmlCachePath, resolveGgmlPath,
} from '../../shared/asr-ggml-cache.ts';
import { editorCredentialAuthorized } from '../editor-auth.ts';
import { downloadModelFile, modelCacheDir, type ProxyTarget } from './hf-proxy.ts';

const MAX_JSON = 8 * 1024;

const tasks = new Map<string, AsrDownloadTask>();
/** Last sha256 verdict per file group, reused while the files' stat fingerprint holds. */
const inspections = new Map<string, { fingerprint: string; verified: boolean }>();
/** Startup reads the catalog; the first hash of its files waits until startup is over. */
const BACKGROUND_VERIFY_DELAY_MS = 30_000;
/** Listed on size alone, waiting for their hash in the background. */
const unverified = new Map<string, () => Promise<unknown>>();
/** Hashing in progress per `marker\0fingerprint`, shared by every concurrent caller. */
const hashing = new Map<string, Promise<boolean>>();

/**
 * Per-engine readiness of one tier. Each flag means every file of that group is
 * present with its catalog size and sha256.
 */
export interface AsrModelInspection {
  /** The ONNX export the browser (transformers.js) engine loads. */
  readonly onnxDownloaded: boolean;
  /** The GGML companion desktop whisper.cpp loads; false for a tier without one. */
  readonly ggmlDownloaded: boolean;
  /** Every file the tier lists. The only flag clients had before #168; kept for them. */
  readonly downloaded: boolean;
  /** Bytes of the verified groups. */
  readonly bytes: number;
}

/**
 * Where a file group's passing verdict is kept between launches: hashing reads
 * every byte, which took 31 s of cold disk reads per launch for one large tier.
 * Also the group's in-memory key.
 */
function verdictPath(cacheDir: string, entry: AsrModelEntry, group: 'onnx' | 'ggml'): string {
  return join(cacheDir, '.verified', group, ...entry.modelId.split('/'));
}

async function forgetInspections(cacheDir: string, entry: AsrModelEntry): Promise<void> {
  for (const group of ['onnx', 'ggml'] as const) {
    const marker = verdictPath(cacheDir, entry, group);
    inspections.delete(marker);
    await rm(marker, { force: true });
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function requireAsrMutation(req: IncomingMessage, res: ServerResponse): boolean {
  if (!editorCredentialAuthorized(req, true)) {
    req.resume();
    sendJson(res, 401, { error: 'editor credential required' });
    return false;
  }
  const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0]!.trim().toLowerCase();
  if (contentType === 'application/json') return true;
  req.resume();
  sendJson(res, 415, { error: 'content-type must be application/json' });
  return false;
}

function readJson(req: IncomingMessage, max = MAX_JSON): Promise<Record<string, unknown>> {
  const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size > max) {
      reject(new Error('body too large'));
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    try {
      resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>);
    } catch (error) {
      reject(error);
    }
  });
  req.on('error', reject);
  return promise;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Native ASR request canceled', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

async function modelFileVerified(
  path: string,
  file: Pick<AsrModelFile, 'sizeBytes' | 'sha256'>,
): Promise<boolean> {
  try {
    if ((await stat(path)).size !== file.sizeBytes) return false;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex') === file.sha256;
  } catch {
    return false;
  }
}

/** Settle with `work`, or reject as soon as `signal` aborts; `work` itself keeps running. */
async function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  throwIfAborted(signal);
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => aborted.reject(abortError(signal));
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Hash the group, unless an earlier launch already passed these exact files. */
async function hashFiles(
  marker: string,
  fingerprint: string,
  files: readonly AsrModelDownload[],
): Promise<boolean> {
  const passed = await readFile(marker, 'utf8').catch(() => '') === fingerprint;
  let verified = true;
  if (!passed) {
    // One file at a time: parallel reads fill libuv's four threads, which also serve static assets.
    for (const file of files) verified = verified && await modelFileVerified(file.destination, file);
  }
  inspections.set(marker, { fingerprint, verified });
  if (verified && !passed) {
    // Best-effort: without the marker the next launch only hashes again.
    await mkdir(dirname(marker), { recursive: true })
      .then(() => writeFile(marker, fingerprint)).catch(() => undefined);
  }
  return verified;
}

/** Hash the files that were listed on size alone, one tier after another. */
function verifyInBackground(key: string, verify: () => Promise<unknown>): void {
  if (unverified.size === 0) {
    setTimeout(() => {
      void (async () => {
        for (const [listed, run] of unverified) {
          await run().catch(() => undefined);
          unverified.delete(listed);
        }
      })();
    }, BACKGROUND_VERIFY_DELAY_MS).unref();
  }
  if (!unverified.has(key)) unverified.set(key, verify);
}

/**
 * Whether every file is present with its catalog size and sha256. Hashing is
 * skipped while the files' stat fingerprint matches the last verdict in `marker`.
 * With `onUnverified`, files that still need a hash count as present and are
 * reported there instead.
 */
async function filesVerified(
  marker: string,
  files: readonly AsrModelDownload[],
  signal?: AbortSignal,
  onUnverified?: () => void,
): Promise<boolean> {
  const stats: string[] = [];
  for (const file of files) {
    throwIfAborted(signal);
    try {
      const info = await stat(file.destination);
      throwIfAborted(signal);
      if (!info.isFile() || info.size !== file.sizeBytes) return false;
      // The digest is part of the fingerprint: a catalog update must hash again.
      stats.push(`${file.destination}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${file.sha256}`);
    } catch {
      throwIfAborted(signal);
      return false;
    }
  }
  throwIfAborted(signal);
  const fingerprint = stats.join('|');
  const cached = inspections.get(marker);
  if (cached?.fingerprint === fingerprint) return cached.verified;
  if (onUnverified && await readFile(marker, 'utf8').catch(() => '') !== fingerprint) {
    onUnverified();
    return true;
  }
  const flightKey = `${marker}\0${fingerprint}`;
  let flight = hashing.get(flightKey);
  if (!flight) {
    flight = hashFiles(marker, fingerprint, files).finally(() => hashing.delete(flightKey));
    hashing.set(flightKey, flight);
  }
  // One caller giving up must not cancel the hash the others are waiting for.
  return untilAborted(flight, signal);
}

function totalBytes(files: readonly AsrModelDownload[]): number {
  return files.reduce((total, file) => total + file.sizeBytes, 0);
}

export async function inspectAsrModel(
  entry: AsrModelEntry,
  cacheDir = modelCacheDir(),
  signal?: AbortSignal,
  onUnverified?: () => void,
): Promise<AsrModelInspection> {
  throwIfAborted(signal);
  // Adopt a companion an older build stranded before checking it.
  if (entry.ggmlFile) resolveGgmlPath(cacheDir, entry.ggmlFile.fileName);
  const files = asrModelDownloads(entry, cacheDir);
  const onnx = files.filter((file) => file.target.modelId === entry.modelId);
  const ggml = files.filter((file) => file.target.modelId === GGML_SOURCE_MODEL_ID);
  // Each engine is judged on its own files only: a missing companion must not
  // hide a complete ONNX export from the browser engine, nor the reverse (#168).
  const [onnxDownloaded, ggmlDownloaded] = await Promise.all([
    filesVerified(verdictPath(cacheDir, entry, 'onnx'), onnx, signal, onUnverified),
    ggml.length > 0 ? filesVerified(verdictPath(cacheDir, entry, 'ggml'), ggml, signal, onUnverified) : false,
  ]);
  return {
    onnxDownloaded,
    ggmlDownloaded,
    downloaded: onnxDownloaded && (ggmlDownloaded || ggml.length === 0),
    bytes: (onnxDownloaded ? totalBytes(onnx) : 0) + (ggmlDownloaded ? totalBytes(ggml) : 0),
  };
}

/**
 * Without `waitForHash`, files not hashed yet are listed as downloaded when their sizes match.
 * That is enough for a listing, because the downloader has already checked their digest;
 * a transcription waits.
 */
function catalogState(cacheDir = modelCacheDir(), waitForHash = false): Promise<Array<AsrModelInspection & {
  id: string; modelId: string; label: string; sizeLabel: string; language: string;
  task?: AsrDownloadTask;
}>> {
  return Promise.all(ASR_MODELS.map(async (entry) => {
    const state = await inspectAsrModel(entry, cacheDir, undefined, waitForHash ? undefined : () => {
      verifyInBackground(`${cacheDir}\0${entry.id}`, () => inspectAsrModel(entry, cacheDir));
    });
    return {
      id: entry.id,
      modelId: entry.modelId,
      label: entry.label,
      sizeLabel: entry.sizeLabel,
      language: entry.language,
      downloaded: state.downloaded,
      onnxDownloaded: state.onnxDownloaded,
      ggmlDownloaded: state.ggmlDownloaded,
      bytes: state.bytes,
      task: tasks.get(entry.id),
    };
  }));
}

/** One catalog file: where the downloader fetches it from and writes it to. */
export interface AsrModelDownload {
  readonly target: ProxyTarget;
  /** Always explicit, and always the path the inspection and the desktop worker read. */
  readonly destination: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

/**
 * Every file of a tier in download order: the browser engine's ONNX export,
 * then the whisper.cpp companion. The companion comes from another repo, so
 * hf-proxy's default destination — derived from the source repo id — is
 * `<cache>/ggerganov/whisper.cpp/`, a directory no reader looks in. Leaving it
 * implicit is how every GGML tier stayed "not downloaded" from v0.2.2 to v0.2.14.
 */
export function asrModelDownloads(entry: AsrModelEntry, cacheDir: string): AsrModelDownload[] {
  const downloads: AsrModelDownload[] = entry.files.map((file) => ({
    target: { modelId: entry.modelId, revision: entry.revision, filePath: file.path },
    destination: join(cacheDir, entry.modelId, ...file.path.split('/')),
    sizeBytes: file.sizeBytes,
    sha256: file.sha256,
  }));
  const ggml = entry.ggmlFile;
  if (!ggml) return downloads;
  return [...downloads, {
    target: { modelId: GGML_SOURCE_MODEL_ID, revision: ggml.revision, filePath: ggml.fileName },
    destination: ggmlCachePath(cacheDir, ggml.fileName),
    sizeBytes: ggml.sizeBytes,
    sha256: ggml.sha256,
  }];
}

/** Fetch the files of `entry` that are missing or fail verification. */
async function downloadAsrModel(
  entry: AsrModelEntry,
  task: AsrDownloadTask,
  cacheDir: string,
  download: typeof downloadModelFile,
): Promise<void> {
  // Adopt a companion an older build stranded before deciding to re-fetch it.
  if (entry.ggmlFile) resolveGgmlPath(cacheDir, entry.ggmlFile.fileName);
  for (const file of asrModelDownloads(entry, cacheDir)) {
    if (!(await modelFileVerified(file.destination, file))) {
      await rm(file.destination, { force: true });
      await download(file.target, file.destination, {
        expectedBytes: file.sizeBytes, expectedSha256: file.sha256,
      });
    }
    task.filesDone += 1;
    task.bytesDone += file.sizeBytes;
  }
}

function newDownloadTask(entry: AsrModelEntry): AsrDownloadTask {
  const ggml = entry.ggmlFile;
  return {
    id: entry.id,
    status: 'downloading',
    bytesDone: 0,
    bytesTotal: entry.files.reduce((total, file) => total + file.sizeBytes, 0)
      + (ggml ? ggml.sizeBytes : 0),
    filesDone: 0,
    filesTotal: entry.files.length + (ggml ? 1 : 0),
  };
}

async function startDownload(id: string): Promise<AsrDownloadTask> {
  const entry = asrModelEntry(id);
  if (!entry) throw new Error(`unknown model ${id}`);
  const existing = tasks.get(id);
  if (existing && existing.status === 'downloading') return existing;
  const task = newDownloadTask(entry);
  tasks.set(id, task);
  void forgetInspections(modelCacheDir(), entry).then(() =>
    downloadAsrModel(entry, task, modelCacheDir(), downloadModelFile)).then(() => {
    task.status = 'done';
  }, (error: unknown) => {
    task.status = 'error';
    task.error = error instanceof Error ? error.message : String(error);
  });
  return task;
}

async function deleteModel(id: string): Promise<boolean> {
  const entry = asrModelEntry(id);
  if (!entry) throw new Error(`unknown model ${id}`);
  const task = tasks.get(id);
  if (task?.status === 'downloading') throw new Error(`model ${id} is downloading`);
  await rm(join(modelCacheDir(), entry.modelId), { recursive: true, force: true });
  if (entry.ggmlFile) {
    await rm(resolveGgmlPath(modelCacheDir(), entry.ggmlFile.fileName), { force: true });
    await rm(legacyGgmlCachePath(modelCacheDir(), entry.ggmlFile.fileName), { force: true });
  }
  tasks.delete(id);
  await forgetInspections(modelCacheDir(), entry);
  return true;
}

export async function handleAsrModelsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  if (pathname === '/api/asr-models' && req.method === 'GET') {
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const refresh = query.get('refresh') === '1';
    if (refresh) {
      await Promise.all(ASR_MODELS.map((entry) => forgetInspections(modelCacheDir(), entry)));
    }
    sendJson(res, 200, { models: await catalogState(modelCacheDir(), refresh || query.get('verify') === '1') });
    return;
  }
  if (pathname === '/api/asr-models/download' && req.method === 'POST') {
    if (!requireAsrMutation(req, res)) return;
    try {
      const body = await readJson(req);
      const id = String(body.id ?? '');
      const task = await startDownload(id);
      sendJson(res, 200, { ok: true, task });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  const dlMatch = /^\/api\/asr-models\/download\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (dlMatch && req.method === 'GET') {
    const task = tasks.get(dlMatch[1]);
    sendJson(res, 200, task ?? { status: 'idle' });
    return;
  }
  if (pathname === '/api/asr-models/delete' && req.method === 'POST') {
    if (!requireAsrMutation(req, res)) return;
    try {
      const body = await readJson(req);
      await deleteModel(String(body.id ?? ''));
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  sendJson(res, 404, { error: 'not found' });
}

export function asrModelsPlugin(): Plugin {
  return {
    name: 'openchatcut-asr-models',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0] ?? '';
        if (!pathname.startsWith('/api/asr-models')) {
          next();
          return;
        }
        void handleAsrModelsRequest(req, res, pathname).catch((error) => {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        });
      });
    },
  };
}

/** Test seam: reset in-memory tasks and integrity inspections. */
export function __resetAsrTasks(): void {
  tasks.clear();
  inspections.clear();
  unverified.clear();
}

/** Test seam: the GET /api/asr-models rows for `cacheDir`, with `waitForHash` those of ?verify=1. */
export function __asrCatalogForVerify(cacheDir: string, waitForHash = false): ReturnType<typeof catalogState> {
  return catalogState(cacheDir, waitForHash);
}

/** Test seam: run the real download routine against `cacheDir` with a stand-in transport. */
export async function __downloadAsrModelForVerify(
  entry: AsrModelEntry,
  cacheDir: string,
  download: typeof downloadModelFile,
): Promise<AsrDownloadTask> {
  const task = newDownloadTask(entry);
  await downloadAsrModel(entry, task, cacheDir, download);
  return task;
}
