// A real ~11.5 MB project could not start any server agent: its recovery draft went into one
// 8 MiB artifact. Clearing the chat then failed on every click, because an abandoned external
// edit session kept its run active and desktop IPC dropped the reason. This drives the browser
// code against the real run routes and SQLite store, over an IPC boundary shaped like Electron's.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentContext } from '../../src/agent/context.ts';
import type { DisplayMessage } from '../../src/agent/agent-session.ts';
import type { AgentHookState } from '../../src/agent/useAgentState.ts';
import type { ServerRunSendEnvironment } from '../../src/agent/serverRunSend.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { isolateVerifyHome } from '../../shared/verify-home.ts';

const root = mkdtempSync(join(tmpdir(), 'occ-large-run-'));
const restoreHome = isolateVerifyHome(root);
const values = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  },
});

// Runtime profile is cached at module load; import only after HOME isolation.
const { createMiniConnect } = await import('../../desktop/mini-connect.ts');
const { agentRunsPlugin } = await import('./routes.ts');
const { flushServerRunPersistence } = await import('./store.ts');
const { RUN_RECOVERY_DB_ENV, RunRecoveryStore, resetRunRecoveryStoreForTest } = await import('./run-recovery-store.ts');
const store = await import('../plugins/project-store.ts');
const { configureSharedKvBackend } = await import('../../src/persist/sharedKv.ts');
const { executeProjectStoreIpcRequest } = await import('../project-store-transport.ts');
const { closeSqliteProjectStore } = await import('../storage/sqlite-store.ts');
const { sendServerRun } = await import('../../src/agent/serverRunSend.ts');
const { finishRecoveredRun } = await import('../../src/agent/serverRunRecovery.ts');
const { releaseServerRunOwnership } = await import('../../src/agent/serverRunOwnership.ts');
const { loadServerRunDraft } = await import('../../src/agent/serverRunDraftStore.ts');
const { useServerRunProposalCallbacks } = await import('../../src/agent/serverRunProposalLifecycle.ts');
const { clearAgentHistory } = await import('../../src/agent/useAgentHistoryActions.ts');
const { ExternalBridgeRuntime } = await import('../../src/agent/external-bridge-runtime.ts');
const { revisionOf } = await import('../../src/agent/external-edit-session.ts');
const { applyCodexAgentStatus } = await import('../../src/agent/model-selection.ts');
const { DEFAULT_AGENT_SETTINGS } = await import('../../src/agent/settings/agentSettings.ts');
const { makeDraft } = await import('../../src/editor/store.ts');
const { docFromTimeline, migrateProjectDoc } = await import('../../src/persist/projectStore.ts');
const { loadExternalProposal } = await import('../../src/persist/externalProposalStore.ts');
const {
  createAgentRun, loadAgentRuntimeSidecar, MAX_ARTIFACT_BYTES, mutate, sha256Text,
} = await import('../../src/persist/agentRuntimeStore.ts');

process.env[RUN_RECOVERY_DB_ENV] = join(root, 'run-recovery.sqlite3');
resetRunRecoveryStoreForTest(new RunRecoveryStore(process.env[RUN_RECOVERY_DB_ENV]));

// Browser and server share one process, hence one store. The browser caches the session marker the
// server just wrote in its own IndexedDB; here that would be a second write of a server-managed row.
const activatePersistence = () => configureSharedKvBackend({
  get: async <T,>(key: string) => (await store.getStoredEntry(key)).value as T | undefined,
  set: async (key, value) => {
    if (!key.startsWith('agent-session-generation:')) await store.setStoredEntry(key, value);
  },
  delete: store.deleteStoredEntry,
  keys: store.listStoredKeys,
  writeAgentRuntime: store.writeAgentRuntime,
  updateAgentRunLease: store.updateStoredAgentRunLease,
});

const started: string[] = [];
const app = createMiniConnect((error) => { throw error; });
const configure = agentRunsPlugin({ activatePersistence, executeRun: async (run) => { started.push(run.id); } }).configureServer;
if (typeof configure !== 'function') throw new Error('agent run plugin has no configureServer hook');
configure({ middlewares: app, config: { logger: console } } as never);
const server = createServer((req, res) => app.handle(req, res));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address === 'object');
const origin = `http://127.0.0.1:${address.port}`;
const realFetch = globalThis.fetch;
let draftStatus = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (draftStatus && String(input).endsWith('/draft')) return new Response('{}', { status: draftStatus });
  let body = init?.body;
  if (String(input) === '/api/agent-runs/') {
    // The load_skill schema lists the skills Vite bundles, and there are none under tsx.
    const payload = JSON.parse(String(body)) as { tools: Array<{ name: string }> };
    body = JSON.stringify({ ...payload, tools: payload.tools.filter((tool) => tool.name !== 'load_skill') });
  }
  return realFetch(`${origin}${String(input)}`, {
    ...init, body, headers: { ...init?.headers as Record<string, string>, Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
  });
}) as typeof fetch;

