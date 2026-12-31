import {
  advanceBrowserProjectOwnership,
  browserProjectOwnership,
  projectStoreRemoteAvailable,
  projectStoreWriteCredential,
  requestProjectStore,
  resetProjectStoreTransport,
  waitForBrowserProjectOwnership,
} from './projectStoreTransport';
import type {
  ProjectStoreMutationResponse,
  ProjectDocumentMutationResponse,
  ProjectStoreRequest,
  ProjectStoreResponse,
} from '../../shared/project-store-transport';
import { decodeStoredKvValue } from '../../shared/project-storage-codec';
import { projectIdFromProjectStoreKey } from '../../shared/project-store-validation';
import {
  configureLocalKvBackend, freshCache, hasIdb, injectedBackend,
  localDel, localGet, localKeys, localSet, resetLocalKvMemory,
  type SharedKvBackend,
} from './sharedKvLocal';
import {
  acknowledgePendingKeys, clearPendingKey, isProjectDocumentKey, isVersionHistoryKey,
  loadPendingKeys, localEntriesToMerge, locallyPendingKeys, markPendingKey,
  MIGRATION_KEY, PENDING_KEYS_KEY, pruneCachedVersionRows,
} from './sharedKvPending';
import { recoverUnmergedProjects } from './sharedKvRecovery';
import {
  isAuthError, requestEntry, requestKeys, requestMerge, requestMutation,
  requestProjectDocumentMutation, requestSnapshot, validMutationResponse, type EntryResponse,
} from './sharedKvRequests';
export type { SharedKvBackend } from './sharedKvLocal';
type AgentRuntimeWriteRequest = Extract<ProjectStoreRequest, { operation: 'agent-runtime-write' }>;
type AgentRunLeaseRequest = Extract<ProjectStoreRequest, { operation: 'agent-run-lease' }>;
type ProjectDocumentWriteRequest = Extract<ProjectStoreRequest, { operation: 'project-document-write' }>;
let remoteCache: Record<string, unknown> | null = null;
// Keys whose last write could not reach the server (offline/read-only):
// remote reads must never purge their local copy, or the only data copy
// is silently deleted on the next load.
const remoteKnown = new Set<string>();
let readyPromise: Promise<void> | undefined;
let reconnecting: Promise<void> | undefined;
const RECONNECT_COOLDOWN_MS = 3_000;
let disabledAt = 0;
let projectMigrationPending = false;
const canSync = (): boolean => !injectedBackend && projectStoreRemoteAvailable();
export function configureSharedKvBackend(backend: SharedKvBackend | undefined): void {
  configureLocalKvBackend(backend);
  remoteCache = null;
  remoteKnown.clear();
  locallyPendingKeys.clear();
  projectMigrationPending = false;
  readyPromise = reconnecting = undefined;
  disabledAt = 0;
}
function cacheEntry(key: string, entry: EntryResponse): void {
  // Only bootstrap turns remote sync back on: it also merges the pending keys.
  if (!remoteCache) return;
  remoteKnown.add(key);
  remoteCache = entry.found
    ? { ...remoteCache, [key]: entry.value }
    : Object.fromEntries(Object.entries(remoteCache).filter(([name]) => name !== key));
}
async function fetchRemoteEntry(key: string): Promise<void> {
  const entry = await requestEntry(key);
  if (locallyPendingKeys.has(key) || (key === 'projects' && projectMigrationPending)) {
    const local = await localGet(key);
    remoteKnown.add(key);
    if (local === undefined) delete remoteCache?.[key];
    else if (remoteCache) remoteCache = { ...remoteCache, [key]: local };
    return;
  }
  cacheEntry(key, entry);
  if (entry.found) {
    if (!isVersionHistoryKey(key)) await localSet(key, entry.value);
  } else {
    await localDel(key);
  }
}
async function cacheMutation(key: string, result: ProjectStoreMutationResponse): Promise<void> {
  cacheEntry(key, result);
  if (result.found) await localSet(key, result.value);
  else await localDel(key);
}
export async function kvWriteAgentRuntime(
  request: AgentRuntimeWriteRequest,
): Promise<ProjectStoreMutationResponse> {
  await ready();
  const remote = !injectedBackend && canSync();
  const result = injectedBackend
    ? await injectedBackend.writeAgentRuntime(request)
    : remote
      ? await requestMutation(request)
      : await localAgentRuntimeWrite(request);
  if (!validMutationResponse(result)) throw new Error('invalid agent runtime CAS response');
  if (remote) await cacheMutation(request.key, result);
  return result;
}
async function localAgentRuntimeWrite(
  request: AgentRuntimeWriteRequest,
): Promise<ProjectStoreMutationResponse> {
  // CAS removed: local writes are serialized by the caller's enqueue/lock;
  // the expected revision is no longer compared.
  await localSet(request.key, request.value);
  return { accepted: true, found: true, value: request.value };
}

