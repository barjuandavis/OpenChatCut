// Bulk project-store work that must not load the whole library or hold the event
// loop: in the desktop app this runs on Electron's main process.
import { setImmediate as nextTick } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { MAX_KNOWN_PROJECT_VERSION } from '../shared/project-storage-codec.ts';
import type { VersionSummary } from '../shared/project-store-transport.ts';
import { projectIdFromProjectStoreKey } from '../shared/project-store-validation.ts';
import { versionRows } from '../shared/project-version-keys.ts';
import { uploadNameOfSource } from './media-dir.ts';
import {
  assertAgentSessionMigrationSafe,
  prepareAgentSessionMigrationEntries,
} from './plugins/project-store-agent-session.ts';
import { mergeProjectEntries } from './plugins/project-store-entries.ts';
import { readStore, withSerializedProjectStore } from './plugins/project-store.ts';
import { splitVersionArray, type StoreWorkerJob } from './project-version-split-worker.ts';
import { runtimeProfile } from './runtime-profile.ts';
import { indexStoreKey, unindexedStoreKeys } from './storage/fulltext-search.ts';
import { DELETED_PROJECTS_KV_KEY } from './storage/sqlite-migration.ts';
import {
  initializeSqliteProjectStore,
  sqliteArrayElements,
  sqliteEntryBytes,
  sqliteKeysByPrefix,
  sqliteRawDocumentRows,
  sqliteReadEntry,
  sqliteReadKeys,
  sqliteVersionHeader,
  sqliteWriteAll,
  type StoredVersionHeader,
} from './storage/sqlite-store.ts';

/** Stands in for a stored value that has not been read. */
const STORED = Symbol('stored');
/** Whole-value keys: the merge keeps or replaces them, so knowing they exist is enough.
 * Any other key is read first, which is the safe default for a new namespace. */
const PRESENCE_ONLY = /^(?:project|version|thumb|chat|proposal|external-proposal|agent-artifact|agent-session-(?:chat|proposal|artifact)):/;

/** Merge a browser's entries, reading and writing only the rows they touch. */
export async function mergeProjectStore(
  incoming: Record<string, unknown>,
): Promise<{ version: 1; entries: Record<string, unknown> }> {
  return withSerializedProjectStore(async (store) => {
    // withSerializedProjectStore has already validated the registry's shape.
    const deletedIds = new Set(Object.keys((await sqliteReadEntry(DELETED_PROJECTS_KV_KEY)).value ?? {}));
    const base: Record<string, unknown> = Object.fromEntries(
      (await sqliteReadKeys()).map((key) => [key, STORED]),
    );
    const load = async (key: string): Promise<void> => {
      if (base[key] !== STORED) return;
      await nextTick();
      base[key] = (await sqliteReadEntry(key)).value;
    };
    await load('projects');
    for (const key of Object.keys(incoming)) {
      if (key.startsWith('agent-session-generation:')) await load(key);
    }
    await assertAgentSessionMigrationSafe(store, base, incoming);
    const prepared = prepareAgentSessionMigrationEntries(base, incoming);
    for (const key of Object.keys(prepared)) {
      if (!PRESENCE_ONLY.test(key)) await load(key);
    }
    const merged = mergeProjectEntries(base, prepared, deletedIds);
    const changed = Object.fromEntries(
      Object.entries(merged).filter(([key, value]) => value !== base[key]),
    );
    // ponytail: one transaction keeps a session remap atomic, so this blocks in
    // proportion to the changed rows; batch per project if first imports get slow.
    await sqliteWriteAll(changed);
    for (const [key, value] of Object.entries(changed)) {
      if (!key.startsWith('chat:') && !key.startsWith('project:')) continue;
      await nextTick();
      indexStoreKey(key, value);
    }
    // Rows imported from the JSON store have never been through an indexed write.
    for (const key of unindexedStoreKeys()) {
      await nextTick();
      indexStoreKey(key, (await sqliteReadEntry(key)).value);
    }
    const { projects } = merged;
    return { version: 1, entries: projects === undefined ? {} : { projects } };
  });
}

/** Above this a split leaves the calling thread: SQLite parses the whole array in one blocking
 * call, and each snapshot in others (a 345 MB array held Electron's main process for 1.5 s). */
export const VERSION_SPLIT_WORKER_BYTES = 1_000_000;

/** From source the worker is TypeScript, so it needs tsx; desktop:build:main bundles it. */
function runStoreWorker(job: StoreWorkerJob): Promise<void> {
  const source = import.meta.url.endsWith('.ts');
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL(source ? './project-version-split-worker.ts' : './project-version-split-worker.mjs', import.meta.url),
      {
        workerData: job,
        env: { ...process.env, OPENCHATCUT_DATA_DIR: runtimeProfile().rootDir },
        ...(source ? { execArgv: ['--import', 'tsx'] } : {}),
      },
    );
    worker.once('error', reject);
    // Not a message: at exit the worker's connections are closed as well.
    worker.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`project store worker exited with code ${code}`));
    });
  });
}

/** Split a legacy `versions:<projectId>` array into rows before it is read, so tens of
 * megabytes of snapshots never cross to the renderer in one message. */
