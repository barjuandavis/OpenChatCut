// Projections for an offline edit session: the AgentContext its tools run against,
// the status payload the MCP/CLI surface returns, and the message shown when a
// tool's result was archived instead of returned inline.
//
// Split out of offline-runtime.ts, which is at the file-size ceiling.
import type { AgentContext } from '../../src/agent/context.ts';
import {
  restoreDraftingExternalEditSession,
  type ExternalDraftCheckpoint,
  type ExternalEditSession,
} from '../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { ExternalEditorCallError } from './broker.ts';
import { OFFLINE_AUDIO, type OfflineEditorCatalogs } from './offline-catalogs.ts';
import { openOfflineSessionRun } from './offline-run-recovery.ts';
import {
  ACTIVE_SESSION_STATUSES,
  requiredSessionId,
  type OfflineEditPersistence,
  type VersionedOfflineSession,
} from './offline-runtime-support.ts';
import type { ExternalSessionRunLedger } from '../../src/agent/external-run-ledger.ts';
import type { ProjectEditOwnershipClaim } from './project-edit-ownership.ts';

/** Draft commands/state/doc plus the catalogs every headless host shares. */
export function offlineAgentContext(
  draft: NonNullable<ExternalEditSession['draft']>,
  projectId: string,
  catalogs: OfflineEditorCatalogs,
): AgentContext {
  return {
    commands: draft.commands,
    getState: draft.getState,
    getDoc: draft.getDoc,
    getCreativeMode: () => null,
    templates: catalogs.templates,
    audio: OFFLINE_AUDIO,
    getProjectId: () => projectId,
    getApprovalMode: () => 'auto',
  };
}

export function offlineSessionInfo(
  session: ExternalEditSession,
  editorUrl: string,
  agentRunId: string | undefined,
): Record<string, unknown> {
  return {
    editSessionId: session.id,
    status: session.status,
    clientName: session.clientName,
    approvalMode: session.approvalMode,
    baseRevision: session.baseRevision,
    operationCount: session.operationCount,
    appliedOperationCount: session.appliedOperationCount,
    bindingMode: 'offline',
    ...(agentRunId ? { agentRunId } : {}),
    editorUrl,
    updatedAt: new Date(session.updatedAt).toISOString(),
  };
}

export function offlineOrphanedCheckpointInfo(
  checkpoint: ExternalDraftCheckpoint,
  editorUrl: string,
): Record<string, unknown> {
  return {
    editSessionId: checkpoint.sessionId,
    status: 'drafting',
    clientName: checkpoint.clientName,
    approvalMode: checkpoint.approvalMode,
    baseRevision: checkpoint.baseRevision,
    operationCount: checkpoint.operations.length,
    bindingMode: 'offline',
    ownership: 'orphaned',
    recoverable: true,
    recoveryActions: ['resume', 'discard'],
    editorUrl,
    updatedAt: new Date(checkpoint.updatedAt).toISOString(),
  };
}

export interface OfflineRecoveryContext {
  projectId: string;
  expectedRevision: string;
  baseDoc: ProjectDoc;
  editorUrl: string;
  ownership: ProjectEditOwnershipClaim;
  persistence: OfflineEditPersistence;
  sessions: Map<string, VersionedOfflineSession>;
  runs: Map<string, ExternalSessionRunLedger>;
  info: (session: ExternalEditSession) => Record<string, unknown>;
  discard: (state: VersionedOfflineSession) => Promise<Record<string, unknown>>;
}

export async function listOfflineEditSessions(ctx: OfflineRecoveryContext): Promise<Record<string, unknown>> {
  const entries = [...ctx.sessions.values()].map(({ session }) => ({
    ...ctx.info(session),
    ownership: 'owned',
    recoverable: false,
    recoveryActions: [],
  }));
  const checkpoint = await ctx.persistence.loadCheckpoint?.(ctx.projectId, ctx.expectedRevision);
  if (checkpoint && !ctx.sessions.has(checkpoint.sessionId)) {
    entries.push(offlineOrphanedCheckpointInfo(checkpoint, ctx.editorUrl) as typeof entries[number]);
  }
  return { sessions: entries };
}

export async function recoverOfflineEditSession(
  ctx: OfflineRecoveryContext,
  rawSessionId: unknown,
  rawAction: unknown,
): Promise<Record<string, unknown>> {
  const id = requiredSessionId({ editSessionId: rawSessionId });
  const action = rawAction === 'resume' || rawAction === 'discard' ? rawAction : null;
  if (!action) throw new ExternalEditorCallError('rejected', 'action must be "resume" or "discard"');
  const existing = ctx.sessions.get(id);
  if (existing) {
    if (action === 'discard') return { ...(await ctx.discard(existing)), recovered: true, action };
    if (ACTIVE_SESSION_STATUSES[existing.session.status] === true) {
      return { ...ctx.info(existing.session), resumed: true, recovered: true, action };
    }
    throw new ExternalEditorCallError('rejected', `Edit session ${id} is ${existing.session.status} and cannot be resumed.`);
  }
  const checkpoint = await ctx.persistence.loadCheckpoint?.(ctx.projectId, ctx.expectedRevision);
  if (!checkpoint || checkpoint.sessionId !== id) {
    throw new ExternalEditorCallError('rejected', `No recoverable offline edit session ${id} found for the current project revision.`);
  }
  if (action === 'discard') {
    await ctx.persistence.deleteCheckpoint?.(ctx.projectId, checkpoint.sessionId, ctx.ownership);
    return { editSessionId: checkpoint.sessionId, status: 'cancelled', recovered: true, action, editorUrl: ctx.editorUrl };
  }
  const active = [...ctx.sessions.values()].find(({ session }) => ACTIVE_SESSION_STATUSES[session.status] === true);
  if (active) throw new ExternalEditorCallError('rejected', `Resolve or discard active edit session ${active.session.id} first.`);
  const session = restoreDraftingExternalEditSession(checkpoint, ctx.baseDoc);
  const run = await openOfflineSessionRun(ctx.projectId, session, true);
  ctx.runs.set(session.id, run);
  ctx.sessions.set(session.id, { session, generation: 0 });
  return { ...ctx.info(session), resumed: true, recovered: true, action };
}

/** A tool failure the runtime archived instead of returning inline. */
export function projectedFailureMessage(projected: unknown): string {
  if (projected && typeof projected === 'object' && !Array.isArray(projected)) {
    if ('error' in projected && typeof projected.error === 'string') {
      return projected.error.slice(0, 1_200);
    }
    if ('artifactId' in projected && typeof projected.artifactId === 'string') {
      return `The tool returned an archived error result. Read artifact ${projected.artifactId} for details.`;
    }
  }
  return 'The tool returned an error result.';
}
