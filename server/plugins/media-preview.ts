import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { isSafeUploadName, resolveUploadFile, serveDiskFile, uploadDir, uploadReadDirs } from '../media-dir.ts';
import { derivativeQueue, type DerivativePriority, type DerivativeWork } from '../derivative-queue.ts';
import { handlePreviewProxy, handlePreviewProxyFile } from '../preview-proxy.ts';
import { capturePreviewGenerationEpoch, invalidatePreviewGenerations, isPreviewGenerationCurrent } from '../preview-cache-epoch.ts';
import { editorCredentialAuthorized } from '../editor-auth.ts';
import { buildFilmstripBatched } from '../frame-grid.ts';
import { PEAKS_PER_SECOND, probe, computePeaks, buildFilmstrip, buildFrame } from './media-preview-transforms.ts';

const PREVIEW_TRANSFORM_VERSION = 'preview-v3';
const DEFAULT_PREVIEW_MAX_BYTES = 10 * 1024 ** 3;
/** Just built or served: evicting these only makes the client rebuild them. */
const PREVIEW_RECENT_MS = 10 * 60_000;
/** Longer than any build may run (PROXY_TIMEOUT_MS is 30 min), so an older temp
 * was abandoned by a crash or quit, possibly in another server process. */
const PREVIEW_TEMP_STALE_MS = 60 * 60_000;
const PREVIEW_TEMP_NAME = /\.[0-9a-f-]{36}\.tmp\.\w+$/;
const PREVIEW_GC_INTERVAL_MS = 5 * 60_000;
const PREVIEW_PRUNE_DEBOUNCE_MS = 5_000;
const activePreviewPaths = new Set<string>();
let pruneTimer: ReturnType<typeof setTimeout> | null = null;
let pruneRunning = false;
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}
/** Derivative endpoints spawn ffmpeg/ffprobe per request; gate them on the
 * same loopback + local-Host shape as the media reads they derive from. */
function requireEditorRead(req: IncomingMessage, res: ServerResponse): boolean {
  if (editorCredentialAuthorized(req, false)) return true;
  req.resume();
  sendJson(res, 403, { error: 'local editor request required' });
  return false;
}
function uploadNameFromSrc(src: string): string | null {
  const clean = decodeURIComponent((src.split('?')[0] ?? '').trim());
  const m = clean.match(/^\/media\/uploads\/([^/]+)$/);
  if (!m) return null;
  return isSafeUploadName(m[1]) ? m[1] : null;
}
function previewDir(root = uploadDir()): string {
  return join(root, '.preview');
}

export interface PreviewSourceFingerprint { size: number; mtimeMs: number }

export function previewFingerprint(source: PreviewSourceFingerprint): string {
  return `${PREVIEW_TRANSFORM_VERSION}-${Math.max(0, Math.floor(source.size))}-${Math.max(0, Math.floor(source.mtimeMs * 1000))}`;
}

export function previewCachePath(
  name: string,
  source: PreviewSourceFingerprint,
  kind: string,
  ext: string,
): string {
  const safeName = name.replace(/[^a-zA-Z0-9_.-]/g, '_');
  return join(previewDir(), `${safeName}.${previewFingerprint(source)}.${kind}.${ext}`);
}

export interface PreviewCacheEntry { path: string; bytes: number; lastAccessedAt: number }

export function selectPreviewEvictions(
  entries: PreviewCacheEntry[],
  maxBytes: number,
  protectedPaths: ReadonlySet<string> = new Set(),
  protectedSince = Infinity,
): string[] {
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const removed: string[] = [];
  for (const entry of [...entries].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)) {
    if (total <= maxBytes) break;
    if (protectedPaths.has(entry.path) || entry.lastAccessedAt >= protectedSince) continue;
    removed.push(entry.path);
    total -= entry.bytes;
  }
  return removed;
}

function previewMaxBytes(): number {
  const value = Number(process.env.MEDIA_PREVIEW_MAX_BYTES);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_PREVIEW_MAX_BYTES;
}

function isPreviewDerivative(name: string): boolean {
  return /\.(?:peaks\.json|strip\.jpg|frame-\d+\.jpg|poster\.jpg|proxy\.mp4|proxy-status\.json)$/.test(name);
}

async function previewEntries(): Promise<PreviewCacheEntry[]> {
  const entries: PreviewCacheEntry[] = [];
  for (const root of uploadReadDirs()) {
    const dir = previewDir(root);
    const names = await readdir(dir).catch(() => [] as string[]);
    const rows = await Promise.all(names.filter(isPreviewDerivative).map(async (name) => {
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      return info?.isFile() ? { path, bytes: info.size, lastAccessedAt: info.mtimeMs } : null;
    }));
    entries.push(...rows.filter((entry): entry is PreviewCacheEntry => entry !== null));
  }
  return entries;
}