export async function kvUpdateAgentRunLease(
  request: AgentRunLeaseRequest,
): Promise<ProjectStoreMutationResponse | null> {
  await ready();
  if (!injectedBackend && !canSync()) return null;
  const result = injectedBackend
    ? await injectedBackend.updateAgentRunLease(request)
    : await requestMutation(request);
  if (!validMutationResponse(result)) throw new Error('invalid agent run lease response');
  if (!injectedBackend) await cacheMutation(request.key, result);
  return result;
}

async function bootstrap(isReconnect = false): Promise<void> {
  if (!canSync()) return;
  let projects: EntryResponse;
  try {
    await loadPendingKeys();
    const migrated = await localGet<boolean>(MIGRATION_KEY);
    projects = await requestEntry('projects');
    const canWrite = projectStoreWriteCredential();
    let mergeFailed = false;
    if ((!migrated || !projects.found || locallyPendingKeys.size > 0) && canWrite) {
      try {
        const onlyPending = Boolean(migrated) && projects.found;
        // Fall back to full local merge if keys listing is unavailable.
        const listed = !onlyPending && projects.found ? await requestKeys().catch(() => undefined) : undefined;
        const local = await localEntriesToMerge(onlyPending, listed && new Set(listed));
        if (Object.keys(local).length > 0) {
          const merged = await requestMerge(local, [...locallyPendingKeys].filter(isProjectDocumentKey));
          // Mid-session the editor still owns its unmerged document: leave it
          // pending for the next save instead of forking a recovery copy.
          const result = isReconnect ? { snapshot: merged, recovered: new Set<string>() } : await recoverUnmergedProjects(
            local, merged, locallyPendingKeys,
            (entries) => requestMerge(entries, Object.keys(entries).filter(isProjectDocumentKey)),
            requestEntry,
          );
          const { snapshot } = result;
          projects = 'projects' in snapshot.entries
            ? { found: true, value: snapshot.entries.projects }
            : { found: false };
          await acknowledgePendingKeys(local, snapshot.entries, result.recovered);
        }
      } catch {
        // Merge failure (lease contention, transient 5xx, timeout): keep the
        // remote cache usable for reads and retry the merge on a later load.
        // When a local 'projects' entry exists it must stay authoritative —
        // a failed merge is never allowed to fall through to the sync-down
        // branch below, which would overwrite it (or, with an empty remote
        // library, delete the only copy of the local project index).
        mergeFailed = (await localGet<unknown>('projects')) !== undefined;
      }
    }
    projectMigrationPending = locallyPendingKeys.has('projects') || mergeFailed || (!canWrite
      && (!projects.found || (Array.isArray(projects.value) && projects.value.length === 0)));
  } catch {
    await disableRemote();
    return;
  }
  remoteCache = {};
  remoteKnown.clear();
  cacheEntry('projects', projects);
  if (projectMigrationPending) {
    await localDel(MIGRATION_KEY);
    return;
  }
  if (projects.found) await localSet('projects', projects.value);
  else await localDel('projects');
  await localSet(MIGRATION_KEY, true);
  if (projects.found) void pruneCachedVersionRows();
}

async function ready(): Promise<void> {
  readyPromise ??= bootstrap();
  await readyPromise;
  if (reconnecting || (!remoteCache && canSync() && Date.now() - disabledAt >= RECONNECT_COOLDOWN_MS)) {
    await reconnect();
  }
}

