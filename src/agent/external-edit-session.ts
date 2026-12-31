import type { AgentContext } from './context';
import { buildOperation, buildProposal, type Operation, type Proposal } from './proposal';
import { makeDraft, replayActions, type DraftEngine } from '../editor/store';
import type { ProjectDoc } from '../editor/types';

export type ExternalEditSessionTerminalStatus =
  | 'applied'
  | 'rejected'
  | 'cancelled'
  | 'stale'
  | 'failed';

export type ExternalEditSessionStatus =
  | 'drafting'
  | 'awaiting_review'
  | ExternalEditSessionTerminalStatus;

export type ExternalApprovalMode = 'manual' | 'auto';

export interface ExternalEditSession {
  id: string;
  clientName: string;
  approvalMode: ExternalApprovalMode;
  status: ExternalEditSessionStatus;
  baseRevision: string;
  baseDoc: ProjectDoc;
  draft: DraftEngine | null;
  operations: Operation[];
  operationCount: number;
  proposal: Proposal | null;
  createdAt: number;
  updatedAt: number;
  appliedOperationCount?: number;
}
export interface ExternalDraftCheckpoint {
  version: 1;
  sessionId: string;
  clientName: string;
  approvalMode: ExternalApprovalMode;
  baseRevision: string;
  draftDoc: ProjectDoc;
  operations: Operation[];
  createdAt: number;
  updatedAt: number;
}


export class ExternalEditSessionOutcomeError extends Error {
  readonly outcome: Exclude<ExternalEditSessionTerminalStatus, 'applied'>;

  constructor(
    outcome: Exclude<ExternalEditSessionTerminalStatus, 'applied'>,
    message: string,
  ) {
    super(message);
    this.name = 'ExternalEditSessionOutcomeError';
    this.outcome = outcome;
  }
}

const revisionCache = new WeakMap<ProjectDoc, string>();

function canonicalStringOf(value: unknown, arrayCache: Map<readonly unknown[], string>): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') return Number.isFinite(value as number) ? String(value) : 'null';
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type !== 'object') return 'null';
  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === 'function') {
    return canonicalStringOf((maybeToJson as () => unknown).call(value), arrayCache);
  }
  if (Array.isArray(value)) {
    const cached = value.length >= 32 ? arrayCache.get(value) : undefined;
    if (cached !== undefined) return cached;
    let out = '[';
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ',';
      const el = value[i];
      out += (el === undefined || typeof el === 'function' || typeof el === 'symbol')
        ? 'null'
        : canonicalStringOf(el, arrayCache);
    }
    out += ']';
    if (value.length >= 32) arrayCache.set(value, out);
    return out;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  let out = '{';
  let first = true;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const prop = record[key];
    if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
    if (!first) out += ',';
    first = false;
    out += JSON.stringify(key) + ':' + canonicalStringOf(prop, arrayCache);
  }
  out += '}';
  return out;
}

function hashFnv1a(hash: number, text: string): number {
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash;
}

/** A timeline's clips, as opposed to a transcript's words. */
const holdsArrays = (value: readonly unknown[]): boolean =>
  value.some((el) => !!el && typeof el === 'object' && Object.values(el).some(Array.isArray));

/** Emit the canonical JSON of `value` in pieces. A large flat array is one string, cached because
 * clips share transcripts; an array of clips is not, or the whole timeline would be one string. */
function emitCanonicalValue(
  value: unknown,
  emit: (text: string) => void,
  arrayCache: Map<readonly unknown[], string>,
): void {
  if (value === null || typeof value !== 'object'
    || (Array.isArray(value) && value.length >= 32 && (arrayCache.has(value) || !holdsArrays(value)))) {
    emit(canonicalStringOf(value, arrayCache));
    return;
  }
  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === 'function') {
    emitCanonicalValue((maybeToJson as () => unknown).call(value), emit, arrayCache);
    return;
  }
  if (Array.isArray(value)) {
    emit('[');
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) emit(',');
      emitCanonicalValue(value[i], emit, arrayCache);
    }
    emit(']');
    return;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  emit('{');
  let first = true;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const prop = record[key];
    if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
    if (!first) emit(',');
    first = false;
    emit(JSON.stringify(key) + ':');
    emitCanonicalValue(prop, emit, arrayCache);
  }
  emit('}');
}

function rememberRevision(doc: ProjectDoc, hash: number): string {
  const revision = `v${doc.version}-${(hash >>> 0).toString(16).padStart(8, '0')}`;
  revisionCache.set(doc, revision);
  return revision;
}