// ipcRenderer.invoke rejects with a new Error that carries only the original's text.
let ipcFailure: Error | undefined;
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    location: { href: 'http://127.0.0.1/' }, addEventListener: () => undefined, removeEventListener: () => undefined,
    openChatCutDesktop: {
      projectStore: async (request: unknown) => {
        try {
          if (ipcFailure) throw ipcFailure;
          return structuredClone(await executeProjectStoreIpcRequest(structuredClone(request)));
        } catch (error) {
          throw new Error(`Error invoking remote method 'openchatcut:project-store': ${String(error)}`);
        }
      },
    },
  },
});

const model = 'codex-test-model';
applyCodexAgentStatus({
  installed: true, version: '0.180.0', loginPending: false,
  account: { type: 'chatgpt', email: null, planType: null },
}, model, 'low', [{
  id: model, label: model, isDefault: true, defaultReasoningEffort: 'low',
  supportedReasoningEfforts: [{ reasoningEffort: 'low', description: '' }],
}]);

/** 65 clips that each carry their own transcript, so storage compaction has nothing to share. */
function largeProject(): ProjectDoc {
  const items = Array.from({ length: 65 }, (_, clip) => ({
    id: `clip-${clip}`, kind: 'video', name: `Clip ${clip}`, src: `/media/${clip}.mp4`,
    track: 'V1', start: clip * 300, duration: 300, startFrame: clip * 300, durationInFrames: 300,
    transcript: Array.from({ length: 2_700 }, (_word, word) => ({
      id: `w-${clip}-${word}`, text: word % 7 ? `word "${word}"` : '\u5B57\u5E55\u{1F3AC}', start: word * 100, end: word * 100 + 90,
    })),
  }));
  const doc = migrateProjectDoc(docFromTimeline({
    fps: 30, width: 1920, height: 1080, items, selectedId: null,
  } as never));
  assert(doc);
  return doc;
}

const doc = largeProject();
assert(Buffer.byteLength(JSON.stringify(doc)) > 10 * 1024 * 1024 && MAX_ARTIFACT_BYTES < 10 * 1024 * 1024);

