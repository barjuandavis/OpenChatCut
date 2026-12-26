// Splits a legacy `versions:<projectId>` array into one row per snapshot. Small arrays are split
// in-process; project-store-bulk.ts runs this same file as a worker thread for large ones, and
// to compact oversized rows.
import { setImmediate as nextTick } from 'node:timers/promises';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { isProjectStoreRecord, projectIdFromProjectStoreKey } from '../shared/project-store-validation.ts';
import { versionRowKey } from '../shared/project-version-keys.ts';
import { runProjectMigrations } from '../src/persist/migrations/index.ts';
import { uploadNameOfSource } from './media-dir.ts';
import {
  closeSqliteProjectStore,
  initializeSqliteProjectStore,
  sqliteArrayElements,
  sqliteDeleteEntry,
  sqliteHasEntry,
  sqliteRawDocumentRows,
  sqliteReadEntry,
  sqliteWriteEntry,
} from './storage/sqlite-store.ts';

/** The row for a snapshot, or null when this build cannot read it (same rule as versionStore.ts). */
function readableVersionRowKey(projectId: string, entry: unknown): string | null {
  if (!isProjectStoreRecord(entry)) return null;
  const { id, name, createdAt, automatic, doc } = entry;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof createdAt !== 'number') return null;
  return runProjectMigrations(doc)
    ? versionRowKey(projectId, { id, createdAt, automatic: automatic === true })
    : null;
}

/** Rows land before the array shrinks: an interruption duplicates snapshots (the row wins),
 * never drops one. The caller holds the store lock. */
export async function splitVersionArray(key: string): Promise<void> {
  const projectId = key.slice('versions:'.length);
  // Drained before the first write: an open reader holds back WAL checkpoints, and the
  // last write would then flush every snapshot in one go.
  const elements: string[] = [];
  for (const element of sqliteArrayElements(key)) {
    elements.push(element);
    await nextTick();
  }
  const kept: unknown[] = [];
  for (const element of elements) {
    await nextTick();
    const entry: unknown = JSON.parse(element);
    const rowKey = readableVersionRowKey(projectId, entry);
    if (!rowKey) kept.push(entry);
    else if (!await sqliteHasEntry(rowKey)) await sqliteWriteEntry(rowKey, entry);
  }
  if (kept.length === elements.length) return;
  if (kept.length === 0) await sqliteDeleteEntry(key);
  else await sqliteWriteEntry(key, kept);
}

const UPLOAD_PREFIX = '/media/uploads/';
const MAX_QUOTED_UPLOAD_CHARS = 4096;

function addUploadRef(refs: Set<string>, raw: string): void {
  refs.add(raw);
  const normalized = uploadNameOfSource(raw);
  if (normalized) refs.add(`${UPLOAD_PREFIX}${normalized}`);
}

function isEmbeddedStop(code: number): boolean {
  // Matches [^"'\\/\s?#] from rawUploadSrcs (src/persist/projectTransfer.ts).
  return code <= 32 || code === 34 || code === 39 || code === 92 || code === 47
    || code === 63 || code === 35 || code === 0xfeff || code === 0xa0;
}

/** Extract every `/media/uploads/...` reference from raw JSON text using native `indexOf`
 * instead of a quote-anchored regex so multi-megabyte transcript rows skip millions of quotes. */
function scanUploadRefsInText(v: string, refs: Set<string>): void {
  for (let idx = v.indexOf(UPLOAD_PREFIX); idx !== -1; idx = v.indexOf(UPLOAD_PREFIX, idx + UPLOAD_PREFIX.length)) {
    const start = idx + UPLOAD_PREFIX.length;
    if (idx > 0 && v.charCodeAt(idx - 1) === 34) {
      const limit = Math.min(v.length, idx + MAX_QUOTED_UPLOAD_CHARS);
      let hasEscape = false;
      for (let end = start; end < limit; end += 1) {
        const ch = v.charCodeAt(end);
        if (ch === 92) { hasEscape = true; end += 1; continue; }
        if (ch === 34) {
          if (hasEscape) {
            try { addUploadRef(refs, JSON.parse(v.slice(idx - 1, end + 1)) as string); } catch { /* ignore malformed escape */ }
          } else {
            addUploadRef(refs, v.slice(idx, end));
          }
          break;
        }
      }
    }
    let end = start;
    while (end < v.length && !isEmbeddedStop(v.charCodeAt(end))) end += 1;
    if (end > start) addUploadRef(refs, v.slice(idx, end));
  }
}

function scanUploadRefs(excludeProjectId?: string): string[] {
  const refs = new Set<string>();
  for (const { k, v } of sqliteRawDocumentRows()) {
    if (excludeProjectId && projectIdFromProjectStoreKey(k) === excludeProjectId) continue;
    scanUploadRefsInText(v, refs);
  }
  return [...refs];
}

export type StoreWorkerJob =
  | { splitVersionsKey: string }
  | { compactKeys: string[] }
  | { uploadRefs: true; excludeProjectId?: string };

async function runAsWorker(job: StoreWorkerJob): Promise<void> {
  await initializeSqliteProjectStore();
  try {
    if ('splitVersionsKey' in job) await splitVersionArray(job.splitVersionsKey);
    else if ('uploadRefs' in job) parentPort?.postMessage(scanUploadRefs(job.excludeProjectId));
    else for (const key of job.compactKeys) {
      // Reading a row stored before its compact form existed rewrites it.
      try {
        await sqliteReadEntry(key);
      } catch (err) {
        console.warn(`[project-store] ${key} not compacted:`, err);
      }
    }
  } finally {
    closeSqliteProjectStore();
  }
}

// A rejection is unhandled on purpose: it reaches the parent as the worker's 'error' event.
if (!isMainThread && (workerData?.splitVersionsKey || workerData?.compactKeys || workerData?.uploadRefs)) {
  void runAsWorker(workerData as StoreWorkerJob);
}
