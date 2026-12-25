import { localized } from '../ui-locale.ts';
import { randomUUID } from 'node:crypto';
import {
  getStoredEntry,
  listStoredKeys,
  withSerializedProjectStore,
  type LockedProjectStore,
  type StoredEntryValue,
} from '../plugins/project-store.ts';
import {
  expiredVersionRows,
  nextVersionTime,
  versionRowKey,
  versionRows,
  type VersionRow,
} from '../../shared/project-version-keys.ts';
import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import {
  revisionOf,
  type ExternalDraftCheckpoint,
} from '../../src/agent/external-edit-session.ts';
import type { Operation } from '../../src/agent/proposal.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import {
  projectEditOwnershipKey,
  projectEditOwnershipMatches,
  renewedProjectEditOwnership,
  type ProjectEditOwnershipClaim,
} from './project-edit-ownership.ts';

const VALID_PROJECT_ID = /^[a-zA-Z0-9_-]{1,160}$/;
const MAX_METADATA_RETRIES = 4;
const CHECKPOINT_PREFIX = 'offline-edit-session:';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedOperation(value: unknown): Operation | null {
  if (!isRecord(value) || typeof value.tool !== 'string' || !isRecord(value.args)
    || typeof value.action !== 'string' || typeof value.target !== 'string'
    || typeof value.impact !== 'string' || !Array.isArray(value.actions)) return null;
  const actions = value.actions.filter((action) => isRecord(action) && typeof action.type === 'string');
  if (actions.length !== value.actions.length) return null;
  return {
    tool: value.tool,
    args: value.args,
    actions: actions as Operation['actions'],
    action: value.action,
    target: value.target,
    impact: value.impact,
    ...(typeof value.callCount === 'number' ? { callCount: value.callCount } : {}),
    ...(typeof value.rationale === 'string' ? { rationale: value.rationale } : {}),
  };
}

function normalizedCheckpoint(
  value: unknown,
  expectedRevision: string,
): ExternalDraftCheckpoint | null {
  if (!isRecord(value) || value.version !== 1 || value.baseRevision !== expectedRevision
    || typeof value.sessionId !== 'string' || typeof value.clientName !== 'string'
    || (value.approvalMode !== 'auto' && value.approvalMode !== 'manual')
    || typeof value.createdAt !== 'number' || typeof value.updatedAt !== 'number'
    || !Array.isArray(value.operations)) return null;
  const draftDoc = normalizedProject(value.draftDoc);
  const operations = value.operations.map(normalizedOperation);
  if (!draftDoc || operations.some((operation) => operation === null)) return null;
  return {
    version: 1,
    sessionId: value.sessionId,
    clientName: value.clientName,
    approvalMode: value.approvalMode,
    baseRevision: expectedRevision,
    draftDoc,
    operations: operations as Operation[],
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export interface OfflineStoredProject {
  projectId: string;
  doc: ProjectDoc;
  revision: string;
}

export type OfflineProjectCommitStatus =
  | 'applied'
  | 'stale'
  | 'browser-takeover'
  | 'metadata-conflict';

export interface OfflineProjectCommitResult {
  status: OfflineProjectCommitStatus;
  revision?: string;
  automaticVersionCreated?: boolean;
  ownership?: ProjectEditOwnershipClaim;
}

export interface OfflineProjectCommitInput {
  projectId: string;
  expectedRevision: string;
  doc: ProjectDoc;
  ownership: ProjectEditOwnershipClaim;
  canCommit: () => boolean;
}

interface CommitMetadata {
  projects: StoredEntryValue;
  versions: VersionRow[];
  latestVersion: unknown;
}

interface CommitAttemptInput extends OfflineProjectCommitInput {
  metadata: CommitMetadata;
  normalizedDoc: ProjectDoc;
}

class BrowserTakeoverError extends Error {}

function normalizedProject(value: unknown): ProjectDoc | null {
  return runProjectMigrations(value)?.doc ?? null;
}

function entryToken(entry: StoredEntryValue): string {
  return JSON.stringify([entry.found, entry.value]);
}

const createdAtOf = (entry: unknown): number => (
  isRecord(entry) && typeof entry.createdAt === 'number' ? entry.createdAt : -1
);

/** A legacy `versions:` array is only consulted here; the editor splits it into rows. */
async function readLatestVersion(projectId: string, rows: VersionRow[]): Promise<unknown> {
  if (rows[0]) return (await getStoredEntry(rows[0].key)).value;
  const legacy = (await getStoredEntry(`versions:${projectId}`)).value;
  if (!Array.isArray(legacy)) return undefined;
  return legacy.reduce<unknown>((latest, entry) => (
    createdAtOf(entry) > createdAtOf(latest) ? entry : latest
  ), undefined);
}

/** The snapshot row to add before an offline commit, or null when history already has it. */
function automaticVersionEntry(
  projectId: string,
  metadata: CommitMetadata,
  before: ProjectDoc,
  now: number,
): { key: string; value: Record<string, unknown> } | null {
  const { versions, latestVersion } = metadata;
  const latestDoc = isRecord(latestVersion) ? normalizedProject(latestVersion.doc) : null;
  if (latestDoc && JSON.stringify(latestDoc) === JSON.stringify(before)) return null;
  const value = {
    id: randomUUID(),
    name: localized({ en: 'Automatic version before offline editing', zh: '离线编辑前自动版本' }),
    createdAt: nextVersionTime(versions, now),
    automatic: true,
    doc: before,
  };
  const key = versionRowKey(projectId, value);
  if (!key) throw new Error('invalid version key');
  return { key, value };
}

function updatedProjectIndex(value: unknown, projectId: string, now: number): unknown[] {
  const current = Array.isArray(value) ? value : [];
  let found = false;
  const updated = current.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    if (!('id' in entry) || entry.id !== projectId) return entry;
    found = true;
    return { ...entry, updatedAt: now };
  });
  if (!found) updated.push({ id: projectId, name: projectId, updatedAt: now });
  return updated.sort((left, right) => {
    const time = (entry: unknown): number => {
      if (!entry || typeof entry !== 'object' || !('updatedAt' in entry)) return 0;
      return typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
    };
    return time(right) - time(left);
  });
}

