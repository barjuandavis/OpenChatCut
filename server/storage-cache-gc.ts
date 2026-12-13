import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { enqueueUploadMutation, isSafeUploadName, uploadReadDirs } from './media-dir.ts';
import { runtimeProfile } from './runtime-profile.ts';
import { sqliteReadAll, sqliteStoreReady } from './storage/sqlite-store.ts';
import { clearUploadOwner } from './plugins/upload-route-storage.ts';

const NORMALIZED_AUDIO_RE = /^normalized-[0-9a-f-]{36}\.(wav|m4a)$/i;
const PREVIEW_DERIVATIVE_RE = /\.preview-v3-\d+-\d+\.(waveform-v2\.peaks\.json|strip\.jpg|frame-\d+\.jpg|poster\.jpg|proxy\.mp4|proxy-status\.json)$/i;
const UPLOAD_PREFIX = '/media/uploads/';
const DEFAULT_NORMALIZED_MIN_AGE_MS = 10 * 60 * 1000;
const DEFAULT_TEMP_MIN_AGE_MS = 60 * 60 * 1000;

export interface StorageCacheBucket {
  files: number;
  bytes: number;
}

export interface StorageCacheSummary {
  normalizedUnused: StorageCacheBucket;
  preview: StorageCacheBucket;
  temp: StorageCacheBucket;
  totalReclaimableBytes: number;
  totalReclaimableFiles: number;
}

export interface StorageCacheCleanupResult {
  removedFiles: number;
  freedBytes: number;
  normalizedRemoved: StorageCacheBucket;
  previewRemoved: StorageCacheBucket;
  tempRemoved: StorageCacheBucket;
}

export interface StorageCacheScanOptions {
  mediaDirs?: readonly string[];
  tempDir?: string;
  /** Explicit set of referenced upload filenames; defaults to scanning all SQLite kv rows. */
  referencedUploads?: ReadonlySet<string> | null;
  nowMs?: number;
  /** Minimum age before an unreferenced normalized-* file is eligible for GC (default 10m). */
  normalizedMinAgeMs?: number;
  /** Minimum age before a temp file is eligible for GC (default 60m). */
  tempMinAgeMs?: number;
}

interface CandidateFile {
  path: string;
  name: string;
  directory: string;
  bytes: number;
}

function normalizeName(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

function parseUploadName(raw: string): string | null {
  const pathPart = raw.split(/[?#]/, 1)[0] ?? '';
  if (!pathPart) return null;
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    return null;
  }
  if (!decodedPath.startsWith(UPLOAD_PREFIX)) return null;
  const name = decodedPath.slice(UPLOAD_PREFIX.length);
  return isSafeUploadName(name) ? normalizeName(name) : null;
}

function collectUploadNamesFromValue(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const parsed = parseUploadName(value);
    if (parsed) out.add(parsed);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectUploadNamesFromValue(item, out);
    return;
  }
  for (const field of Object.values(value)) collectUploadNamesFromValue(field, out);
}

/** Collect all `/media/uploads/<name>` filenames referenced across every persisted row in SQLite. */
export async function collectSqliteReferencedUploads(): Promise<Set<string> | null> {
  if (!sqliteStoreReady()) return null;
  const refs = new Set<string>();
  const all = await sqliteReadAll();
  collectUploadNamesFromValue(all, refs);
  return refs;
}

function normalizeReferencedSet(referenced: ReadonlySet<string> | null): Set<string> | null {
  if (!referenced) return null;
  const normalized = new Set<string>();
  for (const name of referenced) normalized.add(normalizeName(name));
  return normalized;
}

async function resolveNonSymlinkDir(dir: string): Promise<string | null> {
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    return await realpath(dir);
  } catch {
    return null;
  }
}

