import type { AgentReference } from './context';
import type { AnyAction } from '../editor/store';
import { replayActions } from '../editor/store';
import type { ProjectDoc } from '../editor/types';
import { migrateProjectDoc } from '../persist/projectStore';
import {
  loadAgentArtifact,
  loadAgentRuntimeSidecar,
  MAX_ARTIFACT_BYTES,
  sha256Text,
} from '../persist/agentRuntimeStore';
import {
  projectToolResultForPersistence,
  sanitizeJsonForArtifact,
  type SanitizedArtifactJson,
} from './runtime-artifact';
import { SERVER_RUN_CAPABILITY_HEADER } from './serverRunProtocol';
import { readStoredServerRun } from './serverRunSessionStorage';

function storedRunCapabilityHeader(projectId: string, runId: string): Record<string, string> {
  const stored = readStoredServerRun(projectId);
  const capability = stored?.runId === runId ? stored.capability : undefined;
  return capability ? { [SERVER_RUN_CAPABILITY_HEADER]: capability } : {};
}

interface ServerRunDraftBaseBody {
  readonly version: 1;
  readonly kind: 'base';
  readonly text: string;
  readonly content: string;
  readonly askOnly: boolean;
  readonly references: readonly AgentReference[];
  readonly baseDoc: ProjectDoc;
}

export interface ServerRunDraftToolBody {
  readonly version: 1;
  readonly kind: 'tool';
  readonly toolCallId: string;
  readonly argsDigest: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: string;
  readonly actions: readonly AnyAction[];
  /** Auto-apply: this call's timeline edits already landed in the live project. */
  readonly landed?: boolean;
  /**
   * Project revision observed when this call landed. `landed` alone only says
   * the browser *tried* to commit; pairing it with a revision makes the claim
   * checkable after a restart, and the absence of one is reported as
   * unverifiable rather than assumed good.
   */
  readonly landedRevision?: string;
}

/** One slice of a base body that is over the artifact limit; `set` names the save it belongs to. */
interface ServerRunDraftBasePart {
  readonly version: 1;
  readonly kind: 'base-part';
  readonly set: string;
  readonly index: number;
  readonly total: number;
  readonly text: string;
}

/** Characters per base part. A slice of JSON text grows to at most 3 bytes per character
 * (CJK; an escaped quote takes 2), so every part stays within MAX_ARTIFACT_BYTES. */
const BASE_PART_CHARS = Math.floor((MAX_ARTIFACT_BYTES - 1024) / 3);
/** Up to 256 MiB of stored parts, far above any real project. */
const MAX_BASE_PARTS = 32;