async function sweepStalePreviewTemps(): Promise<void> {
  for (const root of uploadReadDirs()) {
    const dir = previewDir(root);
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(names.filter((name) => PREVIEW_TEMP_NAME.test(name)).map(async (name) => {
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (!info || Date.now() - info.mtimeMs < PREVIEW_TEMP_STALE_MS || activePreviewPaths.has(path)) return;
      await unlink(path).catch(() => {});
    }));
  }
}

export async function prunePreviewCache(): Promise<void> {
  if (pruneRunning) return;
  pruneRunning = true;
  try {
    await sweepStalePreviewTemps();
    const victims = selectPreviewEvictions(
      await previewEntries(), previewMaxBytes(), activePreviewPaths, Date.now() - PREVIEW_RECENT_MS,
    );
    await Promise.all(victims.map((path) => unlink(path).catch(() => {})));
  } finally {
    pruneRunning = false;
  }
}

function schedulePrunePreviewCache(): void {
  if (pruneTimer !== null) return;
  pruneTimer = setTimeout(() => {
    pruneTimer = null;
    void prunePreviewCache();
  }, PREVIEW_PRUNE_DEBOUNCE_MS);
  pruneTimer.unref?.();
}

async function atomicPreviewBuild(path: string, build: (tmp: string) => Promise<void>): Promise<void> {
  await mkdir(previewDir(), { recursive: true });
  const extension = extname(path);
  const tmp = `${path}.${randomUUID()}.tmp${extension}`;
  const generation = capturePreviewGenerationEpoch(path);
  activePreviewPaths.add(tmp);
  try {
    await build(tmp);
    if (!isPreviewGenerationCurrent(generation)) throw new Error('preview source was deleted during generation');
    await rename(tmp, path);
    if (!isPreviewGenerationCurrent(generation)) throw new Error('preview source was deleted during rename');
  } catch (error) {
    await unlink(tmp).catch(() => {});
    if (!isPreviewGenerationCurrent(generation)) await unlink(path).catch(() => {});
    throw error;
  } finally {
    activePreviewPaths.delete(tmp);
  }
}

export async function deleteMediaPreviewDerivatives(name: string): Promise<number> {
  if (!isSafeUploadName(name)) return 0;
  invalidatePreviewGenerations(name);
  const cacheName = name.replace(/[^a-zA-Z0-9_.-]/g, '_');
  let removed = 0;
  for (const root of uploadReadDirs()) {
    const dir = previewDir(root);
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const candidate of names) {
      if (!candidate.startsWith(`${cacheName}.`) || !isPreviewDerivative(candidate)) continue;
      try {
        await unlink(join(dir, candidate));
        removed += 1;
      } catch { /* already removed */ }
    }
  }
  return removed;
}

async function readCachedPreview(path: string): Promise<Buffer> {
  const data = await readFile(path);
  const now = new Date();
  void utimes(path, now, now).catch(() => {});
  return data;
}


async function resolveReq(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const name = uploadNameFromSrc(url.searchParams.get('src') ?? '');
  if (!name) { sendJson(res, 400, { error: 'src must be /media/uploads/<name>' }); return null; }
  const file = resolveUploadFile(name);
  if (!file || !existsSync(file)) { sendJson(res, 404, { error: 'media not found' }); return null; }
  const source = await stat(file);
  return { name, file, source: { size: source.size, mtimeMs: source.mtimeMs } };
}

async function runDerivative<T>(
  _req: IncomingMessage,
  res: ServerResponse,
  key: string,
  work: DerivativeWork<T>,
  protectedPath = key,
  priority: DerivativePriority = 'high',
): Promise<T> {
  const lease = derivativeQueue.acquire(key, async (signal) => {
    activePreviewPaths.add(protectedPath);
    try {
      return await work(signal);
    } finally {
      activePreviewPaths.delete(protectedPath);
      schedulePrunePreviewCache();
    }
  }, priority);
  const release = () => lease.release();
  res.once('close', release);
  try {
    return await lease.promise;
  } finally {
    res.removeListener('close', release);
    lease.release();
  }
}

/** A build the requester stopped waiting for (page reload, effect cleanup,
 *  remount) is not a server fault: the derivative simply is not cached yet. */