function browser(projectId: string) {
  const draft = makeDraft(doc);
  const ctx = {
    commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc,
    getProjectId: () => projectId, getCreativeMode: () => null, templates: [], audio: [],
  } as unknown as AgentContext;
  const view = { messages: [] as DisplayMessage[], subscribed: [] as string[] };
  const setMessages = (next: DisplayMessage[] | ((current: DisplayMessage[]) => DisplayMessage[])) => {
    view.messages = typeof next === 'function' ? next(view.messages) : next;
  };
  const nothing = () => undefined;
  const state = {
    runningRef: { current: false }, abortRef: { current: null }, proposalRef: { current: null },
    ctxRef: { current: ctx }, hydratedRef: { current: true }, hydrationEpochRef: { current: 0 },
    llmRef: { current: [] }, llmProviderRef: { current: 'openai' }, setMessages,
    setRunning: nothing, setProposalStale: nothing, setChangeLog: nothing, setHydrated: nothing,
    replaceContextUsage: nothing,
  } as unknown as AgentHookState;
  let callbacks: ReturnType<typeof useServerRunProposalCallbacks> | undefined;
  renderToStaticMarkup(createElement(() => {
    callbacks = useServerRunProposalCallbacks(state, ctx, projectId);
    return null;
  }));
  const options = { enabled: true, ...callbacks! };
  const ref = <T,>(current: T) => ({ current });
  const refs = {
    enabled: ref(true), ready: ref(true), running: ref(false), context: ref(ctx),
    settings: ref(DEFAULT_AGENT_SETTINGS), options: ref(options), abort: ref(null), runId: ref<string | null>(null),
    capability: ref(null), cursor: ref(0), runProject: ref(null), terminalRun: ref(null), frozenRun: ref(null),
    staleRecoveryRun: ref(null), assistantText: ref(''), assistantThinking: ref(''),
  };
  const finishRun: ServerRunSendEnvironment['finishRun'] = async (runId, status) => {
    await finishRecoveredRun({ projectId, runId, status, assistantText: '', onTerminal: options.onTerminal });
    releaseServerRunOwnership(projectId, runId);
    refs.running.current = false;
  };
  const unexpected = (name: string) => () => { throw new Error(`unexpected ${name}`); };
  const environment = {
    projectId, refs, setRunning: nothing, updateMessages: setMessages,
    appendMessage: (message: DisplayMessage) => setMessages((current) => [...current, message]),
    toolExecutor: { start: nothing }, subscribe: (runId: string) => { view.subscribed.push(runId); }, finishRun,
    scheduleRecovery: unexpected('recovery'), scheduleAdmissionRecovery: unexpected('admission recovery'),
    abandonStaleRecovery: unexpected('abandon'),
  } as unknown as ServerRunSendEnvironment;
  return { ctx, draft, view, state, finishRun, send: (text: string) => sendServerRun(environment, text) };
}
const errors = (messages: DisplayMessage[]) => messages.filter((item) => item.role === 'error').map((item) => item.text);
/** Date the project's run events 11 minutes back: past the idle limit for external sessions. */
const goIdle = (projectId: string) => mutate(projectId, (current) => [{
  ...current,
  runs: current.runs.map((run) => ({
    ...run, events: run.events.map((event) => ({ ...event, createdAt: event.createdAt - 11 * 60_000 })),
  })),
}, undefined]);
const runs = async (projectId: string) => (await loadAgentRuntimeSidecar(projectId)).runs;

