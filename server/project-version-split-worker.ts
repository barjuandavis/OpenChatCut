// Splits a legacy `versions:<projectId>` array into one row per snapshot. Small arrays are split
// in-process; project-store-bulk.ts runs this same file as a worker thread for large ones.
import { setImmediate as nextTick } from 'node:timers/promises';
import { isMainThread, workerData } from 'node:worker_threads';
import { isProjectStoreRecord } from '../shared/project-store-validation.ts';
import { versionRowKey } from '../shared/project-version-keys.ts';
import { runProjectMigrations } from '../src/persist/migrations/index.ts';
import {
  closeSqliteProjectStore,
  initializeSqliteProjectStore,
  sqliteArrayElements,
  sqliteDeleteEntry,
  sqliteHasEntry,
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

async function runAsWorker(key: string): Promise<void> {
  await initializeSqliteProjectStore();
  try {
    await splitVersionArray(key);
  } finally {
    closeSqliteProjectStore();
  }
}

// A rejection is unhandled on purpose: it reaches the parent as the worker's 'error' event.
if (!isMainThread && typeof workerData?.splitVersionsKey === 'string') void runAsWorker(workerData.splitVersionsKey);
