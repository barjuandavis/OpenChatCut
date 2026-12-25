// Bulk project-store work that must not load the whole library or hold the event
// loop: in the desktop app this runs on Electron's main process.
import { setImmediate as nextTick } from 'node:timers/promises';
import { isProjectStoreRecord } from '../shared/project-store-validation.ts';
import { versionRowKey } from '../shared/project-version-keys.ts';
import { runProjectMigrations } from '../src/persist/migrations/index.ts';
import {
  assertAgentSessionMigrationSafe,
  prepareAgentSessionMigrationEntries,
} from './plugins/project-store-agent-session.ts';
import { mergeProjectEntries } from './plugins/project-store-entries.ts';
import { withSerializedProjectStore } from './plugins/project-store.ts';
import { indexStoreKey, unindexedStoreKeys } from './storage/fulltext-search.ts';
import { DELETED_PROJECTS_KV_KEY } from './storage/sqlite-migration.ts';
import {
  sqliteArrayElements,
  sqliteDeleteEntry,
  sqliteHasEntry,
  sqliteReadEntry,
  sqliteReadKeys,
  sqliteWriteAll,
  sqliteWriteEntry,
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

/** The row for a snapshot, or null when this build cannot read it (same rule as versionStore.ts). */
function readableVersionRowKey(projectId: string, entry: unknown): string | null {
  if (!isProjectStoreRecord(entry)) return null;
  const { id, name, createdAt, automatic, doc } = entry;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof createdAt !== 'number') return null;
  return runProjectMigrations(doc)
    ? versionRowKey(projectId, { id, createdAt, automatic: automatic === true })
    : null;
}

/** Split a legacy `versions:<projectId>` array into rows before it is read, so tens of
 * megabytes of snapshots never cross to the renderer in one message. Rows land before the
 * array shrinks: an interruption duplicates snapshots (the row wins), never drops one. */
export async function splitLegacyVersions(key: string): Promise<void> {
  if (!key.startsWith('versions:')) return;
  const projectId = key.slice('versions:'.length);
  await withSerializedProjectStore(async () => {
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
  });
}