export function revisionOf(doc: ProjectDoc): string {
  const cached = revisionCache.get(doc);
  if (cached !== undefined) return cached;
  // Stream canonical JSON directly into FNV-1a while caching large shared arrays
  // (e.g. asset.transcript shared across 100+ clips) so the hash stays bit-for-bit
  // identical to legacy canonicalProjectJson without allocating 50+ MB strings.
  let hash = 0x811c9dc5;
  emitCanonicalValue(doc, (text) => { hash = hashFnv1a(hash, text); }, new Map());
  return rememberRevision(doc, hash);
}

const REVISION_SLICE_MS = 10;
/** Roughly 5 ms of hashing. */
const REVISION_SLICE_CHARS = 4_000_000;

/** revisionOf() for a host that must stay responsive: the same result, awaiting `tick` between
 * slices of hashing. The caller must not change `doc` meanwhile. */
export async function revisionOfInSlices(doc: ProjectDoc, tick: () => Promise<unknown>): Promise<string> {
  const cached = revisionCache.get(doc);
  if (cached !== undefined) return cached;
  // Clips can each hold their own transcript, so those are spelled out a few at a time first.
  const arrayCache = new Map<readonly unknown[], string>();
  let sliceEnd = performance.now() + REVISION_SLICE_MS;
  for (const list of [doc.assets, ...doc.timelines.map((timeline) => timeline.items)]) {
    for (const { transcript } of list ?? []) {
      if (!transcript || transcript.length < 32 || arrayCache.has(transcript)) continue;
      canonicalStringOf(transcript, arrayCache);
      if (performance.now() < sliceEnd) continue;
      await tick();
      sliceEnd = performance.now() + REVISION_SLICE_MS;
    }
  }
  // A shared array repeats as the same string, so this holds references, not 50+ MB of text.
  // ponytail: one piece is never split; do that if a single transcript reaches tens of MB.
  const slices: string[][] = [[]];
  let sliced = 0;
  emitCanonicalValue(doc, (text) => {
    if (sliced >= REVISION_SLICE_CHARS) {
      slices.push([]);
      sliced = 0;
    }
    slices.at(-1)!.push(text);
    sliced += text.length;
  }, arrayCache);
  let hash = 0x811c9dc5;
  for (const slice of slices) {
    await tick();
    // Not a loop here: V8 runs a hot loop inside an async function several times slower.
    hash = slice.reduce(hashFnv1a, hash);
  }
  return rememberRevision(doc, hash);
}

function normalizedClientName(value: unknown): string {
  if (typeof value !== 'string') return 'External Agent';
  const name = value.trim().slice(0, 40);
  return name || 'External Agent';
}

function normalizedApprovalMode(value: unknown): ExternalApprovalMode {
  if (value === undefined || value === 'manual') return 'manual';
  if (value === 'auto') return 'auto';
  throw new Error('approvalMode must be "manual" or "auto".');
}

export function isExternalEditSessionStale(session: ExternalEditSession, liveDoc: ProjectDoc): boolean {
  return session.baseRevision !== revisionOf(liveDoc);
}

/**
 * Move a drafting session onto the current live project instead of declaring it
 * stale. The revision is a hash of the whole project, so unrelated live changes
 * (switching the active timeline tab, a transcript landing, an autosave) used to
 * destroy an agent's draft. The captured operations are replayed on the live
 * document — the same replay an apply performs — and the session is kept only
 * when that replay succeeds. Returns null when the draft cannot be rebased.
 */
export function rebaseExternalEditSession(
  session: ExternalEditSession,
  liveDoc: ProjectDoc,
): ExternalEditSession | null {
  if (session.status !== 'drafting' || !session.draft) return null;
  let draftDoc: ProjectDoc;
  try {
    draftDoc = replayActions(liveDoc, session.operations.flatMap((operation) => operation.actions));
  } catch {
    return null;
  }
  return {
    ...session,
    baseDoc: liveDoc,
    baseRevision: revisionOf(liveDoc),
    draft: makeDraft(draftDoc),
    updatedAt: Date.now(),
  };
}

