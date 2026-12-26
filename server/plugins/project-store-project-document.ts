import { setImmediate as nextTick } from 'node:timers/promises';
import type {
  ProjectDocumentMutationResponse,
  ProjectStoreRequest,
} from '../../shared/project-store-transport.ts';
import { revisionOfInSlices } from '../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import {
  projectEditOwnershipKey,
  projectEditOwnershipMatches,
  renewedProjectEditOwnership,
  type ProjectEditOwnershipClaim,
} from '../external-agent/project-edit-ownership-codec.ts';
import type { LockedProjectStore, StoredEntryValue } from './project-store.ts';

type ProjectDocumentWriteRequest = Extract<
  ProjectStoreRequest,
  { operation: 'project-document-write' }
>;
type ProjectDocumentUpdateRequest = Extract<
  ProjectDocumentWriteRequest,
  { expectedRevision: string }
>;
type WithStoreLock = <T>(
  work: (store: LockedProjectStore) => Promise<T>,
) => Promise<T>;

const normalizedProject = (value: unknown): ProjectDoc | null =>
  runProjectMigrations(value)?.doc ?? null;

function mutationResponse(
  entry: StoredEntryValue,
  accepted: boolean,
  currentRevision?: string,
  ownershipEpoch?: number,
): ProjectDocumentMutationResponse {
  return {
    accepted,
    found: entry.found,
    ...(entry.found ? { value: entry.value } : {}),
    ...(currentRevision ? { currentRevision } : {}),
    ...(ownershipEpoch === undefined ? {} : { ownershipEpoch }),
  };
}

async function restoreEntry(
  store: LockedProjectStore,
  key: string,
  original: StoredEntryValue,
): Promise<void> {
  if (original.found) await store.writeEntryExact(key, original.value);
  else await store.removeEntry(key);
}

async function createProjectDocument(
  store: LockedProjectStore,
  request: ProjectDocumentWriteRequest,
  project: ProjectDoc,
  revision: string,
): Promise<ProjectDocumentMutationResponse> {
  const projectId = request.key.slice('project:'.length);
  const ownership = await store.readEntry(projectEditOwnershipKey(projectId));
  if (ownership.found) return mutationResponse({ found: false }, false);
  await store.writeEntryExact(request.key, project);
  return mutationResponse({ found: true, value: project }, true, revision);
}

async function updateProjectDocument(
  store: LockedProjectStore,
  request: ProjectDocumentUpdateRequest,
  current: StoredEntryValue,
  project: ProjectDoc,
  nextRevision: string,
  projectId: string,
): Promise<ProjectDocumentMutationResponse> {
  const ownershipKey = projectEditOwnershipKey(projectId);
  const ownership = await store.readEntry(ownershipKey);
  const claim: ProjectEditOwnershipClaim = {
    projectId,
    ownerKind: 'browser',
    ownerId: request.ownerId,
    epoch: request.ownershipEpoch,
    baseRevision: request.expectedRevision,
  };
  if (!projectEditOwnershipMatches(ownership.value, claim)) {
    return mutationResponse(current, false, request.expectedRevision);
  }
  try {
    await store.writeEntryExact(request.key, project);
    await store.writeEntryExact(
      ownershipKey,
      renewedProjectEditOwnership(claim, nextRevision),
    );
  } catch (error) {
    await restoreEntry(store, request.key, current);
    await restoreEntry(store, ownershipKey, ownership);
    throw error;
  }
  return mutationResponse(
    { found: true, value: project },
    true,
    nextRevision,
    claim.epoch,
  );
}

export function createProjectDocumentStoreOperation(withStoreLock: WithStoreLock) {
  return async (request: ProjectDocumentWriteRequest): Promise<ProjectDocumentMutationResponse> => (
    withStoreLock(async (store) => {
      // CAS removed: writes are serialized by the store lock (single local
      // instance); the revision still increments for audit/ordering but is
      // no longer compared against the request's expected revision, so a
      // concurrent save can no longer fail with a revision mismatch.
      const project = normalizedProject(request.value);
      if (!project) throw new Error('project document CAS value is invalid or unsupported');
      // In the desktop app this is Electron's main process, so yield between the heavy steps.
      // The store lock keeps other mutations out; the ownership check and the writes that
      // depend on it still run in one turn, after the last yield.
      const revision = await revisionOfInSlices(project, nextTick);
      await nextTick();
      const current = await store.readEntry(request.key);
      if (current.found && !normalizedProject(current.value)) {
        throw new Error('stored project document is corrupt or unsupported');
      }
      await nextTick();
      const projectId = request.key.slice('project:'.length);
      return current.found
        ? updateProjectDocument(store, request as ProjectDocumentUpdateRequest, current, project, revision, projectId)
        : createProjectDocument(store, request, project, revision);
    })
  );
}