function reconnect(): Promise<void> {
  reconnecting ??= bootstrap(true).finally(() => { reconnecting = undefined; });
  return reconnecting;
}

async function disableRemote(): Promise<void> {
  remoteCache = null;
  remoteKnown.clear();
  disabledAt = Date.now();
}

// Fresh reads hit the network, but a short TTL cache absorbs repeated reads
// within one hydration (currentAgentSessionGeneration is consulted by
// loadChat, the runtime sidecar and the recovery chain).
const FRESH_CACHE_TTL_MS = 2_000;
// kvGet serves known keys from the in-memory remote cache; re-verify them
// against the server on a short TTL so a second port/instance that wrote
// newer data is not hidden forever (read-modify-write flows would then
// overwrite the newer remote value).
const KV_REMOTE_VERIFY_TTL_MS = 5_000;
const remoteVerifiedAt = new Map<string, number>();

export async function kvGetFresh<T>(key: string): Promise<T | undefined> {
  await ready();
  // Session generation is the cross-port cutover fence. It must observe an
  // external clear before a new run writes, so never serve it from the TTL
  // cache. Other fresh reads retain the hydration round-trip optimization.
  const cacheGeneration = !key.startsWith('agent-session-generation:');
  const cached = cacheGeneration ? freshCache.get(key) : undefined;
  if (cached && Date.now() - cached.at < FRESH_CACHE_TTL_MS) {
    return cached.value as T | undefined;
  }
  if (!injectedBackend && projectStoreRemoteAvailable()) {
    try {
      await fetchRemoteEntry(key);
    } catch {
      // Remote momentarily unreachable (bootstrap may have failed the same
      // way): serve the local copy instead of failing hydration.
      await disableRemote();
    }
    if (remoteCache) {
      const value = remoteCache[key] as T | undefined;
      if (cacheGeneration) freshCache.set(key, { value, at: Date.now() });
      return value;
    }
  }
  const value = await localGet<T>(key);
  if (cacheGeneration) freshCache.set(key, { value, at: Date.now() });
  return value;
}
/** Local-first read for per-machine session data (chat history, agent
 *  runtime sidecar): return the local copy immediately and refresh the
 *  remote cache in the background. Cross-port consistency for these keys is
 *  best-effort — they are regenerated by the editor, not shared documents. */
export async function kvGetLocalFirst<T>(key: string): Promise<T | undefined> {
  await ready();
  const local = await localGet<T>(key);
  if (!injectedBackend && remoteCache && !remoteKnown.has(key)) {
    void fetchRemoteEntry(key).catch(() => undefined);
  }
  return local ?? (remoteCache?.[key] as T | undefined);
}

export async function kvAdoptAuthoritativeValue(key: string, value: unknown): Promise<void> {
  await localSet(key, value);
  cacheEntry(key, { found: true, value });
}

export function kvForgetCachedAgentSessionEntries(projectId: string): void {
  const isSessionEntry = (key: string): boolean =>
    projectIdFromProjectStoreKey(key) === projectId
    && /^(?:chat:|proposal:|agent-runtime:|agent-artifact:|agent-session-(?:chat|proposal|runtime|artifact):)/.test(key);
  for (const key of remoteKnown) {
    if (isSessionEntry(key)) remoteKnown.delete(key);
  }
  // Never turn a null remoteCache into an empty object: {} is truthy and
  // makes later kvSet/kvGet take the remote branch (and fail) in
  // environments that never bootstrapped a remote store.
  remoteCache &&= Object.fromEntries(Object.entries(remoteCache).filter(([key]) => !isSessionEntry(key)));
  for (const key of [...freshCache.keys()]) {
    if (isSessionEntry(key)) freshCache.delete(key);
  }
}

/** Let the server answer from its own rows; null when it cannot speak for this library: no server,
 * or local rows matching `involves` have not reached it. A failed request rejects. */
