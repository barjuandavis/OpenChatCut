import assert from 'node:assert/strict';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';
import {
  loadAgentArtifact,
  loadAgentRuntimeSidecar,
  MAX_ARTIFACT_BYTES,
  resetAgentRuntimeStoreMemory,
  sha256Text,
  storeAgentArtifact,
} from '../persist/agentRuntimeStore.ts';
import { startAgentRun } from './runtime-ledger.ts';
import { loadServerRunDraft, saveServerRunDraftBase, saveServerRunDraftTool } from './serverRunDraftStore.ts';

// The draft endpoint is server-side; emulate it with a local artifact write.
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes('/draft/clear') && init?.method === 'POST') {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url.includes('/draft') && init?.method === 'POST') {
    if (url.includes('draft-cap-403')) return new Response('{}', { status: 403 });
    if (url.includes('draft-gone-404')) return new Response('{}', { status: 404 });
    if (url.includes('draft-other-500')) return new Response('{}', { status: 500 });
    const body = JSON.parse(String(init.body)) as {
      projectId: string; artifact: Record<string, unknown>;
    };
    const a = body.artifact;
    await storeAgentArtifact({
      version: 1,
      artifactId: String(a.artifactId),
      projectId: body.projectId,
      runId: String(url).split('/').filter(Boolean).at(-2) ?? '',
      kind: 'server-run-draft',
      bodySha256: String(a.bodySha256),
      originalBytes: Number(a.originalBytes),
      originalChars: Number(a.originalChars),
      createdAt: Date.now(),
      redacted: a.redacted === true,
      binaryOmitted: a.binaryOmitted === true,
      body: String(a.body),
      ...(typeof a.toolCallId === 'string' ? { toolCallId: a.toolCallId } : {}),
      ...(typeof a.toolName === 'string' ? { toolName: a.toolName } : {}),
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

const projectId = `server-run-draft-privacy-${Date.now()}`;
resetAgentRuntimeStoreMemory();
const recorder = await startAgentRun({
  projectId,
  userInput: 'download private media',
  askOnly: false,
});
await saveServerRunDraftTool(projectId, recorder.runId, {
  toolCallId: 'call-private-download',
  argsDigest: 'digest-private-download',
  name: 'download_media',
  args: {
    url: 'https://s3.example/private.mp4?X-Amz-Credential=AKIA_TEST&X-Amz-Signature=aws-secret&X-Amz-Expires=900',
    nested: { apiKey: 'nested-secret' },
    azure: 'https://blob.example/private.mp4?sv=2024-01-01&se=2030-01-01&sp=r&sig=azure-secret',
    gcs: 'https://storage.example/private.mp4?X-Goog-Credential=test&X-Goog-Signature=gcs-secret',
  },
  error: 'Authorization: Bearer tool-error-secret',
  actions: [],
});
const sidecar = await loadAgentRuntimeSidecar(projectId);
const index = sidecar.artifacts.find((artifact) => artifact.kind === 'server-run-draft');
assert(index, 'server-run recovery draft is indexed');
assert.equal(index.redacted, true);
assert.equal(index.binaryOmitted, false);
const artifact = await loadAgentArtifact(projectId, index.artifactId);
assert(artifact, 'server-run recovery draft body is readable');
assert.doesNotMatch(
  artifact.body,
  /AKIA_TEST|aws-secret|nested-secret|azure-secret|gcs-secret|tool-error-secret/,
);
assert.match(artifact.body, /\[REDACTED\]/);
const body = JSON.parse(artifact.body) as {
  args: { nested: { apiKey: string }; url: string; azure: string; gcs: string };
  error: string;
};
assert.equal(body.args.nested.apiKey, '[REDACTED]');
assert.match(body.args.url, /X-Amz-Signature=\[REDACTED\]/);
assert.match(body.args.azure, /sig=\[REDACTED\]/);
assert.match(body.args.gcs, /X-Goog-Signature=\[REDACTED\]/);
assert.match(body.error, /\[REDACTED\]/);
// Auto-apply marks a call as landed by re-saving it; the reload sees one record per call,
// with the flag, so the edits are not applied a second time.
await saveServerRunDraftBase(projectId, recorder.runId, {
  text: 'edit', content: 'edit', askOnly: false, references: [],
  baseDoc: {
    version: CURRENT_PROJECT_VERSION,
    assets: [],
    mediaFolders: [],
    timelines: [{ id: 'tl-1', name: 'Timeline', order: 0, fps: 30, width: 1920, height: 1080, items: [], selectedId: null }],
    activeTimelineId: 'tl-1',
  } as unknown as import('../editor/types').ProjectDoc,
});
for (const landed of [false, true]) {
  await saveServerRunDraftTool(projectId, recorder.runId, {
    toolCallId: 'call-landed-edit',
    argsDigest: 'digest-landed-edit',
    name: 'edit_item',
    args: { itemId: 'clip' },
    result: { ok: true },
    actions: [],
    ...(landed ? { landed: true } : {}),
  });
}
const draft = await loadServerRunDraft(projectId, recorder.runId);
assert(draft, 'the draft loads once a base is recorded');
const landedTools = draft.tools.filter((tool) => tool.toolCallId === 'call-landed-edit');
assert.equal(landedTools.length, 1, 'the re-save replaces the record');
assert.equal(landedTools[0]?.landed, true, 'the landed flag survives the round trip');
assert.equal(draft.tools.find((tool) => tool.toolCallId === 'call-private-download')?.landed, undefined, 'unlanded calls carry no flag');

// A project document over the artifact limit spans several artifacts; each one, and any
// single tool result, still obeys the limit.
{
  const largeProject = `server-run-draft-large-${Date.now()}`;
  const large = await startAgentRun({ projectId: largeProject, userInput: 'edit', askOnly: false });
  // Slices of this text cut through surrogate pairs and escapes.
  const text = '\u{1F3AC}"'.repeat(1_000_000) + '\u5B57\\'.repeat(2_000_000);
  const input = { text, content: 'c', askOnly: false, references: [], baseDoc: draft.base.baseDoc };
  const accept = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    posts += 1;
    return posts === 2 ? new Response('{}', { status: 500 }) : accept(url, init);
  }) as typeof fetch;
  await assert.rejects(saveServerRunDraftBase(largeProject, large.runId, input), /HTTP 500/);
  globalThis.fetch = accept;
  assert.equal(await loadServerRunDraft(largeProject, large.runId), null, 'an interrupted save is no base');
  await saveServerRunDraftBase(largeProject, large.runId, input);
  const { artifacts } = await loadAgentRuntimeSidecar(largeProject);
  assert(artifacts.length > 2 && artifacts.every((item) => item.originalBytes <= MAX_ARTIFACT_BYTES));
  const loaded = await loadServerRunDraft(largeProject, large.runId);
  assert(loaded?.base.text === text, 'a base over the limit survives the round trip');
  assert.equal(JSON.stringify(loaded.base.baseDoc), JSON.stringify(draft.base.baseDoc));
  await assert.rejects(saveServerRunDraftTool(largeProject, large.runId, {
    toolCallId: 'call-huge', argsDigest: 'd', name: 'read', args: {}, actions: [],
    result: 'x'.repeat(MAX_ARTIFACT_BYTES),
  }), /exceeds the durable artifact limit/, 'tool output stays capped');
  const storePart = (runId: string, part: Record<string, unknown>) => fetch(`/api/agent-runs/${runId}/draft`, {
    method: 'POST',
    body: JSON.stringify({ projectId: largeProject, artifact: part }),
  });
  const corrupt = async (part: Record<string, unknown>) => {
    const run = await startAgentRun({ projectId: largeProject, userInput: 'edit', askOnly: false });
    const body = JSON.stringify({ version: 1, kind: 'base-part', set: 's', index: 0, total: 1, ...part });
    await storePart(run.runId, {
      artifactId: `srd_${run.runId.replace(/[^a-z0-9]/gi, '').slice(-12)}`, body, bodySha256: await sha256Text(body),
      originalBytes: new TextEncoder().encode(body).byteLength, originalChars: body.length,
    });
    await assert.rejects(loadServerRunDraft(largeProject, run.runId), /draft artifact is invalid/);
    await run.finalize('interrupted', 'corrupt part verifier complete');
  };
  await corrupt({ total: 2 ** 40, text: '{}' });
  await corrupt({ text: JSON.stringify({
    version: 1, kind: 'tool', toolCallId: 'c', argsDigest: 'd', name: 'edit_item', args: {}, result: {}, actions: [],
  }) });
  await large.finalize('interrupted', 'large draft verifier complete');
}

await recorder.finalize('interrupted', 'privacy verifier complete');

// Error hints carry the real reason (the bare 'could not be persisted' hid
// the capability loss after tab switches/reloads).
{
  const { saveServerRunDraftBase } = await import('./serverRunDraftStore');
  const expectHint = async (runId: string, pattern: RegExp) => {
    await assert.rejects(
      saveServerRunDraftBase('project', runId, { text: 't', content: 'c', askOnly: false, references: [], baseDoc: {} as never }),
      (error: unknown) => error instanceof Error && pattern.test(error.message),
    );
  };
  await expectHint('draft-cap-403', /run capability was lost/);
  await expectHint('draft-gone-404', /no longer exists on the server/);
  await expectHint('draft-other-500', /HTTP 500/);
}

console.log('serverRunDraftStore.verify: recovery drafts redact credentials');