export interface ServerRunDraft {
  readonly base: ServerRunDraftBaseBody;
  readonly tools: readonly ServerRunDraftToolBody[];
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function validReference(value: unknown): value is AgentReference {
  const item = record(value);
  return !!item && typeof item.id === 'string'
    && typeof item.name === 'string' && typeof item.kind === 'string';
}

function validActions(value: unknown): value is AnyAction[] {
  return Array.isArray(value) && value.every((action) => {
    const item = record(action);
    return !!item && typeof item.type === 'string';
  });
}

function parseBase(value: unknown): ServerRunDraftBaseBody | null {
  const item = record(value);
  if (!item || item.version !== 1 || item.kind !== 'base'
    || typeof item.text !== 'string' || typeof item.content !== 'string'
    || typeof item.askOnly !== 'boolean' || !Array.isArray(item.references)
    || !item.references.every(validReference)) return null;
  const baseDoc = migrateProjectDoc(item.baseDoc);
  if (!baseDoc) return null;
  return {
    version: 1,
    kind: 'base',
    text: item.text,
    content: item.content,
    askOnly: item.askOnly,
    references: item.references,
    baseDoc,
  };
}

function parseBasePart(value: unknown): ServerRunDraftBasePart | null {
  const item = record(value);
  if (!item || item.version !== 1 || item.kind !== 'base-part'
    || typeof item.set !== 'string' || typeof item.text !== 'string'
    || !Number.isSafeInteger(item.total) || !Number.isSafeInteger(item.index)
    || (item.index as number) < 0 || (item.index as number) >= (item.total as number)
    || (item.total as number) > MAX_BASE_PARTS) return null;
  return item as unknown as ServerRunDraftBasePart;
}

function parseTool(value: unknown): ServerRunDraftToolBody | null {
  const item = record(value);
  if (!item || item.version !== 1 || item.kind !== 'tool'
    || typeof item.toolCallId !== 'string' || typeof item.argsDigest !== 'string'
    || typeof item.name !== 'string' || !record(item.args) || !validActions(item.actions)
    || (item.error !== undefined && typeof item.error !== 'string')
    || (item.error === undefined && !Object.hasOwn(item, 'result'))) return null;
  return {
    version: 1,
    kind: 'tool',
    toolCallId: item.toolCallId,
    argsDigest: item.argsDigest,
    name: item.name,
    args: item.args as Record<string, unknown>,
    ...(item.error === undefined ? { result: item.result } : { error: item.error }),
    actions: item.actions,
    ...(item.landed === true ? { landed: true } : {}),
    ...(typeof item.landedRevision === 'string' ? { landedRevision: item.landedRevision } : {}),
  };
}

function artifactId(): string {
  return `srd_${crypto.randomUUID().replaceAll('-', '').slice(0, 15)}`;
}

async function storeBody(
  projectId: string,
  runId: string,
  body: ServerRunDraftBaseBody | ServerRunDraftToolBody,
): Promise<void> {
  const sanitized = sanitizeJsonForArtifact(body);
  if (!sanitized) throw new Error('Server run draft could not be sanitized.');
  const metadata = body.kind === 'tool'
    ? { toolCallId: body.toolCallId, toolName: body.name }
    : { toolName: 'server_run_draft_base' };
  if (sanitized.storedBytes <= MAX_ARTIFACT_BYTES) {
    await storeSanitized(projectId, runId, sanitized, metadata);
    return;
  }
  // Only the user's own project document may span artifacts; tool output stays capped.
  if (body.kind === 'tool') throw new Error('Server run draft exceeds the durable artifact limit.');
  const set = crypto.randomUUID();
  const total = Math.ceil(sanitized.body.length / BASE_PART_CHARS);
  if (total > MAX_BASE_PARTS) throw new Error('Server run draft exceeds the durable artifact limit.');
  for (let index = 0; index < total; index += 1) {
    const text = sanitized.body.slice(index * BASE_PART_CHARS, (index + 1) * BASE_PART_CHARS);
    const part = JSON.stringify({
      version: 1, kind: 'base-part', set, index, total, text,
    } satisfies ServerRunDraftBasePart);
    await storeSanitized(projectId, runId, {
      ...sanitized,
      body: part,
      originalChars: part.length,
      storedBytes: new TextEncoder().encode(part).byteLength,
    }, metadata);
  }
}

async function storeSanitized(
  projectId: string,
  runId: string,
  sanitized: SanitizedArtifactJson,
  metadata: { readonly toolCallId?: string; readonly toolName: string },
): Promise<void> {
  const response = await fetch(`/api/agent-runs/${encodeURIComponent(runId)}/draft`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...storedRunCapabilityHeader(projectId, runId),
    },
    body: JSON.stringify({
      projectId,
      artifact: {
        artifactId: artifactId(),
        bodySha256: await sha256Text(sanitized.body),
        originalBytes: sanitized.storedBytes,
        originalChars: sanitized.originalChars,
        redacted: sanitized.redacted,
        binaryOmitted: sanitized.binaryOmitted,
        body: sanitized.body,
        ...metadata,
      },
    }),
  });
  if (!response.ok) {
    const hint = response.status === 403
      ? 'the run capability was lost (new tab or reload); start a new run'
      : response.status === 404
        ? 'the run no longer exists on the server'
        : `HTTP ${response.status}`;
    throw new Error(`Server run draft could not be persisted (${hint}).`);
  }
}