async function restoreEntries(
  store: LockedProjectStore,
  written: readonly string[],
  originals: Readonly<Record<string, StoredEntryValue>>,
): Promise<void> {
  for (const key of [...written].reverse()) {
    const original = originals[key];
    if (original.found) await store.writeEntry(key, original.value);
    else await store.removeEntry(key);
  }
}

async function writeCommitEntries(
  store: LockedProjectStore,
  changes: Readonly<Record<string, unknown>>,
  originals: Readonly<Record<string, StoredEntryValue>>,
  canCommit: () => boolean,
): Promise<void> {
  const written: string[] = [];
  try {
    for (const [key, value] of Object.entries(changes)) {
      if (!canCommit()) throw new BrowserTakeoverError();
      await store.writeEntry(key, value);
      written.push(key);
    }
    if (!canCommit()) throw new BrowserTakeoverError();
  } catch (error) {
    await restoreEntries(store, written, originals);
    throw error;
  }
}

async function readCommitMetadata(projectId: string): Promise<CommitMetadata> {
  const projects = await getStoredEntry('projects');
  const versions = versionRows(await listStoredKeys(), projectId);
  return { projects, versions, latestVersion: await readLatestVersion(projectId, versions) };
}

async function attemptCommit(input: CommitAttemptInput): Promise<OfflineProjectCommitResult> {
  const projectKey = `project:${input.projectId}`;
  try {
    return await withSerializedProjectStore<OfflineProjectCommitResult>(async (store) => {
      const project = await store.readEntry(projectKey);
      const before = project.found ? normalizedProject(project.value) : null;
      if (!before || revisionOf(before) !== input.expectedRevision) return { status: 'stale' };
      const projects = await store.readEntry('projects');
      if (entryToken(projects) !== entryToken(input.metadata.projects)) return { status: 'metadata-conflict' };
      if (!input.canCommit()) return { status: 'browser-takeover' };
      const ownershipKey = projectEditOwnershipKey(input.projectId);
      const ownership = await store.readEntry(ownershipKey);
      if (!projectEditOwnershipMatches(ownership.value, input.ownership)) {
        return { status: 'browser-takeover' };
      }
      const now = Date.now();
      const nextRevision = revisionOf(input.normalizedDoc);
      const version = automaticVersionEntry(input.projectId, input.metadata, before, now);
      const changes = {
        ...(version ? { [version.key]: version.value } : {}),
        projects: updatedProjectIndex(projects.value, input.projectId, now),
        [projectKey]: input.normalizedDoc,
        [ownershipKey]: renewedProjectEditOwnership(input.ownership, nextRevision, now),
      };
      const originals = {
        ...(version ? { [version.key]: { found: false } } : {}),
        projects,
        [projectKey]: project,
        [ownershipKey]: ownership,
      };
      await writeCommitEntries(store, changes, originals, input.canCommit);
      if (version) {
        const keys = [version.key, ...input.metadata.versions.map((row) => row.key)];
        for (const row of expiredVersionRows(versionRows(keys, input.projectId))) {
          // Already committed: a failed prune is retried by the next snapshot.
          await store.removeEntry(row.key).catch(() => undefined);
        }
      }
      const appliedOwnership = { ...input.ownership, baseRevision: nextRevision };
      return {
        status: 'applied',
        revision: nextRevision,
        automaticVersionCreated: version !== null,
        ownership: appliedOwnership,
      };
    });
  } catch (error) {
    if (error instanceof BrowserTakeoverError) return { status: 'browser-takeover' };
    throw error;
  }
}

