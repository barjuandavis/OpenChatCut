import { loadServerRunDraft, type ServerRunDraft } from './serverRunDraftStore';
import { revisionOf } from './external-edit-session';
import type { ProjectDoc } from '../editor/types';
import { policyForTool } from './execution-policy';
import {
  isFrozenVerdict,
  reconcileServerTool,
  type ServerToolReconcileDecision,
} from './serverRunToolReconcile';
import { loadServerRunMetadata, SERVER_RUN_CAPABILITY_HEADER, type ServerRunMetadata } from './serverRunProtocol';
import {
  clearStoredToolAttempt,
  readStoredServerRun,
  storedClaimIdentity,
  type StoredToolAttempt,
} from './serverRunSessionStorage';
import { projectServerRunToolResult } from './serverRunToolResult';

interface ExistingOutcome {
  readonly toolCallId: string;
  readonly argsDigest: string;
  readonly result?: unknown;
  readonly error?: string;
}

/** Evidence reads never execute tools or settle unknown effects as failures. */
export interface RunEvidenceRecheck {
  readonly blocked: boolean;
  readonly summary: string;
  readonly metadata: ServerRunMetadata;
  readonly existingOutcomes: readonly ExistingOutcome[];
  readonly decisions: readonly {
    readonly toolCallId: string;
    readonly name: string;
    readonly decision: ServerToolReconcileDecision;
  }[];
}

export function collectRunEvidence(
  metadata: ServerRunMetadata,
  draft: ServerRunDraft | null,
  attempts: readonly StoredToolAttempt[],
  liveDoc: ProjectDoc,
): RunEvidenceRecheck {
  const durable = new Map((metadata.recovery?.tools ?? []).map((tool) => [tool.toolCallId, tool]));
  const drafts = new Map((draft?.tools ?? []).map((tool) => [tool.toolCallId, tool]));
  const stored = new Map(attempts.map((attempt) => [attempt.toolCallId, attempt]));
  const ids = new Set([...durable.keys(), ...drafts.keys(), ...stored.keys()]);
  const liveRevision = revisionOf(liveDoc);
  const baseRevision = draft ? revisionOf(draft.base.baseDoc) : liveRevision;
  const existingOutcomes: ExistingOutcome[] = [];
  const decisions = [...ids].map((toolCallId) => {
    const server = durable.get(toolCallId);
    const local = drafts.get(toolCallId);
    const attempt = stored.get(toolCallId);
    const argsDigest = local?.argsDigest ?? attempt?.argsDigest ?? server!.argsDigest;
    const name = local?.name ?? attempt?.name ?? server?.name ?? 'Unknown tool';
    const saved = attempt?.argsDigest === argsDigest && attempt.status === 'error'
      ? { error: attempt.error! }
      : attempt?.argsDigest === argsDigest && attempt.status === 'result'
        ? { result: attempt.result }
        : local?.error !== undefined ? { error: local.error }
          : local && Object.hasOwn(local, 'result') ? { result: local.result }
            : null;
    const decision = reconcileServerTool({
      toolCallId,
      argsDigest,
      name,
      policy: policyForTool(name, local?.args).recovery,
      durable: server ? { ...server, state: server.state ?? 'intent' } : null,
      draft: local ?? null,
      draftTools: draft?.tools ?? [],
      stored: saved,
      liveRevision,
      baseRevision,
    });
    if (server?.state === 'claimed' && server.argsDigest === argsDigest && saved
      && !isFrozenVerdict(decision.verdict)) {
      existingOutcomes.push({ toolCallId, argsDigest, ...saved });
    }
    // A claimed read is safe to repeat, but only after the server explicitly
    // grants fresh authority. A read-only re-check cannot invent its outcome.
    const unresolvedClaim = server?.state === 'claimed' && !saved;
    return {
      toolCallId,
      name,
      // A pure read the server grants `redispatch` for is safe to repeat; only
      // side-effecting claims must stay outcome-unknown.
      decision: unresolvedClaim && decision.verdict !== 'redispatch' && !isFrozenVerdict(decision.verdict)
        ? { ...decision, verdict: 'outcome-unknown' as const,
          reason: `${name} was authorized to run but has no result to resubmit yet.` }
        : decision,
    };
  });
  const blockedDecisions = decisions.filter((entry) => isFrozenVerdict(entry.decision.verdict));
  const blocked = blockedDecisions.length > 0
    || (metadata.recovery?.state === 'waiting_reconcile' && existingOutcomes.length === 0);
  return {
    blocked,
    metadata,
    existingOutcomes: blockedDecisions.length > 0 ? [] : existingOutcomes,
    decisions,
    summary: blocked
      ? ['Some operations remain unverified.',
        ...blockedDecisions.map((entry) => `· ${entry.decision.reason ?? entry.name}`),
        'Wait for verifiable results or end the task.'].join('\n')
      : existingOutcomes.length
        ? 'Tool results are ready to resubmit and still need server confirmation.'
        : 'The previous operation ended. You can continue.',
  };
}

export async function reconcileRunEvidence(
  projectId: string,
  runId: string,
  capability: string | undefined,
  liveDoc: ProjectDoc,
): Promise<RunEvidenceRecheck> {
  if (!capability) throw new Error('Stored server run capability is unavailable.');
  const metadata = await loadServerRunMetadata(projectId, runId, capability);
  // A failed evidence read is retryable; an empty draft must never stand in
  // for a failed read and turn an unknown effect into permission to execute.
  const draft = await loadServerRunDraft(projectId, runId);
  const stored = readStoredServerRun(projectId);
  return collectRunEvidence(metadata, draft, stored?.runId === runId ? stored.attempts ?? [] : [], liveDoc);
}

/** Submit only results that already exist, retaining evidence until acknowledged. */
export async function submitExistingRunOutcomes(
  projectId: string,
  runId: string,
  capability: string,
  evidence: RunEvidenceRecheck,
  active: () => boolean,
): Promise<void> {
  if (evidence.blocked) return;
  const claimId = storedClaimIdentity(projectId);
  if (!claimId) throw new Error('Browser tool claim identity is unavailable.');
  for (const outcome of evidence.existingOutcomes) {
    if (!active()) return;
    const response = await fetch(`/api/agent-runs/${encodeURIComponent(runId)}/tool-result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [SERVER_RUN_CAPABILITY_HEADER]: capability },
      body: JSON.stringify({ projectId, claimId, toolCallId: outcome.toolCallId,
        argsDigest: outcome.argsDigest,
        ...(outcome.error !== undefined ? { error: outcome.error }
          : { result: projectServerRunToolResult(outcome.result) }),
      }),
    });
    if (!response.ok) throw new Error(`Could not resubmit tool results: HTTP ${response.status}`);
    if (active()) clearStoredToolAttempt(projectId, outcome.toolCallId);
  }
}
