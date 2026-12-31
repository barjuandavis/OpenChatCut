import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, rename, stat, unlink } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname, parse, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Plugin } from 'vite';
import { resolveExportDirectoryGrant } from '../export-destinations.ts';
import { sanitizeFileName } from '../file-name.ts';
import { resolveUploadFile } from '../media-dir.ts';
import { bindRequestAbort } from './export-http.ts';
import { createExportFailure, type ExportCleanupStatus } from '../../src/export/exportFailure.ts';

const MAX_EXPORT_BYTES = 100 * 1024 * 1024 * 1024;
const COPY_CHUNK_BYTES = 4 * 1024 * 1024;
const GRANT_ID = /^[A-Za-z0-9_-]{32,128}$/;
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SOURCE_HEADER = 'x-openchatcut-export-source';
/** Folder exports never replace a file the user was not asked about; the final name is returned. */
const KEEP_EXISTING_HEADER = 'x-openchatcut-export-keep-existing';
const FILENAME_HEADER = 'X-OpenChatCut-Export-Filename';
const leasedTargets = new Set<string>();

class ExportDestinationError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly cleanupStatus: ExportCleanupStatus;
  readonly targetPath: string | null;

  constructor(status: number, message: string, options: {
    code?: string;
    retryable?: boolean;
    cleanupStatus?: ExportCleanupStatus;
    targetPath?: string | null;
  } = {}) {
    super(message);
    this.status = status;
    this.code = options.code ?? 'export_destination_failed';
    this.retryable = options.retryable ?? (status === 409 || status >= 500);
    this.cleanupStatus = options.cleanupStatus ?? 'not-required';
    this.targetPath = options.targetPath ?? null;
  }
}

/** Windows treats `Clip.mp4` and `clip.mp4` as one file, so they must share one writer. */
function leaseKey(target: string): string {
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

function acquireTargetLease(target: string): () => void {
  const key = leaseKey(target);
  if (leasedTargets.has(key)) {
    throw new ExportDestinationError(409, 'export target is already being written', {
      code: 'export_target_leased',
      retryable: true,
      targetPath: target,
    });
  }
  leasedTargets.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    leasedTargets.delete(key);
  };
}

interface WriteTarget {
  target: string;
  releaseLease: () => void;
  /** We created an empty placeholder at `target`, so no other program can take the name meanwhile. */
  reserved: boolean;
}

async function assertDirectory(directory: string, target: string): Promise<void> {
  const info = await stat(directory).catch(() => null);
  if (info?.isDirectory()) return;
  throw new ExportDestinationError(410, 'export destination is unavailable', {
    code: 'export_destination_unavailable',
    retryable: true,
    targetPath: target,
  });
}

/** Atomically claim `name.ext`, else `name (2).ext`, `name (3).ext`, … */
async function reserveFreeTarget(requested: string): Promise<WriteTarget> {
  const { dir, name, ext } = parse(requested);
  await assertDirectory(dir, requested);
  for (let copy = 1; ; copy += 1) {
    const target = copy === 1 ? requested : resolve(dir, `${name} (${copy})${ext}`);
    if (leasedTargets.has(leaseKey(target))) continue;
    const releaseLease = acquireTargetLease(target);
    try {
      await (await open(target, 'wx', 0o600)).close();
      return { target, releaseLease, reserved: true };
    } catch (error) {
      releaseLease();
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'EEXIST' || code === 'EISDIR') continue;
      throw new ExportDestinationError(500, error instanceof Error ? error.message : 'failed to write export file', {
        code: 'export_destination_write_failed',
        retryable: true,
        targetPath: target,
      });
    }
  }
}

async function removeFile(path: string): Promise<ExportCleanupStatus> {
  try {
    await unlink(path);
    return 'succeeded';
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'succeeded' : 'failed';
  }
}

/** Drop the placeholder, unless another program has since put real content there. */
async function removeReservation(target: string): Promise<ExportCleanupStatus> {
  const info = await stat(target).catch(() => null);
  return info?.size === 0 ? removeFile(target) : 'succeeded';
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ExportDestinationError(400, 'invalid export destination path encoding');
  }
}

function validFilename(name: string): boolean {
  if (!name || name === '.' || name === '..' || Buffer.byteLength(name, 'utf8') > 240) return false;
  if (name !== sanitizeFileName(name, '') || /[\x7f]/.test(name)) return false;
  if (/[. ]$/.test(name) || RESERVED_WINDOWS_NAME.test(name)) return false;
  return true;
}

function parseRoute(url: string): { grantId: string; filename: string } {
  const path = url.split('?', 1)[0] ?? '';
  const parts = path.split('/');
  if (parts.length !== 3 || parts[0] !== '') {
    throw new ExportDestinationError(400, 'expected an export grant and filename');
  }
  const grantId = decodeSegment(parts[1] ?? '');
  const filename = decodeSegment(parts[2] ?? '');
  if (!GRANT_ID.test(grantId)) throw new ExportDestinationError(404, 'export destination not found');
  if (!validFilename(filename)) throw new ExportDestinationError(400, 'invalid export filename');
  return { grantId, filename };
}

function requestLength(req: IncomingMessage): number | null {
  const raw = req.headers['content-length'];
  if (raw === undefined) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ExportDestinationError(400, 'invalid content length');
  }
  if (parsed > MAX_EXPORT_BYTES) throw new ExportDestinationError(413, 'export file is too large');
  return parsed;
}