export async function loadOfflineStoredProject(projectId: string): Promise<OfflineStoredProject | null> {
  if (!VALID_PROJECT_ID.test(projectId)) throw new Error('invalid project id');
  const entry = await getStoredEntry(`project:${projectId}`);
  const doc = entry.found ? normalizedProject(entry.value) : null;
  return doc ? { projectId, doc, revision: revisionOf(doc) } : null;
}
export type OfflineCheckpointSaveStatus = 'saved' | 'stale' | 'browser-takeover';
export interface OfflineCheckpointSaveInput {
  projectId: string;
  expectedRevision: string;
  checkpoint: ExternalDraftCheckpoint;
  ownership: ProjectEditOwnershipClaim;
  canSave: () => boolean;
}


export async function loadOfflineEditCheckpoint(
  projectId: string,
  expectedRevision: string,
): Promise<ExternalDraftCheckpoint | null> {
  if (!VALID_PROJECT_ID.test(projectId)) throw new Error('invalid project id');
  const entry = await getStoredEntry(`${CHECKPOINT_PREFIX}${projectId}`);
  if (!entry.found) return null;
  if (isRecord(entry.value) && typeof entry.value.version === 'number' && entry.value.version > 1) {
    throw new Error(`offline edit checkpoint version ${entry.value.version} is not supported`);
  }
  const checkpoint = normalizedCheckpoint(entry.value, expectedRevision);
  if (checkpoint) return checkpoint;
  if (isRecord(entry.value) && entry.value.version === 1
    && entry.value.baseRevision !== expectedRevision) return null;
  throw new Error('offline edit checkpoint is corrupt');
}

export async function saveOfflineEditCheckpoint(
  input: OfflineCheckpointSaveInput,
): Promise<OfflineCheckpointSaveStatus> {
  if (!VALID_PROJECT_ID.test(input.projectId)) throw new Error('invalid project id');
  const checkpoint = normalizedCheckpoint(input.checkpoint, input.expectedRevision);
  if (!checkpoint) throw new Error('invalid offline edit checkpoint');
  return withSerializedProjectStore(async (store) => {
    const project = await store.readEntry(`project:${input.projectId}`);
    const doc = project.found ? normalizedProject(project.value) : null;
    if (!doc || revisionOf(doc) !== input.expectedRevision) return 'stale';
    const ownershipKey = projectEditOwnershipKey(input.projectId);
    const ownership = await store.readEntry(ownershipKey);
    if (!projectEditOwnershipMatches(ownership.value, input.ownership)) return 'browser-takeover';
    if (!input.canSave()) return 'browser-takeover';
    const key = `${CHECKPOINT_PREFIX}${input.projectId}`;
    const previous = await store.readEntry(key);
    if (previous.found) {
      if (isRecord(previous.value)
        && typeof previous.value.version === 'number'
        && previous.value.version > 1) {
        throw new Error(`offline edit checkpoint version ${previous.value.version} is not supported`);
      }
      if (!isRecord(previous.value)
        || previous.value.version !== 1
        || typeof previous.value.baseRevision !== 'string'
        || !normalizedCheckpoint(previous.value, previous.value.baseRevision)) {
        throw new Error('offline edit checkpoint is corrupt');
      }
    }
    await store.writeEntry(key, checkpoint);
    if (input.canSave()) {
      await store.writeEntry(
        ownershipKey,
        renewedProjectEditOwnership(input.ownership, input.expectedRevision),
      );
      return 'saved';
    }
    if (previous.found) await store.writeEntry(key, previous.value);
    else await store.removeEntry(key);
    return 'browser-takeover';
  });
}

export async function deleteOfflineEditCheckpoint(
  projectId: string,
  sessionId: string,
  ownership: ProjectEditOwnershipClaim,
): Promise<void> {
  if (!VALID_PROJECT_ID.test(projectId)) throw new Error('invalid project id');
  await withSerializedProjectStore(async (store) => {
    const owned = await store.readEntry(projectEditOwnershipKey(projectId));
    if (!projectEditOwnershipMatches(owned.value, ownership)) return;
    const key = `${CHECKPOINT_PREFIX}${projectId}`;
    const current = await store.readEntry(key);
    if (!current.found) return;
    if (!isRecord(current.value)
      || typeof current.value.version !== 'number'
      || current.value.version !== 1
      || typeof current.value.baseRevision !== 'string'
      || !normalizedCheckpoint(current.value, current.value.baseRevision)) {
      throw new Error('offline edit checkpoint is corrupt or unsupported');
    }
    if (current.value.sessionId === sessionId) await store.removeEntry(key);
  });
}

export async function commitOfflineStoredProject(
  input: OfflineProjectCommitInput,
): Promise<OfflineProjectCommitResult> {
  if (!VALID_PROJECT_ID.test(input.projectId)) throw new Error('invalid project id');
  const normalizedDoc = normalizedProject(input.doc);
  if (!normalizedDoc) throw new Error('invalid edited project document');
  for (let attempt = 0; attempt < MAX_METADATA_RETRIES; attempt += 1) {
    const metadata = await readCommitMetadata(input.projectId);
    const result = await attemptCommit({ ...input, normalizedDoc, metadata });
    if (result.status !== 'metadata-conflict') return result;
  }
  return { status: 'metadata-conflict' };
}