export async function splitLegacyVersions(key: string): Promise<void> {
  if (!key.startsWith('versions:')) return;
  // The lock is held while the worker runs, so no other store mutation interleaves.
  await withSerializedProjectStore(() => (
    sqliteEntryBytes(key) > VERSION_SPLIT_WORKER_BYTES ? runStoreWorker({ splitVersionsKey: key }) : splitVersionArray(key)
  ));
}

/** Above every compacted record seen (6 MB), below the expanded ones (32 MB each). */
export const COMPACT_WORKER_BYTES = 10_000_000;
/** One attempt per row and process; a request that finds one running waits for it. */
const compactions = new Map<string, Promise<void>>();

/** Snapshot rows. Filtering by project parses every row under the prefix, even other projects'
 * (95 MB of old export records held Electron's main process for 1.1 s), so rows stored before
 * they had a compact form are first rewritten in a worker, once. */
export async function readProjectSnapshot(prefix?: string, projectId?: string): ReturnType<typeof readStore> {
  if (prefix) {
    await initializeSqliteProjectStore();
    const oversized = sqliteKeysByPrefix(prefix, COMPACT_WORKER_BYTES);
    const compactKeys = oversized.filter((key) => !compactions.has(key));
    if (compactKeys.length > 0) {
      // No store lock: a rewrite applies only if the row is still the one that was read.
      const running = runStoreWorker({ compactKeys }).catch((err: unknown) => {
        console.warn('[project-store] row compaction skipped:', err);
      });
      for (const key of compactKeys) compactions.set(key, running);
    }
    await Promise.all(oversized.map((key) => compactions.get(key)));
  }
  return readStore(prefix, projectId);
}

/** Null when versionStore.ts would hide the snapshot. Rows are only ever written from readable
 * snapshots, so the format version decides; restoring still validates the whole document. */
function versionSummary(header: StoredVersionHeader | undefined): VersionSummary | null {
  if (!header) return null;
  const { id, name, createdAt, version, bare } = header;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof createdAt !== 'number') return null;
  const envelope = { id, name, createdAt, automatic: header.automatic === true };
  if (header.timelines && typeof header.activeTimelineId === 'string') {
    const readable = version === null || (typeof version === 'number' && Number.isInteger(version)
      && version >= 1 && version <= MAX_KNOWN_PROJECT_VERSION);
    return readable
      ? { ...envelope, timelines: header.timelines, activeTimelineId: header.activeTimelineId }
      : null;
  }
  if (!bare || typeof bare.fps !== 'number' || bare.fps <= 0) return null;
  // The id timelineToV1 (src/persist/migrations/normalize.ts) gives a bare timeline.
  const timelineId = typeof bare.id === 'string' && bare.id ? bare.id : 'tl_legacy_1';
  return { ...envelope, timelines: 1, activeTimelineId: timelineId };
}

/** A project's readable snapshots, latest first, without their documents. A failed split rejects:
 * the client then lists the snapshots itself, so none goes missing. */
export async function readVersionSummaries(projectId: string): Promise<VersionSummary[]> {
  const legacyKey = `versions:${projectId}`;
  await splitLegacyVersions(legacyKey);
  const summaries: Array<VersionSummary | null> = [];
  for (const { key } of versionRows(sqliteKeysByPrefix(`version:${projectId}:`), projectId)) {
    await nextTick();
    summaries.push(versionSummary(sqliteVersionHeader({ key })));
  }
  // What the split left behind is unreadable, or readable with an id that cannot be a row key.
  if (sqliteEntryBytes(legacyKey) > 0) {
    for (const json of sqliteArrayElements(legacyKey)) {
      await nextTick();
      summaries.push(versionSummary(sqliteVersionHeader({ json })));
    }
  }
  return summaries.filter((summary) => summary !== null).sort((a, b) => b.createdAt - a.createdAt);
}

/** Whole JSON strings that are an upload path: names may hold spaces and escaped characters. The
 * escape limit, far above any file name, keeps a huge code string from exhausting the regex stack. */
const QUOTED_UPLOAD = /"(\/media\/uploads\/[^"\\]*(?:\\.[^"\\]*){0,1000})"/g;
/** Paths inside a longer string; the pattern of rawUploadSrcs (src/persist/projectTransfer.ts). */
const EMBEDDED_UPLOAD = /\/media\/uploads\/[^"'\\/\s?#]+/g;

function addUploadRef(refs: Set<string>, raw: string): void {
  refs.add(raw);
  const normalized = uploadNameOfSource(raw);
  if (normalized) refs.add(`/media/uploads/${normalized}`);
}

/** Every upload path named by a project document or version snapshot, read from the stored text so
 * snapshots this build cannot read count too. An extra match keeps a file; a missed one deletes it. */
export async function readUploadRefs(excludeProjectId?: string): Promise<string[]> {
  await initializeSqliteProjectStore();
  const refs = new Set<string>();
  for (const { k, v } of sqliteRawDocumentRows()) {
    await nextTick();
    if (excludeProjectId && projectIdFromProjectStoreKey(k) === excludeProjectId) continue;
    for (const [quoted, path] of v.matchAll(QUOTED_UPLOAD)) {
      addUploadRef(refs, path!.includes('\\') ? JSON.parse(quoted) as string : path!);
    }
    for (const [path] of v.matchAll(EMBEDDED_UPLOAD)) addUploadRef(refs, path);
  }
  return [...refs];
}
