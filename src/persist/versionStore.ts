// Version history (/api/versions): List of named snapshots saved by project, reused during recovery
// migrateProjectDoc verification. Share native server KV with projectStore.
//
// Each snapshot is its own row (shared/project-version-keys.ts). Projects saved
// before that kept every snapshot in one `versions:<projectId>` array; it stays
// readable, and the first save or delete splits it into rows.
import { migrateProjectDoc } from './projectStore';
import {
  expiredVersionRows, nextVersionTime, versionRowKey, versionRows, type VersionRow,
} from '../../shared/project-version-keys';
import type { VersionSummary } from '../../shared/project-store-transport';
import { projectIdFromProjectStoreKey } from '../../shared/project-store-validation';
import { kvDel as idbDel, kvGet as idbGet, kvKeys as idbKeys, kvServerQuery, kvSet as idbSet } from './sharedKv';
import type { ProjectDoc } from '../editor/types';

const legacyVersionsKey = (projectId: string) => `versions:${projectId}`;
const mutationQueues = new Map<string, Promise<unknown>>();

export interface ProjectVersion {
  id: string;
  name: string;
  createdAt: number;
  automatic?: boolean;
  doc: ProjectDoc;
}

// Boundary verification: Persistent data is not trustworthy and should be verified before use (id/name/createdAt + doc is regulated by migrateProjectDoc).
function toValidVersion(v: unknown): ProjectVersion | null {
  if (!v || typeof v !== 'object') return null;
  const raw = v as Partial<ProjectVersion>;
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.createdAt !== 'number') return null;
  const doc = migrateProjectDoc(raw.doc);
  if (!doc) return null;
  return {
    // Unknown envelope fields pass through; only validated ones are replaced.
    ...raw,
    id: raw.id,
    name: raw.name,
    createdAt: raw.createdAt,
    automatic: raw.automatic === true,
    doc,
  };
}

/** The store splits a legacy array into rows when it is read, so list keys again afterwards.
 * `legacy` is whatever stayed behind: unreadable entries, or everything without a server. */
async function readVersionKeys(projectId: string): Promise<{ keys: Set<string>; legacy: unknown }> {
  const legacyKey = legacyVersionsKey(projectId);
  const keys = new Set(await idbKeys());
  if (!keys.has(legacyKey)) return { keys, legacy: undefined };
  const legacy = await idbGet<unknown>(legacyKey);
  return { keys: new Set(await idbKeys()), legacy };
}

/** Raw snapshots for conservative media-reference collection, including unreadable versions.
 * Unlike the display list, this read does not swallow storage errors. */
export async function loadRawVersions(projectId: string): Promise<unknown[]> {
  const { keys, legacy } = await readVersionKeys(projectId);
  const raw: unknown[] = [];
  for (const row of versionRows(keys, projectId)) {
    const entry = await idbGet<unknown>(row.key);
    if (entry !== undefined) raw.push(entry);
  }
  if (legacy === undefined) return raw;
  if (!Array.isArray(legacy)) return [...raw, legacy];
  // An interrupted split leaves a snapshot in both places; the row wins.
  return [...raw, ...legacy.filter((entry) => {
    const version = toValidVersion(entry);
    return !version || !keys.has(versionRowKey(projectId, version) ?? '');
  })];
}