export async function kvServerQuery(
  request: ProjectStoreRequest, involves: (key: string) => boolean,
): Promise<ProjectStoreResponse | null> {
  await ready();
  if (!remoteCache || projectMigrationPending || [...locallyPendingKeys].some(involves)) return null;
  return requestProjectStore(request);
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  await ready();
  if (remoteCache) {
    try {
      const lastVerified = remoteVerifiedAt.get(key) ?? 0;
      if (key === 'projects' || !remoteKnown.has(key)
        // Version rows are never rewritten; a deleted one leaves remoteKnown on the next listing.
        || (!(key.startsWith('version:') && Object.hasOwn(remoteCache, key))
          && Date.now() - lastVerified > KV_REMOTE_VERIFY_TTL_MS)) {
        await fetchRemoteEntry(key);
        remoteVerifiedAt.set(key, Date.now());
      }
    } catch {
      await disableRemote();
    }
  }
  if (remoteCache) return remoteCache[key] as T | undefined;
  return localGet<T>(key);
}

/** Save a project document from `json`, its encoded form when the save was requested. */
export async function kvSetProjectDocument(key: string, value: unknown, json: string): Promise<void> {
  await ready();
  await setProjectDocument(key, value, json);
}

async function setProjectDocument(key: string, value: unknown, json?: string): Promise<void> {
  const localCopy = (): unknown => (json === undefined ? value : decodeStoredKvValue(key, json));
  if (injectedBackend || !canSync()) {
    await localSet(key, localCopy());
    if (!injectedBackend) await markPendingKey(key);
    return;
  }
  const projectId = key.slice('project:'.length);
  let ownership = browserProjectOwnership(projectId);
  const offline = !remoteCache;
  // Offline saves stay local and pending, never hard-failing the editor. With
  // ownership the server is still tried first: only an owned write can land the
  // edits in the original project, a later merge would fork a recovery copy.
  const saveOffline = async (): Promise<void> => {
    await localSet(key, localCopy());
    await markPendingKey(key);
  };
  if (offline && !ownership) return saveOffline();
  if (!ownership && await localGet<unknown>(key) !== undefined) {
    ownership = await waitForBrowserProjectOwnership(projectId);
    if (!ownership) throw new Error('Project was not saved because editing rights have not been registered');
  }
  const request: ProjectDocumentWriteRequest = ownership
    ? {
      operation: 'project-document-write',
      key,
      expectedRevision: ownership.baseRevision,
      ownerId: ownership.ownerId,
      ownershipEpoch: ownership.epoch,
      value,
    }
    : { operation: 'project-document-write', key, expectedRevision: null, value };
  let result: ProjectDocumentMutationResponse;
  try {
    result = await requestProjectDocumentMutation(request, json);
  } catch (error) {
    await disableRemote();
    // A 4xx is an answer, not an outage: report it like an online save would.
    if (offline && !isAuthError(error)) return saveOffline();
    throw error;
  }
  if (!result.accepted) {
    // Never replace unsynced offline edits with the server copy.
    if (locallyPendingKeys.has(key)) await saveOffline();
    else await cacheMutation(key, result);
    throw new Error('Another editor updated this project. Refresh the page and try again.');
  }
  if (!result.found || typeof result.currentRevision !== 'string') {
    throw new Error('invalid successful project document CAS response');
  }
  if (ownership) {
    if (result.ownershipEpoch !== ownership.epoch) {
      throw new Error('project ownership epoch changed during save');
    }
    advanceBrowserProjectOwnership(ownership, result.currentRevision);
  }
  await cacheMutation(key, { ...result, value });
  await clearPendingKey(key);
  if (offline) await reconnect();
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  await ready();
  if (isProjectDocumentKey(key)) {
    await setProjectDocument(key, value);
    return;
  }
  if (!remoteCache) {
    await localSet(key, value);
    if (!injectedBackend) await markPendingKey(key);
    return;
  }
  if (!projectStoreWriteCredential()) {
    throw new Error('Changes were not synced. The shared library is read-only because no editor session is connected.');
  }
  try {
    await requestProjectStore({ operation: 'set', key, value });
  } catch (error) {
    if (isAuthError(error)) {
      throw new Error('Changes were not synced. The shared library is read-only because the editor session expired.');
    }
    await disableRemote();
    await localSet(key, value);
    await markPendingKey(key);
    return;
  }
  if (isVersionHistoryKey(key)) await localDel(key);
  else await localSet(key, value);
  await clearPendingKey(key);
  cacheEntry(key, { found: true, value });
}

