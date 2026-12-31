import type { ExternalEditSession } from './external-edit-session';
import { ExternalEditSessionOutcomeError, finishExternalEditSession } from './external-edit-session';
import {
  EXTERNAL_ACTIVE_STATUSES,
  externalSessionId,
} from './external-bridge-session';

interface RecoveryDependencies {
  projectId: string;
  sessions: Map<string, ExternalEditSession>;
  currentRevision: () => string;
  info: (session: ExternalEditSession) => unknown;
  requireSession: (sessionId: string) => ExternalEditSession;
  discard: (session: ExternalEditSession) => Promise<unknown>;
  markStale: (session: ExternalEditSession) => Promise<void>;
  /** Moves a drafting session onto the live project; null when it cannot. */
  rebase?: (session: ExternalEditSession) => Promise<ExternalEditSession | null>;
}

export async function executeExternalSessionRecovery(
  name: 'list_edit_sessions' | 'recover_edit_session',
  rawArgs: Record<string, unknown>,
  args: Record<string, unknown>,
  binding: { projectId: string },
  dependencies: RecoveryDependencies,
): Promise<unknown> {
  if (binding.projectId !== dependencies.projectId) {
    throw new ExternalEditSessionOutcomeError(
      'stale',
      'The editor call belongs to a different project.',
    );
  }
  if (name === 'list_edit_sessions') {
    return [...dependencies.sessions.values()].map(dependencies.info);
  }
  const session = dependencies.requireSession(externalSessionId(rawArgs));
  if (!EXTERNAL_ACTIVE_STATUSES.has(session.status)) return dependencies.info(session);
  if (args.action === 'discard') return dependencies.discard(session);
  if (args.action !== 'resume') {
    throw new ExternalEditSessionOutcomeError('rejected', 'action must be "resume" or "discard".');
  }
  if (session.baseRevision !== dependencies.currentRevision()) {
    // Resuming after a reload or reconnect usually meets a project that moved
    // on in unrelated ways; rebase the draft rather than lose it.
    const rebased = session.status === 'drafting' ? await dependencies.rebase?.(session) : null;
    if (rebased) return dependencies.info(rebased);
    await dependencies.markStale(session);
    throw new ExternalEditSessionOutcomeError(
      'stale',
      `Edit session ${session.id} cannot be resumed because the project revision changed.`,
    );
  }
  return dependencies.info(session);
}

/**
 * Close an abandoned draft; one with edits or a call in progress is left alone. The session closes
 * in memory in the same tick as that check, so a call arriving during the writes is refused
 * instead of having its edit thrown away.
 */
export async function discardIdleExternalSession(
  sessionId: string,
  sessions: Map<string, ExternalEditSession>,
  busy: boolean,
  persistCancelled: (session: ExternalEditSession) => Promise<void>,
): Promise<void> {
  const session = sessions.get(sessionId);
  if (busy || session?.status !== 'drafting' || session.operationCount > 0) return;
  sessions.set(sessionId, finishExternalEditSession(session, 'cancelled'));
  try {
    await persistCancelled(session);
  } catch (error) {
    sessions.set(sessionId, session);
    throw error;
  }
}

export async function discardOrphanedExternalSessions(
  sessionIds: readonly string[],
  sessions: Map<string, ExternalEditSession>,
  discard: (session: ExternalEditSession) => Promise<unknown>,
): Promise<void> {
  for (const sessionId of sessionIds) {
    const session = sessions.get(sessionId);
    // awaiting_review proposals belong to the human reviewer, not the MCP transport.
    if (session?.status !== 'drafting') continue;
    try {
      await discard(session);
    } catch {
      // Best-effort: a disconnected transport must not wedge begin_edit_session.
    }
  }
}