/** All snapshots of the project, latest first. An empty array is returned on any failure (persistent data is not trusted).*/
export async function listVersions(projectId: string): Promise<ProjectVersion[]> {
  try {
    return (await loadRawVersions(projectId))
      .map(toValidVersion)
      .filter((version) => version !== null)
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export type { VersionSummary };

export function summarizeVersion(version: ProjectVersion): VersionSummary {
  return {
    id: version.id,
    name: version.name,
    createdAt: version.createdAt,
    automatic: version.automatic === true,
    timelines: version.doc.timelines.length,
    activeTimelineId: version.doc.activeTimelineId,
  };
}

/** The listVersions list without its documents, which the server leaves unread. */
export async function listVersionSummaries(projectId: string): Promise<VersionSummary[]> {
  try {
    const response = await kvServerQuery({ operation: 'version-summaries', projectId }, (key) => (
      /^versions?:/.test(key) && projectIdFromProjectStoreKey(key) === projectId
    ));
    if (response && 'versionSummaries' in response) return response.versionSummaries;
  } catch {
    // The full list below also covers a server that could not split a legacy array.
  }
  return (await listVersions(projectId)).map(summarizeVersion);
}

/** One snapshot with its document, or null when it is missing or unreadable. */
export async function getVersion(projectId: string, id: string): Promise<ProjectVersion | null> {
  const rowIn = (keys: Iterable<string>) => versionRows(keys, projectId).find((row) => row.id === id);
  let row = rowIn(await idbKeys());
  if (!row) {
    const { keys, legacy } = await readVersionKeys(projectId);
    row = rowIn(keys);
    if (!row) {
      const entries: unknown[] = Array.isArray(legacy) ? legacy : [legacy];
      return toValidVersion(entries.find((entry) => (entry as { id?: unknown } | null | undefined)?.id === id));
    }
  }
  return toValidVersion(await idbGet<unknown>(row.key));
}

const newId = () =>
  (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `v_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;

/** Equal as JSON. Stops at the first difference and skips shared branches, so comparing an edited
 * document with its last snapshot costs next to nothing; as text it froze the editor. */
function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  for (const key in a) if (!sameJson(a[key], b[key])) return false;
  for (const key in b) if (b[key] !== undefined && a[key] === undefined) return false;
  return true;
}

/** `saved` has been through migrateProjectDoc already. */
function sameDocument(saved: ProjectDoc, doc: ProjectDoc): boolean {
  const normalized = migrateProjectDoc(doc);
  return normalized !== null && sameJson(saved, normalized);
}
function serializeMutation<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
  const previous = mutationQueues.get(projectId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  mutationQueues.set(projectId, current);
  return current.finally(() => {
    if (mutationQueues.get(projectId) === current) mutationQueues.delete(projectId);
  });
}

/** The project's rows, after splitting a legacy array into them. Rows land before
 * the legacy row shrinks, so an interruption duplicates snapshots, never drops one. */
async function splitVersionRows(projectId: string): Promise<VersionRow[]> {
  const { keys, legacy } = await readVersionKeys(projectId);
  const legacyKey = legacyVersionsKey(projectId);
  if (Array.isArray(legacy)) {
    // Entries this build cannot parse (usually from a newer build) stay put verbatim.
    const kept: unknown[] = [];
    for (const entry of legacy) {
      const version = toValidVersion(entry);
      const key = version && versionRowKey(projectId, version);
      if (!key) kept.push(entry);
      else if (!keys.has(key)) {
        await idbSet(key, entry);
        keys.add(key);
      }
    }
    if (kept.length === 0) await idbDel(legacyKey);
    else if (kept.length < legacy.length) await idbSet(legacyKey, kept);
  }
  return versionRows(keys, projectId);
}

async function persistVersion(
  projectId: string,
  rows: VersionRow[],
  name: string,
  doc: ProjectDoc,
  automatic: boolean,
): Promise<ProjectVersion> {
  const version: ProjectVersion = {
    id: newId(),
    name: name.trim() || (automatic ? 'Autosave' : 'Untitled version'),
    createdAt: nextVersionTime(rows, Date.now()),
    automatic,
    doc,
  };
  const key = versionRowKey(projectId, version);
  if (!key) throw new Error('invalid version key');
  await idbSet(key, version);
  for (const row of expiredVersionRows(versionRows([key, ...rows.map((item) => item.key)], projectId))) {
    await idbDel(row.key);
  }
  return version;
}

/** Save the current project document as a named snapshot. */
export function saveVersion(projectId: string, name: string, doc: ProjectDoc): Promise<ProjectVersion> {
  return serializeMutation(projectId, async () => (
    persistVersion(projectId, await splitVersionRows(projectId), name, doc, false)
  ));
}

async function readLatestValidVersion(rows: VersionRow[]): Promise<ProjectVersion | null> {
  for (const row of rows) {
    const valid = toValidVersion(await idbGet<unknown>(row.key));
    if (valid) return valid;
  }
  return null;
}

/** Save a deduplicated automatic snapshot while preserving every manual version. */
export function saveAutomaticVersion(
  projectId: string,
  name: string,
  doc: ProjectDoc,
): Promise<ProjectVersion | null> {
  return serializeMutation(projectId, async () => {
    const rows = await splitVersionRows(projectId);
    const latest = await readLatestValidVersion(rows);
    if (latest && sameDocument(latest.doc, doc)) return null;
    return persistVersion(projectId, rows, name, doc, true);
  });
}

export function deleteVersion(projectId: string, id: string): Promise<void> {
  return serializeMutation(projectId, async () => {
    for (const row of await splitVersionRows(projectId)) {
      if (row.id === id) await idbDel(row.key);
    }
  });
}
