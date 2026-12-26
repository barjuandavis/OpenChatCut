import type {
  ProjectStoreRequest,
  ProjectStoreResponse,
} from '../shared/project-store-transport.ts';
import { isProjectStoreRequest } from '../shared/project-store-validation.ts';
import { timePerfSpan } from './perf-store.ts';
import {
  mergeProjectStore, readProjectSnapshot, readUploadRefs, readVersionSummaries, splitLegacyVersions,
} from './project-store-bulk.ts';
import { projectStoreEntryOp } from './project-store-http-routes.ts';
import {
  clearSemanticVectors,
  pruneSemanticVectors,
  searchSemanticVectors,
  upsertSemanticVectors,
} from './storage/semantic-vectors.ts';
import {
  writeAgentRuntime,
  writeProjectDocument,
  deleteStoredEntry,
  getStoredEntry,
  listStoredKeys,
  rotateAgentSession,
  setStoredEntry,
  updateStoredAgentRunLease,
  updateExportRecoveryLease,
} from './plugins/project-store.ts';

export async function executeProjectStoreRequest(
  value: unknown,
): Promise<ProjectStoreResponse> {
  if (!isProjectStoreRequest(value)) throw new Error('invalid project store request');
  return timePerfSpan(projectStorePerfSpan(value), () => dispatchProjectStoreRequest(value));
}

/** The label matches the HTTP transport's: operation, plus the entry namespace for single keys. */
function projectStorePerfSpan(request: ProjectStoreRequest) {
  const { operation } = request;
  const single = operation === 'entry' || operation === 'set' || operation === 'delete';
  return {
    cat: 'project-store',
    op: single ? projectStoreEntryOp(operation, request.key) : operation,
    minMs: operation === 'project-document-write' ? 0 : undefined,
  };
}

async function dispatchProjectStoreRequest(request: ProjectStoreRequest): Promise<ProjectStoreResponse> {
  switch (request.operation) {
    case 'snapshot':
      return readProjectSnapshot(request.prefix, request.projectId);
    case 'keys':
      return { keys: await listStoredKeys() };
    case 'entry':
      try {
        await splitLegacyVersions(request.key);
      } catch (err) {
        console.warn('[project-store] legacy version split skipped:', err);
      }
      return getStoredEntry(request.key);
    case 'version-summaries':
      return { versionSummaries: await readVersionSummaries(request.projectId) };
    case 'upload-refs':
      return { uploadRefs: await readUploadRefs(request.excludeProjectId) };
    case 'merge':
      return mergeProjectStore(request.entries);
    case 'agent-runtime-write':
      return writeAgentRuntime(request);
    case 'project-document-write':
      return writeProjectDocument(request);
    case 'agent-run-lease':
      return updateStoredAgentRunLease(request);
    case 'export-recovery-lease':
      return updateExportRecoveryLease(request);
    case 'agent-session-rotate':
      return rotateAgentSession(request.projectId);
    case 'set':
      if (/^project:[a-zA-Z0-9_-]{1,160}$/.test(request.key)) {
        throw new Error('project document writes require authoritative ownership CAS');
      }
      await setStoredEntry(request.key, request.value);
      return { ok: true };
    case 'delete':
      await deleteStoredEntry(request.key);
      return { ok: true };
    case 'purge-project':
      await deleteStoredEntry(`project:${request.projectId}`);
      return { ok: true };
    case 'semantic-vectors-upsert':
      return { semanticVectors: upsertSemanticVectors(request.scopeId, request.assetId, request.samples) };
    case 'semantic-vectors-search':
      return { semanticVectors: searchSemanticVectors(request.scopeId, request.queryVector, request.limit) };
    case 'semantic-vectors-prune':
      return { semanticVectors: pruneSemanticVectors(request.scopeId, request.validAssetIds,
        request.validSourceRevisions ? new Map(Object.entries(request.validSourceRevisions)) : undefined) };
    case 'semantic-vectors-clear':
      return { semanticVectors: clearSemanticVectors(request.scopeId) };
  }
}