export function saveServerRunDraftBase(
  projectId: string,
  runId: string,
  input: Omit<ServerRunDraftBaseBody, 'version' | 'kind'>,
): Promise<void> {
  return storeBody(projectId, runId, { version: 1, kind: 'base', ...input });
}

export function saveServerRunDraftTool(
  projectId: string,
  runId: string,
  input: Omit<ServerRunDraftToolBody, 'version' | 'kind' | 'result'> & {
    readonly result?: unknown;
  },
): Promise<void> {
  return storeBody(projectId, runId, {
    version: 1,
    kind: 'tool',
    ...input,
    ...(input.error === undefined
      ? { result: projectToolResultForPersistence(input.result) }
      : { error: input.error }),
  });
}
export async function clearServerRunDraft(projectId: string, runId: string): Promise<void> {
  const capabilityHeader = storedRunCapabilityHeader(projectId, runId);
  // The terminal path clears the draft while the stored run — and with it the
  // run capability this request authenticates with — is still readable. Once
  // that record is gone the request can only be rejected as 403, so a later
  // duplicate (the abandon hook runs after every terminal) would be pure noise
  // in the server log. Stale drafts are pruned by retention on the next write.
  if (!Object.keys(capabilityHeader).length) return;
  try {
    const response = await fetch(`/api/agent-runs/${encodeURIComponent(runId)}/draft/clear`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...capabilityHeader,
      },
      body: JSON.stringify({ projectId }),
    });
    if (!response.ok) throw new Error('draft clear rejected');
  } catch {
    // Best-effort cleanup; stale drafts are pruned by retention on the next write.
  }
}


export async function loadServerRunDraft(projectId: string, runId: string): Promise<ServerRunDraft | null> {
  const sidecar = await loadAgentRuntimeSidecar(projectId);
  const indexes = sidecar.artifacts
    .filter((item) => item.runId === runId && item.kind === 'server-run-draft')
    .sort((left, right) => left.createdAt - right.createdAt);
  const records = await Promise.all(indexes.map((item) => loadAgentArtifact(projectId, item.artifactId)));
  let base: ServerRunDraftBaseBody | null = null;
  const tools = new Map<string, ServerRunDraftToolBody>();
  const partSets = new Map<string, string[]>();
  for (const artifact of records) {
    if (!artifact) throw new Error('Server run draft artifact is unavailable.');
    let value: unknown;
    try { value = JSON.parse(artifact.body); } catch { throw new Error('Server run draft artifact is invalid.'); }
    const part = parseBasePart(value);
    if (part) {
      const texts = partSets.get(part.set) ?? new Array<string>(part.total);
      partSets.set(part.set, texts);
      texts[part.index] = part.text;
      // An unfinished set is a save that was interrupted: it counts as no base.
      if (Object.keys(texts).length < part.total) continue;
      try { value = JSON.parse(texts.join('')); } catch { throw new Error('Server run draft artifact is invalid.'); }
    }
    const nextBase = parseBase(value);
    if (nextBase) {
      if (base) throw new Error('Server run draft contains multiple base snapshots.');
      base = nextBase;
      continue;
    }
    const tool = part ? null : parseTool(value);
    if (!tool) throw new Error('Server run draft artifact is invalid.');
    const previous = tools.get(tool.toolCallId);
    if (previous && previous.argsDigest !== tool.argsDigest) {
      throw new Error('Server run draft contains conflicting tool calls.');
    }
    tools.set(tool.toolCallId, tool);
  }
  if (!base) return null;
  let doc = base.baseDoc;
  for (const tool of tools.values()) doc = replayActions(doc, [...tool.actions]);
  void doc;
  return { base, tools: [...tools.values()] };
}