export function createExternalEditSession(
  baseDoc: ProjectDoc,
  clientName?: unknown,
  approvalMode?: unknown,
): ExternalEditSession {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    clientName: normalizedClientName(clientName),
    approvalMode: normalizedApprovalMode(approvalMode),
    status: 'drafting',
    baseRevision: revisionOf(baseDoc),
    baseDoc,
    draft: makeDraft(baseDoc),
    operations: [],
    operationCount: 0,
    proposal: null,
    createdAt: now,
    updatedAt: now,
  };
}
export function checkpointExternalEditSession(
  session: ExternalEditSession,
): ExternalDraftCheckpoint {
  if (session.status !== 'drafting' || !session.draft) {
    throw new Error(`Edit session ${session.id} is ${session.status}, not drafting.`);
  }
  return {
    version: 1,
    sessionId: session.id,
    clientName: session.clientName,
    approvalMode: session.approvalMode,
    baseRevision: session.baseRevision,
    draftDoc: session.draft.getDoc(),
    operations: session.operations,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

export function restoreDraftingExternalEditSession(
  checkpoint: ExternalDraftCheckpoint,
  baseDoc: ProjectDoc,
): ExternalEditSession {
  return {
    id: checkpoint.sessionId,
    clientName: normalizedClientName(checkpoint.clientName),
    approvalMode: normalizedApprovalMode(checkpoint.approvalMode),
    status: 'drafting',
    baseRevision: checkpoint.baseRevision,
    baseDoc,
    draft: makeDraft(checkpoint.draftDoc),
    operations: checkpoint.operations,
    operationCount: checkpoint.operations.length,
    proposal: null,
    createdAt: checkpoint.createdAt,
    updatedAt: checkpoint.updatedAt,
  };
}

/** Draft contexts deliberately omit live project navigation/rename callbacks.
 *  The session's approvalMode still reaches the external real-tool gate, so
 *  auto (YOLO) sessions skip that external-client confirmation. */
export function externalDraftContext(session: ExternalEditSession, live: AgentContext): AgentContext {
  if (!session.draft) throw new Error(`Edit session ${session.id} is no longer writable.`);
  return {
    commands: session.draft.commands,
    getState: session.draft.getState,
    getDoc: session.draft.getDoc,
    getCreativeMode: live.getCreativeMode,
    setCreativeMode: live.setCreativeMode,
    templates: live.templates,
    audio: live.audio,
    getProjectId: live.getProjectId,
    getOfflineMediaSrcs: live.getOfflineMediaSrcs,
    getApprovalMode: () => session.approvalMode,
  };
}

/** Isolate one tool call so a throwing tool cannot leave a half-written draft. */
export function forkExternalEditSession(session: ExternalEditSession): ExternalEditSession {
  if (session.status !== 'drafting' || !session.draft) {
    throw new Error(`Edit session ${session.id} is ${session.status}, not drafting.`);
  }
  return { ...session, draft: makeDraft(session.draft.getDoc()) };
}

/** Capture only EditorCore actions; the live project remains untouched. */
export function captureExternalToolActions(
  session: ExternalEditSession,
  tool: string,
  args: Record<string, unknown>,
): ExternalEditSession {
  if (!session.draft) throw new Error(`Edit session ${session.id} is no longer writable.`);
  const actions = session.draft.takeActions();
  const operations = actions.length
    ? [...session.operations, buildOperation(tool, args, actions)]
    : session.operations;
  return { ...session, operations, operationCount: operations.length, updatedAt: Date.now() };
}

export function reviewExternalEditSession(
  session: ExternalEditSession,
  summary?: unknown,
): ExternalEditSession {
  if (session.status !== 'drafting' || !session.draft) {
    throw new Error(`Edit session ${session.id} is ${session.status}, not drafting.`);
  }
  if (!session.operationCount) throw new Error('The edit session has no staged project changes to review.');
  const text = typeof summary === 'string' ? summary.trim() : '';
  const proposal = buildProposal(session.operations, text, session.baseDoc, session.draft.getState());
  return {
    ...session,
    status: 'awaiting_review',
    draft: null,
    proposal: { ...proposal, title: session.clientName },
    updatedAt: Date.now(),
  };
}

export function restoreExternalEditSession(input: {
  sessionId: string;
  clientName: string;
  approvalMode?: ExternalApprovalMode;
  status?: 'awaiting_review' | ExternalEditSessionTerminalStatus | 'discarded';
  baseRevision: string;
  createdAt: number;
  appliedOperationCount?: number;
  operationCount: number;
  proposal: Proposal | null;
}, fallbackDoc: ProjectDoc): ExternalEditSession {
  const status = input.status === 'discarded' ? 'cancelled' : input.status ?? 'awaiting_review';
  return {
    id: input.sessionId,
    clientName: input.clientName,
    approvalMode: normalizedApprovalMode(input.approvalMode),
    status,
    baseRevision: input.baseRevision,
    baseDoc: input.proposal?.baseDoc ?? fallbackDoc,
    draft: null,
    operations: input.proposal?.options[0].operations ?? [],
    operationCount: input.operationCount,
    proposal: status === 'awaiting_review' ? input.proposal : null,
    createdAt: input.createdAt,
    updatedAt: Date.now(),
    appliedOperationCount: input.appliedOperationCount,
  };
}

export function finishExternalEditSession(
  session: ExternalEditSession,
  status: ExternalEditSessionTerminalStatus,
  appliedOperationCount?: number,
): ExternalEditSession {
  return {
    ...session,
    status,
    draft: null,
    proposal: null,
    updatedAt: Date.now(),
    appliedOperationCount,
  };
}