async function streamRequest(req: IncomingMessage, path: string, signal: AbortSignal): Promise<void> {
  requestLength(req);
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      const error = bytes > MAX_EXPORT_BYTES
        ? new ExportDestinationError(413, 'export file is too large')
        : null;
      callback(error, chunk);
    },
  });
  const file = await open(path, 'wx', 0o600);
  await pipeline(req as Readable, limiter, file.createWriteStream(), { signal });
}

/** Streamed rather than `copyFile`, which cannot be stopped when the user cancels the save. */
async function copySource(source: string, path: string, signal: AbortSignal): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  await pipeline(
    createReadStream(source, { highWaterMark: COPY_CHUNK_BYTES }),
    file.createWriteStream({ highWaterMark: COPY_CHUNK_BYTES }),
    { signal },
  );
}

function exportSource(
  req: IncomingMessage,
  target: string,
  resolveSource: (name: string) => string | null,
): string | null {
  const raw = req.headers[SOURCE_HEADER];
  if (raw === undefined) return null;
  const prefix = '/media/uploads/';
  if (Array.isArray(raw) || !raw.startsWith(prefix)) {
    throw new ExportDestinationError(400, 'invalid export source', { targetPath: target });
  }
  const source = resolveSource(decodeSegment(raw.slice(prefix.length)));
  if (source) return source;
  throw new ExportDestinationError(404, 'export source is unavailable', {
    code: 'export_source_read_failed', retryable: true, targetPath: target,
  });
}

export async function handleExportDestinationPut(
  req: IncomingMessage,
  res: ServerResponse,
  resolveSource: (name: string) => string | null = resolveUploadFile,
): Promise<void> {
  if (req.method !== 'PUT') throw new ExportDestinationError(405, 'method not allowed — use PUT');
  const { grantId, filename } = parseRoute(req.url ?? '/');
  const grant = resolveExportDirectoryGrant(grantId);
  if (!grant) throw new ExportDestinationError(404, 'export destination not found');
  const directory = resolve(grant.directory);
  const requested = resolve(directory, filename);
  if (dirname(requested) !== directory) throw new ExportDestinationError(400, 'invalid export filename');
  const source = exportSource(req, requested, resolveSource);
  // Bound before the first await, so a cancel at any point is seen.
  const requestAbort = bindRequestAbort(req, res);
  try {
    const writeTarget = req.headers[KEEP_EXISTING_HEADER] === '1'
      ? await reserveFreeTarget(requested)
      : { target: requested, releaseLease: acquireTargetLease(requested), reserved: false };
    await writeExport({ req, res, source, directory, signal: requestAbort.controller.signal, ...writeTarget });
  } finally {
    requestAbort.dispose();
  }
}

async function writeExport({ req, res, source, directory, signal, target, releaseLease, reserved }: WriteTarget & {
  req: IncomingMessage;
  res: ServerResponse;
  source: string | null;
  directory: string;
  signal: AbortSignal;
}): Promise<void> {
  try {
    if (!reserved) await assertDirectory(directory, target);
    const temporary = resolve(directory, `.openchatcut-${randomUUID()}.part`);
    try {
      if (source) {
        const sourceInfo = await stat(source);
        if (!sourceInfo.isFile()) throw new ExportDestinationError(404, 'export source is unavailable');
        if (sourceInfo.size > MAX_EXPORT_BYTES) throw new ExportDestinationError(413, 'export file is too large');
        await copySource(source, temporary, signal);
      } else {
        await streamRequest(req, temporary, signal);
      }
      if ((await stat(temporary)).size === 0) {
        throw new ExportDestinationError(422, 'export file is empty', {
          code: 'export_output_empty', retryable: true,
        });
      }
      signal.throwIfAborted();
      await rename(temporary, target);
    } catch (error) {
      const cleanup = [await removeFile(temporary), reserved ? await removeReservation(target) : 'succeeded'];
      const cleanupStatus: ExportCleanupStatus = cleanup.includes('failed') ? 'failed' : 'succeeded';
      if (error instanceof ExportDestinationError) {
        throw new ExportDestinationError(error.status, error.message, {
          code: error.code,
          retryable: error.retryable,
          cleanupStatus,
          targetPath: target,
        });
      }
      throw new ExportDestinationError(500, error instanceof Error ? error.message : 'failed to write export file', {
        code: 'export_destination_write_failed',
        retryable: true,
        cleanupStatus,
        targetPath: target,
      });
    }
    res.statusCode = 204;
    res.setHeader(FILENAME_HEADER, encodeURIComponent(basename(target)));
    res.setHeader('Cache-Control', 'no-store');
    res.end();
  } finally {
    releaseLease();
  }
}

export function exportDestinationPlugin(): Plugin {
  return {
    name: 'openchatcut-export-destination',
    configureServer(server) {
      server.middlewares.use('/api/export-destinations', async (req, res) => {
        try {
          await handleExportDestinationPut(req, res);
        } catch (error) {
          if (res.writableEnded) return;
          const expected = error instanceof ExportDestinationError;
          if (!expected) server.config.logger.error(`[export-destination] ${error instanceof Error ? error.message : String(error)}`);
          const message = expected ? error.message : 'failed to write export file';
          const failure = createExportFailure({
            stage: 'destination',
            code: expected ? error.code : 'export_destination_failed',
            retryable: expected ? error.retryable : true,
            cleanupStatus: expected ? error.cleanupStatus : 'not-required',
            targetPath: expected ? error.targetPath : null,
            message,
          });
          sendJson(res, expected ? error.status : 500, { error: message, failure });
        }
      });
    },
  };
}