function isContained(rootReal: string, candidateReal: string): boolean {
  const rel = relative(resolve(rootReal), resolve(candidateReal));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

async function isParentStillSafe(rootReal: string, dir: string): Promise<boolean> {
  const dirReal = await resolveNonSymlinkDir(dir);
  return Boolean(dirReal && (resolve(dirReal) === resolve(rootReal) || isContained(rootReal, dirReal)));
}

async function scanNormalizedUnused(
  mediaDirs: readonly string[],
  referenced: ReadonlySet<string> | null,
  nowMs: number,
  minAgeMs: number,
): Promise<CandidateFile[]> {
  if (!referenced) return [];
  const results: CandidateFile[] = [];
  const seen = new Set<string>();
  for (const directory of mediaDirs) {
    const rootReal = await resolveNonSymlinkDir(directory);
    if (!rootReal) continue;
    let entries;
    try {
      entries = await readdir(rootReal, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !NORMALIZED_AUDIO_RE.test(entry.name)) continue;
      if (referenced.has(normalizeName(entry.name))) continue;
      const fullPath = join(rootReal, entry.name);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      try {
        const info = await lstat(fullPath);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        if (nowMs - info.mtimeMs < minAgeMs) continue;
        results.push({ path: fullPath, name: entry.name, directory: rootReal, bytes: info.size });
      } catch {
        // Vanished during scan.
      }
    }
  }
  return results;
}

async function scanPreviewCache(mediaDirs: readonly string[]): Promise<CandidateFile[]> {
  const results: CandidateFile[] = [];
  const seen = new Set<string>();
  for (const mediaDir of mediaDirs) {
    const mediaReal = await resolveNonSymlinkDir(mediaDir);
    if (!mediaReal) continue;
    const previewReal = await resolveNonSymlinkDir(join(mediaReal, '.preview'));
    if (!previewReal || !isContained(mediaReal, previewReal)) continue;
    let entries;
    try {
      entries = await readdir(previewReal, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !PREVIEW_DERIVATIVE_RE.test(entry.name)) continue;
      const fullPath = join(previewReal, entry.name);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      try {
        const info = await lstat(fullPath);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        results.push({ path: fullPath, name: entry.name, directory: previewReal, bytes: info.size });
      } catch {
        // Vanished during scan.
      }
    }
  }
  return results;
}

async function scanTempDirRecursive(
  rootReal: string,
  current: string,
  nowMs: number,
  minAgeMs: number,
  out: CandidateFile[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(current, entry.name);
    if (entry.isDirectory()) {
      const childReal = await resolveNonSymlinkDir(fullPath);
      if (childReal && isContained(rootReal, childReal)) {
        await scanTempDirRecursive(rootReal, childReal, nowMs, minAgeMs, out);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const info = await lstat(fullPath);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      if (nowMs - info.mtimeMs < minAgeMs) continue;
      out.push({ path: fullPath, name: entry.name, directory: current, bytes: info.size });
    } catch {
      // Vanished or inaccessible during scan.
    }
  }
}

async function pruneEmptySubdirs(rootReal: string, current: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const child = join(current, entry.name);
      const childReal = await resolveNonSymlinkDir(child);
      if (!childReal || !isContained(rootReal, childReal)) continue;
      await pruneEmptySubdirs(rootReal, childReal);
      await rmdir(childReal).catch(() => {});
    }
  }
}

function summarize(files: readonly CandidateFile[]): StorageCacheBucket {
  let bytes = 0;
  for (const file of files) bytes += file.bytes;
  return { files: files.length, bytes };
}

function resolveScanTargets(options: StorageCacheScanOptions) {
  const mediaDirs = options.mediaDirs ?? uploadReadDirs();
  const tempDir = options.tempDir ?? join(runtimeProfile().rootDir, 'temp');
  const nowMs = options.nowMs ?? Date.now();
  const normalizedMinAgeMs = options.normalizedMinAgeMs ?? DEFAULT_NORMALIZED_MIN_AGE_MS;
  const tempMinAgeMs = options.tempMinAgeMs ?? DEFAULT_TEMP_MIN_AGE_MS;
  return { mediaDirs, tempDir, nowMs, normalizedMinAgeMs, tempMinAgeMs };
}