export async function kvDel(key: string): Promise<void> {
  await ready();
  // Deleting a project document must always go through the shared store: a
  // silent local-only delete is what let deleted projects "resurrect" on
  // other ports (their server copy + other ports' caches stayed intact).
  // Node memory fallback (no IndexedDB) keeps local semantics for checks.
  const requireSharedDelete = isProjectDocumentKey(key) && (canSync() || hasIdb());
  if (!remoteCache) {
    if (requireSharedDelete) throw new Error('Project was not deleted. The shared database is temporarily unavailable.');
    await localDel(key);
    return;
  }
  if (isProjectDocumentKey(key) && !projectStoreWriteCredential()) {
    throw new Error('Project was not deleted. The shared library is read-only because no editor session is connected.');
  }
  try {
    await requestProjectStore({ operation: 'delete', key });
  } catch (error) {
    if (isAuthError(error) && isProjectDocumentKey(key)) {
      throw new Error('Project was not deleted. The shared library is read-only because the editor session expired.');
    }
    await disableRemote();
    if (requireSharedDelete) throw error;
    await localDel(key);
    return;
  }
  await localDel(key);
  remoteKnown.add(key);
  remoteCache = Object.fromEntries(Object.entries(remoteCache).filter(([name]) => name !== key));
}

async function purgeLocalProjectEntries(projectId: string): Promise<void> {
  for (const key of await localKeys()) {
    if (projectIdFromProjectStoreKey(key) === projectId) await localDel(key);
  }
}

function forgetRemoteProjectEntries(projectId: string): void {
  remoteCache &&= Object.fromEntries(
    Object.entries(remoteCache).filter(([key]) =>
      projectIdFromProjectStoreKey(key) !== projectId),
  );
  for (const key of remoteKnown) {
    if (projectIdFromProjectStoreKey(key) === projectId) remoteKnown.delete(key);
  }
}

export async function kvPurgeProject(projectId: string): Promise<void> {
  await ready();
  const requireSharedDelete = canSync();
  if (!remoteCache) {
    if (requireSharedDelete) throw new Error('Project was not deleted. The shared database is temporarily unavailable.');
    await purgeLocalProjectEntries(projectId);
    return;
  }
  try {
    await requestProjectStore({ operation: 'purge-project', projectId });
  } catch (error) {
    await disableRemote();
    if (requireSharedDelete) throw error;
    await purgeLocalProjectEntries(projectId);
    return;
  }
  await purgeLocalProjectEntries(projectId);
  forgetRemoteProjectEntries(projectId);
}

/** Read/write/offline mode of the shared KV for UI hints. */
export function kvRemoteMode(): 'remote' | 'local' {
  return remoteCache ? 'remote' : 'local';
}

export async function kvKeys(): Promise<string[]> {
  await ready();
  if (remoteCache) {
    try {
      const listed = await requestKeys();
      if (listed) {
        const all = new Set<string>(listed);
        for (const key of locallyPendingKeys) all.add(key);
        // A listing proves which keys are gone, not that the rest were fetched:
        // marking them known would stop kvGetLocalFirst from ever loading them.
        for (const key of remoteKnown) if (!all.has(key)) remoteKnown.delete(key);
        return Array.from(all);
      }
      const snapshot = await requestSnapshot();
      const pending: Record<string, unknown> = {};
      for (const key of locallyPendingKeys) pending[key] = await localGet(key);
      remoteCache = { ...snapshot.entries, ...pending };
      remoteKnown.clear();
      for (const key of Object.keys(remoteCache)) remoteKnown.add(key);
      return Object.keys(remoteCache);
    } catch {
      await disableRemote();
    }
  }
  return (await localKeys()).filter((key) => key !== MIGRATION_KEY && key !== PENDING_KEYS_KEY);
}

/** Test helper: reset the Node fallback shared by all persistence modules. */
export function resetSharedKvMemory(): void {
  resetLocalKvMemory();
  configureSharedKvBackend(undefined);
  resetProjectStoreTransport();
}