try {
  // The turn starts, its base survives a reload, and the finished run does not block clearing.
  {
    const projectId = 'large-project';
    const page = browser(projectId);
    await page.send('Trim the first clip.');
    assert.deepEqual(errors(page.view.messages), []);
    assert.equal(started.length, 1, 'the server executes the run');
    assert.deepEqual(page.view.subscribed, started, 'the browser follows it');
    const saved = await loadServerRunDraft(projectId, started[0]!);
    assert(saved && JSON.stringify(saved.base.baseDoc) === JSON.stringify(doc), 'recovery gets the whole base document');
    const { artifacts } = await loadAgentRuntimeSidecar(projectId);
    assert(artifacts.length > 1 && artifacts.every((item) => item.originalBytes <= MAX_ARTIFACT_BYTES));
    await page.finishRun(started[0]!, 'cancelled');
    await flushServerRunPersistence();
    assert.equal((await loadAgentRuntimeSidecar(projectId)).artifacts.length, 0, 'finishing removes every draft part');
    await clearAgentHistory(page.state, projectId);
    assert.deepEqual(errors(page.view.messages), []);
    assert.equal((await runs(projectId)).length, 0);
  }

  // A draft that cannot be saved ends its run, so clearing works right after the failure.
  {
    const projectId = 'failed-draft';
    const page = browser(projectId);
    draftStatus = 500;
    await page.send('Trim the first clip.');
    draftStatus = 0;
    await flushServerRunPersistence();
    assert.match(errors(page.view.messages).join(), /could not be persisted \(HTTP 500\)/);
    assert.deepEqual((await runs(projectId)).map((run) => run.status), ['aborted'], 'no active run is left behind');
    await clearAgentHistory(page.state, projectId);
    assert.deepEqual(page.view.messages, [], 'clearing works after a failed turn');
    assert.equal((await runs(projectId)).length, 0);
  }

  // External edit session: an open one blocks with its client's name, an abandoned one is closed.
  {
    const projectId = 'external-session';
    const page = browser(projectId);
    const bridge = new ExternalBridgeRuntime(projectId, 'editor', () => page.ctx, () => undefined);
    const binding = { projectId, editorInstanceId: 'editor', baseRevision: revisionOf(page.draft.getDoc()) };
    await bridge.execute('begin_edit_session', { clientName: 'Claude' }, binding);
    const discard = (id: string) => bridge.discardIdleSession(id);
    await clearAgentHistory(page.state, projectId, discard);
    assert.match(errors(page.view.messages).join(), /Claude still has an edit session open/);
    assert.deepEqual((await runs(projectId)).map((run) => run.status), ['running'], 'a session in use is left alone');

    await goIdle(projectId);
    await clearAgentHistory(page.state, projectId, discard);
    assert.deepEqual(page.view.messages, [], 'an abandoned empty session no longer blocks clearing');
    assert.equal((await runs(projectId)).length, 0);
    assert.equal((await loadExternalProposal(projectId))?.status, 'cancelled');
    await bridge.execute('begin_edit_session', { clientName: 'Claude' }, binding);
    await bridge.disconnect();
  }

  // Clearing never costs an external client its edits, whenever they arrive.
  {
    const projectId = 'external-edits';
    const page = browser(projectId);
    const bridge = new ExternalBridgeRuntime(projectId, 'editor', () => page.ctx, () => undefined);
    const binding = { projectId, editorInstanceId: 'editor', baseRevision: revisionOf(page.draft.getDoc()) };
    const begin = async () => (await bridge.execute(
      'begin_edit_session', { clientName: 'Claude', approvalMode: 'manual' }, binding,
    ) as { editSessionId: string }).editSessionId;
    const edit = (editSessionId: string, ratio: string) => (
      bridge.execute('set_aspect_ratio', { editSessionId, ratio }, binding)
    );
    const assertKept = async (operationCount: number, why: string) => {
      const kept = await loadExternalProposal(projectId);
      assert.deepEqual([kept?.status, kept?.operationCount, kept?.draftCheckpoint?.operations.length],
        ['drafting', operationCount, operationCount], why);
      assert.deepEqual((await runs(projectId)).map((run) => run.status), ['running']);
      assert.match(errors(page.view.messages).at(-1)!, /Claude still has an edit session open/);
    };

    const sessionId = await begin();
    await goIdle(projectId);
    let landing: Promise<unknown> | undefined;
    await clearAgentHistory(page.state, projectId, async (id) => {
      landing = edit(id, '1:1');
      await bridge.discardIdleSession(id);
    });
    await landing;
    await assertKept(1, 'an edit in progress when the discard starts is kept');

    await goIdle(projectId);
    let asked = false;
    await clearAgentHistory(page.state, projectId, async () => { asked = true; });
    assert.equal(asked, false, 'an idle session with edits is never offered for discard');
    await bridge.discardIdleSession(sessionId);
    await assertKept(1, 'an idle session with edits survives, even when asked to close');

    globalThis.requestAnimationFrame = (callback) => { callback(0); return 1; };
    await bridge.execute('review_edit_session', { editSessionId: sessionId, summary: 'Square' }, binding);
    await clearAgentHistory(page.state, projectId, (id) => bridge.discardIdleSession(id));
    assert.match(errors(page.view.messages).at(-1)!, /proposal from Claude is waiting for your review.*Apply or reject it/);
    assert.equal((await loadExternalProposal(projectId))?.status, 'awaiting_review');
    await bridge.reject();

    const empty = await begin();
    const closing = bridge.discardIdleSession(empty);
    await assert.rejects(edit(empty, '9:16'), /is cancelled/, 'a call that arrives during the discard is refused');
    await closing;
    assert.equal((await loadExternalProposal(projectId))?.status, 'cancelled');
    await clearAgentHistory(page.state, projectId);
    assert.deepEqual(page.view.messages, []);
    await bridge.disconnect();
  }

  // Any other failure says what went wrong, over IPC too.
  {
    const projectId = 'blocked-clear';
    const page = browser(projectId);
    const now = Date.now();
    await createAgentRun({
      version: 1, runId: 'other-run', projectId, status: 'running', askOnly: false, userInputPreview: 'other',
      userInputDigest: await sha256Text('other'), createdAt: now, updatedAt: now,
      artifactIds: [], checkpointIds: [], proposalIds: [], events: [],
    });
    await clearAgentHistory(page.state, projectId);
    assert.match(errors(page.view.messages).at(-1)!, /Run other-run \(running\) is still active/);
    ipcFailure = new Error('database or disk is full');
    await clearAgentHistory(page.state, projectId);
    ipcFailure = undefined;
    assert.equal(errors(page.view.messages).at(-1), 'Unable to clear context and run history.\ndatabase or disk is full');
  }
  console.log('large-project-run.verify: an 11 MB project runs an agent, and clearing works or says why');
} finally {
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  server.close();
  resetRunRecoveryStoreForTest();
  closeSqliteProjectStore();
  restoreHome();
  rmSync(root, { recursive: true, force: true });
}