export async function inspectStorageCache(options: StorageCacheScanOptions = {}): Promise<StorageCacheSummary> {
  const { mediaDirs, tempDir, nowMs, normalizedMinAgeMs, tempMinAgeMs } = resolveScanTargets(options);
  const referenced = normalizeReferencedSet(
    options.referencedUploads !== undefined
      ? options.referencedUploads
      : await collectSqliteReferencedUploads(),
  );
  const [normalizedFiles, previewFiles] = await Promise.all([
    scanNormalizedUnused(mediaDirs, referenced, nowMs, normalizedMinAgeMs),
    scanPreviewCache(mediaDirs),
  ]);
  const tempFiles: CandidateFile[] = [];
  const tempReal = await resolveNonSymlinkDir(tempDir);
  if (tempReal) await scanTempDirRecursive(tempReal, tempReal, nowMs, tempMinAgeMs, tempFiles);

  const normalizedUnused = summarize(normalizedFiles);
  const preview = summarize(previewFiles);
  const temp = summarize(tempFiles);
  return {
    normalizedUnused,
    preview,
    temp,
    totalReclaimableBytes: normalizedUnused.bytes + preview.bytes + temp.bytes,
    totalReclaimableFiles: normalizedUnused.files + preview.files + temp.files,
  };
}

export async function cleanStorageCache(options: StorageCacheScanOptions = {}): Promise<StorageCacheCleanupResult> {
  const { mediaDirs, tempDir, nowMs, normalizedMinAgeMs, tempMinAgeMs } = resolveScanTargets(options);
  const readRefs = async () => normalizeReferencedSet(
    options.referencedUploads !== undefined
      ? options.referencedUploads
      : await collectSqliteReferencedUploads(),
  );
  const referenced = await readRefs();
  const [normalizedFiles, previewFiles] = await Promise.all([
    scanNormalizedUnused(mediaDirs, referenced, nowMs, normalizedMinAgeMs),
    scanPreviewCache(mediaDirs),
  ]);
  const tempFiles: CandidateFile[] = [];
  const tempReal = await resolveNonSymlinkDir(tempDir);
  if (tempReal) await scanTempDirRecursive(tempReal, tempReal, nowMs, tempMinAgeMs, tempFiles);

  const normalizedRemoved: StorageCacheBucket = { files: 0, bytes: 0 };
  for (const file of normalizedFiles) {
    await enqueueUploadMutation(file.name, async () => {
      // Revalidate references under the per-upload mutation lock before deleting.
      const latestRefs = await readRefs();
      if (!latestRefs || latestRefs.has(normalizeName(file.name))) return;
      try {
        const info = await lstat(file.path);
        if (!info.isFile() || info.isSymbolicLink() || nowMs - info.mtimeMs < normalizedMinAgeMs) return;
        await unlink(file.path);
        normalizedRemoved.files += 1;
        normalizedRemoved.bytes += info.size;
        await clearUploadOwner(file.directory, file.name).catch(() => {});
      } catch {
        // Skip locked or already-removed files.
      }
    });
  }

  const previewRemoved: StorageCacheBucket = { files: 0, bytes: 0 };
  for (const file of previewFiles) {
    try {
      if (!await resolveNonSymlinkDir(file.directory)) continue;
      const info = await lstat(file.path);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      await unlink(file.path);
      previewRemoved.files += 1;
      previewRemoved.bytes += info.size;
    } catch {
      // Skip locked or already-removed files.
    }
  }

  const tempRemoved: StorageCacheBucket = { files: 0, bytes: 0 };
  for (const file of tempFiles) {
    try {
      if (!tempReal || !await isParentStillSafe(tempReal, file.directory)) continue;
      const info = await lstat(file.path);
      if (!info.isFile() || info.isSymbolicLink() || nowMs - info.mtimeMs < tempMinAgeMs) continue;
      await unlink(file.path);
      tempRemoved.files += 1;
      tempRemoved.bytes += info.size;
    } catch {
      // Skip files currently open by active processes.
    }
  }
  if (tempReal) await pruneEmptySubdirs(tempReal, tempReal);

  return {
    removedFiles: normalizedRemoved.files + previewRemoved.files + tempRemoved.files,
    freedBytes: normalizedRemoved.bytes + previewRemoved.bytes + tempRemoved.bytes,
    normalizedRemoved,
    previewRemoved,
    tempRemoved,
  };
}