export function isDerivativeCancellation(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function handleDerivativeError(
  res: ServerResponse,
  logError: (message: string) => void,
  label: string,
  error: unknown,
): void {
  if (res.destroyed || res.writableEnded) return;
  if (isDerivativeCancellation(error)) {
    // Answer retryably instead of 500 so a cold first load can recover and the
    // log does not read like a server failure. A live client usually never sees
    // this: the queue gives it a fresh build (see DerivativeQueue.release).
    res.setHeader('Retry-After', '1');
    sendJson(res, 503, { error: 'derivative not ready', retryable: true });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  logError(`[${label}] ${message}`);
  sendJson(res, /spawn|ENOENT/i.test(message) ? 503 : 500, { error: message });
}

async function serveCachedFile(req: IncomingMessage, res: ServerResponse, cache: string): Promise<void> {
  const now = new Date();
  void utimes(cache, now, now).catch(() => {});
  activePreviewPaths.add(cache);
  try {
    await serveDiskFile(req, res, cache);
  } finally {
    activePreviewPaths.delete(cache);
  }
}

async function handleWaveform(req: IncomingMessage, res: ServerResponse, logError: (message: string) => void) {
  try {
    const hit = await resolveReq(req, res);
    if (!hit) return;
    const cache = previewCachePath(hit.name, hit.source, 'waveform-v2.peaks', 'json');
    if (!existsSync(cache)) {
      await runDerivative(req, res, cache, async (signal) => {
        if (existsSync(cache)) return;
        const probeResult = await probe(hit.file, signal, `${hit.file}\0${hit.source.size}\0${hit.source.mtimeMs}`);
        const body = !probeResult.hasAudio
          ? { peaks: [], peaksPerSecond: PEAKS_PER_SECOND, durationMs: probeResult.durationMs }
          : {
              ...await computePeaks(hit.file, probeResult.durationMs, signal),
              durationMs: probeResult.durationMs,
            };
        await atomicPreviewBuild(cache, (tmp) => writeFile(tmp, JSON.stringify(body)));
      });
    }
    if (res.destroyed) return;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.end(await readCachedPreview(cache));
  } catch (error) {
    handleDerivativeError(res, logError, 'waveform', error);
  }
}

async function handleFilmstrip(req: IncomingMessage, res: ServerResponse, logError: (message: string) => void) {
  try {
    const hit = await resolveReq(req, res);
    if (!hit) return;
    const cache = previewCachePath(hit.name, hit.source, 'strip', 'jpg');
    if (!existsSync(cache)) {
      await runDerivative(req, res, cache, async (signal) => {
        if (existsSync(cache)) return;
        const probeResult = await probe(hit.file, signal, `${hit.file}\0${hit.source.size}\0${hit.source.mtimeMs}`);
        if (!probeResult.width || !probeResult.height) throw new Error('not a video');
        await atomicPreviewBuild(cache, async (tmp) => {
          try {
            await buildFilmstripBatched(hit.file, probeResult, tmp, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            // e.g. too little memory for the open inputs: one process per cell.
            await buildFilmstrip(hit.file, probeResult, tmp, signal);
          }
        });
      }, cache, 'bulk');
    }
    if (res.destroyed) return;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.end(await readCachedPreview(cache));
  } catch (error) {
    handleDerivativeError(res, logError, 'filmstrip', error);
  }
}

async function handleMediaFrame(req: IncomingMessage, res: ServerResponse, logError: (message: string) => void) {
  try {
    const hit = await resolveReq(req, res);
    if (!hit) return;
    const rawTime = new URL(req.url ?? '/', 'http://localhost').searchParams.get('time');
    const requested = rawTime === null ? Number.NaN : Number(rawTime);
    if (!Number.isFinite(requested) || requested < 0) {
      sendJson(res, 400, { error: 'time must be a non-negative number' });
      return;
    }
    const cache = previewCachePath(hit.name, hit.source, `frame-${Math.round(requested * 1000)}`, 'jpg');
    if (!existsSync(cache)) {
      await runDerivative(req, res, cache, async (signal) => {
        if (existsSync(cache)) return;
        const probeResult = await probe(hit.file, signal, `${hit.file}\0${hit.source.size}\0${hit.source.mtimeMs}`);
        if (!probeResult.width || !probeResult.height) throw new Error('not a video');
        const time = Math.min(requested, Math.max(0, probeResult.durationMs / 1000 - 0.001));
        await atomicPreviewBuild(cache, (tmp) => buildFrame(hit.file, time, tmp, signal));
      });
    }
    if (res.destroyed) return;
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    await serveCachedFile(req, res, cache);
  } catch (error) {
    handleDerivativeError(res, logError, 'media-frame', error);
  }
}

async function handleMediaPoster(req: IncomingMessage, res: ServerResponse, logError: (message: string) => void) {
  try {
    const hit = await resolveReq(req, res);
    if (!hit) return;
    const cache = previewCachePath(hit.name, hit.source, 'poster', 'jpg');
    if (!existsSync(cache)) {
      await runDerivative(req, res, cache, async (signal) => {
        if (existsSync(cache)) return;
        const probeResult = await probe(hit.file, signal, `${hit.file}\0${hit.source.size}\0${hit.source.mtimeMs}`);
        if (!probeResult.width || !probeResult.height) throw new Error('not a video');
        const time = Math.min(1, Math.max(0, probeResult.durationMs / 2000));
        await atomicPreviewBuild(cache, (tmp) => buildFrame(hit.file, time, tmp, signal));
      }, cache, 'urgent');
    }
    if (res.destroyed) return;
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    await serveCachedFile(req, res, cache);
  } catch (error) {
    handleDerivativeError(res, logError, 'media-poster', error);
  }
}

async function handleLoudness(req: IncomingMessage, res: ServerResponse, logError: (message: string) => void) {
  try {
    const hit = await resolveReq(req, res);
    if (!hit) return;
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rawStart = url.searchParams.get('startSec');
    const rawDuration = url.searchParams.get('durationSec');
    const startSec = rawStart !== null && rawStart !== '' ? Number(rawStart) : undefined;
    const durationSec = rawDuration !== null && rawDuration !== '' ? Number(rawDuration) : undefined;
    if (startSec !== undefined && (!Number.isFinite(startSec) || startSec < 0)) {
      sendJson(res, 400, { error: 'startSec must be a non-negative number' });
      return;
    }
    if (durationSec !== undefined && (!Number.isFinite(durationSec) || durationSec <= 0)) {
      sendJson(res, 400, { error: 'durationSec must be a positive number' });
      return;
    }
    const { measureLoudnessFile } = await import('../audio-analysis.ts');
    const key = `${hit.name}:${previewFingerprint(hit.source)}:loudness:${startSec ?? 0}:${durationSec ?? 'full'}`;
    const result = await runDerivative(
      req,
      res,
      key,
      (signal) => measureLoudnessFile(hit.file, { startSec, durationSec }, signal),
    );
    if (res.destroyed) return;
    sendJson(res, 200, result);
  } catch (error) {
    handleDerivativeError(res, logError, 'loudness', error);
  }
}

export function mediaPreviewPlugin(): Plugin {
  return {
    name: 'openchatcut-media-preview',
    configureServer(server) {
      const logError = (message: string) => server.config.logger.error(message);
      const proxyDeps = {
        resolve: resolveReq, cachePath: previewCachePath, atomicBuild: atomicPreviewBuild, runDerivative,
        serveCached: serveCachedFile, sendJson, logError,
        handleError: (res: ServerResponse, label: string, error: unknown) => handleDerivativeError(res, logError, label, error),
      };
      void prunePreviewCache();
      const cleanupTimer = setInterval(() => { void prunePreviewCache(); }, PREVIEW_GC_INTERVAL_MS);
      cleanupTimer.unref?.();
      server.httpServer?.once('close', () => clearInterval(cleanupTimer));
      server.middlewares.use('/api/waveform', (req, res) => {
        if (requireEditorRead(req, res)) void handleWaveform(req, res, logError);
      });
      server.middlewares.use('/api/loudness', (req, res) => {
        if (requireEditorRead(req, res)) void handleLoudness(req, res, logError);
      });
      server.middlewares.use('/api/filmstrip', (req, res) => {
        if (requireEditorRead(req, res)) void handleFilmstrip(req, res, logError);
      });
      server.middlewares.use('/api/media-frame', (req, res) => {
        if (requireEditorRead(req, res)) void handleMediaFrame(req, res, logError);
      });
      server.middlewares.use('/api/media-poster', (req, res) => {
        if (requireEditorRead(req, res)) void handleMediaPoster(req, res, logError);
      });
      server.middlewares.use('/api/preview-proxy-file', (req, res) => {
        if (requireEditorRead(req, res)) void handlePreviewProxyFile(req, res, proxyDeps);
      });
      server.middlewares.use('/api/preview-proxy', (req, res) => {
        if (requireEditorRead(req, res)) void handlePreviewProxy(req, res, proxyDeps);
      });
    },
  };
}
