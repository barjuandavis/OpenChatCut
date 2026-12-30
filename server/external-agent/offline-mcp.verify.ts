import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateVerifyHome } from '../../shared/verify-home.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { versionRows } from '../../shared/project-version-keys.ts';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';

function projectDoc(width = 1920, height = 1080, fit?: 'cover' | 'contain'): ProjectDoc {
  return {
    version: CURRENT_PROJECT_VERSION,
    assets: [],
    mediaFolders: [],
    activeTimelineId: 'timeline-1',
    timelines: [{
      id: 'timeline-1',
      name: 'Timeline 1',
      order: 0,
      fps: 30,
      width,
      height,
      items: [],
      selectedId: null,
      trackOrder: ['track-v1'],
      tracks: { 'track-v1': { kind: 'video' } },
      ...(fit ? { fit } : {}),
    }],
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}

function resultField(result: CallToolResult, key: string): unknown {
  const content = result.structuredContent;
  assert(content && key in content);
  return content[key];
}

function sessionId(result: CallToolResult): string {
  const value = resultField(result, 'editSessionId');
  assert.equal(typeof value, 'string');
  return value;
}

const root = await mkdtemp(join(tmpdir(), 'occ-offline-mcp-'));
const restoreHome = isolateVerifyHome(root);

// The store captures the profile home at module evaluation; delay these known
// modules so this verification can never touch the user's real project data.
const { getStoredEntry, listStoredKeys, setStoredEntry } = await import('../plugins/project-store.ts');
const { resetSqliteStoreForTests } = await import('../storage/sqlite-store.ts');
const { resetSearchForTests } = await import('../storage/fulltext-search.ts');
const {
  registerEditor,
  resetExternalAgentBrokerForTest,
  unregisterEditor,
} = await import('./broker.ts');
const {
  handleMcpRequest,
  mcpSessionsForTest,
  resetMcpSessionsForTest,
} = await import('./mcp.ts');
const { projectMcpReply } = await import('./mcp-result.ts');
const { listExternalProjects } = await import('./projects.ts');

const projectId = 'offline-mcp-project';
await setStoredEntry(`project:${projectId}`, projectDoc());
await setStoredEntry('projects', [{ id: projectId, name: 'Offline MCP', updatedAt: 1 }]);
await resetMcpSessionsForTest();
resetExternalAgentBrokerForTest();

const server = createServer((req, res) => {
  void handleMcpRequest(req, res, 'http://127.0.0.1').catch((error) => {
    if (!res.headersSent) res.writeHead(500);
    res.end(error instanceof Error ? error.message : String(error));
  });
});
const port = await listen(server);
const mcpUrl = new URL(`http://127.0.0.1:${port}/mcp`);
const clients: Array<{ client: Client; transport: StreamableHTTPClientTransport }> = [];

async function connectWithTransport(name: string): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(mcpUrl);
  await client.connect(transport);
  const entry = { client, transport };
  clients.push(entry);
  return entry;
}

async function connect(name: string): Promise<Client> {
  return (await connectWithTransport(name)).client;
}

try {
  const client = await connect('offline-flow');
  const initialTools = new Set((await client.listTools()).tools.map((tool) => tool.name));
  assert.equal(initialTools.has('target_project'), true);
  assert.equal(initialTools.has('untarget_project'), true);
  assert.equal(initialTools.has('list_edit_sessions'), true);
  assert.equal(initialTools.has('recover_edit_session'), true);
  assert.equal(initialTools.has('set_aspect_ratio'), true);
  assert.equal(initialTools.has('apply_layout'), true);
  assert.equal(initialTools.has('view_timeline_frames'), true);
  assert.equal(initialTools.has('view_asset_frames'), true);
  assert.equal(initialTools.has('submit_render_job'), false);

  const target = await client.callTool({ name: 'target_project', arguments: { projectId } });
  assert.notEqual(target.isError, true);
  assert.equal(resultField(target, 'bindingMode'), 'offline');
  assert.equal(mcpSessionsForTest()[0].bindingMode, 'offline');

  assert.ok(initialTools.has('edit_project'));
  for (const args of [{ action: 'update', projectId: 'other', name: 'Wrong' }, { action: 'speaker-update' }]) {
    const rejected = await client.callTool({ name: 'edit_project', arguments: args });
    assert.equal(rejected.isError, true);
  }
  const rename = await client.callTool({
    name: 'edit_project', arguments: { action: 'update', name: 'Corrected', description: 'First' },
  });
  assert.equal(rename.isError, undefined);
  const projects = (await getStoredEntry('projects')).value as Record<string, unknown>[];
  assert.equal(projects.length, 1);
  assert.equal(projects[0].id, projectId);
  assert.equal(projects[0].name, 'Corrected');
  assert.equal(projects[0].description, 'First');
  await client.callTool({ name: 'edit_project', arguments: { action: 'update', json: '{"name":"Final"}' } });
  assert.equal(((await getStoredEntry('projects')).value as { name: string }[])[0].name, 'Final');

  const manual = await client.callTool({ name: 'begin_edit_session', arguments: { approvalMode: 'manual' } });
  assert.equal(manual.isError, true);
  assert.equal(resultField(manual, 'outcome'), 'rejected');

  const begin = await client.callTool({ name: 'begin_edit_session', arguments: { approvalMode: 'auto' } });
  const editSessionId = sessionId(begin);
  const edit = await client.callTool({
    name: 'set_aspect_ratio',
    arguments: { editSessionId, ratio: '9:16', fit: 'contain' },
  });
  assert.notEqual(edit.isError, true);
  // Catalog-driven tools must work over the real MCP transport too: the offline
  // session's context carries the bundled template registry.
  const templates = await client.callTool({ name: 'list_templates', arguments: { editSessionId } });
  assert.notEqual(templates.isError, true);
  const total = resultField(templates, 'total');
  assert.equal(typeof total, 'number');
  assert.ok(total > 100, `expected the bundled template catalog, got ${String(total)}`);
  const review = await client.callTool({
    name: 'review_edit_session',
    arguments: { editSessionId, summary: 'Vertical edit' },
  });
  assert.equal(resultField(review, 'status'), 'applied');
  assert.deepEqual((await getStoredEntry(`project:${projectId}`)).value, projectDoc(1080, 1920, 'contain'));
  const versions = versionRows(await listStoredKeys(), projectId);
  assert.equal(versions.length, 1);
  const version = (await getStoredEntry(versions[0]!.key)).value;
  assert(version && typeof version === 'object' && 'doc' in version);
  assert.deepEqual(version.doc, projectDoc());

  const staleClient = await connect('offline-stale');
  await staleClient.callTool({ name: 'target_project', arguments: { projectId } });
  const staleId = sessionId(await staleClient.callTool({
    name: 'begin_edit_session',
    arguments: { approvalMode: 'auto' },
  }));
  await staleClient.callTool({
    name: 'set_aspect_ratio',
    arguments: { editSessionId: staleId, ratio: '16:9' },
  });
  const concurrent = projectDoc(1280, 720);
  await setStoredEntry(`project:${projectId}`, concurrent);
  const staleReview = await staleClient.callTool({
    name: 'review_edit_session',
    arguments: { editSessionId: staleId },
  });
  assert.equal(staleReview.isError, true);
  assert.equal(resultField(staleReview, 'outcome'), 'stale');
  assert.deepEqual((await getStoredEntry(`project:${projectId}`)).value, concurrent);

  const takeoverClient = await connect('offline-takeover');
  await takeoverClient.callTool({ name: 'target_project', arguments: { projectId } });
  const takeoverId = sessionId(await takeoverClient.callTool({
    name: 'begin_edit_session',
    arguments: { approvalMode: 'auto' },
  }));
  await takeoverClient.callTool({
    name: 'set_aspect_ratio',
    arguments: { editSessionId: takeoverId, ratio: '9:16' },
  });
  registerEditor(projectId, 'browser-owner', 'browser-revision', []);
  const takeoverReview = await takeoverClient.callTool({
    name: 'review_edit_session',
    arguments: { editSessionId: takeoverId },
  });
  assert.equal(takeoverReview.isError, true);
  assert.equal(resultField(takeoverReview, 'outcome'), 'stale');
  assert.deepEqual((await getStoredEntry(`project:${projectId}`)).value, concurrent);
  await unregisterEditor(projectId, 'browser-owner');

  // apply_layout must execute in offline MCP drafts and persist per-clip transforms/crops.
  const layoutDoc = projectDoc(1080, 1920, 'cover');
  layoutDoc.timelines[0].trackOrder = ['track-v2', 'track-v1'];
  layoutDoc.timelines[0].tracks = { 'track-v1': { kind: 'video' }, 'track-v2': { kind: 'video' } };
  layoutDoc.timelines[0].items = [
    { id: 'clip-top', kind: 'video', name: 'Top', track: 'track-v2', startFrame: 0, durationInFrames: 90, src: '/media/uploads/demo.mp4' },
    { id: 'clip-bottom', kind: 'video', name: 'Bottom', track: 'track-v1', startFrame: 0, durationInFrames: 90, src: '/media/uploads/demo.mp4' },
  ];
  await setStoredEntry(`project:${projectId}`, layoutDoc);
  const layoutClient = await connect('offline-layout');
  await layoutClient.callTool({ name: 'target_project', arguments: { projectId } });
  const layoutSessionId = sessionId(await layoutClient.callTool({
    name: 'begin_edit_session',
    arguments: { approvalMode: 'auto' },
  }));
  const layoutResult = await layoutClient.callTool({
    name: 'apply_layout',
    arguments: {
      editSessionId: layoutSessionId,
      layout: '2up-vertical',
      assignments: [
        { slot: 'top', itemId: 'clip-top' },
        { slot: 'bottom', itemId: 'clip-bottom' },
      ],
    },
  });
  assert.notEqual(layoutResult.isError, true);
  assert.equal(resultField(layoutResult, 'layout'), '2up-vertical');
  const layoutReview = await layoutClient.callTool({
    name: 'review_edit_session',
    arguments: { editSessionId: layoutSessionId, summary: '2up vertical split' },
  });
  assert.equal(resultField(layoutReview, 'status'), 'applied');
  const savedLayoutDoc = (await getStoredEntry(`project:${projectId}`)).value as ProjectDoc;
  const savedTop = savedLayoutDoc.timelines[0].items.find((item) => item.id === 'clip-top');
  const savedBottom = savedLayoutDoc.timelines[0].items.find((item) => item.id === 'clip-bottom');
  assert.ok(savedTop?.transform?.crop && savedBottom?.transform?.crop, 'both clips receive independent layout crops');
  assert.notEqual(savedTop.transform.y, savedBottom.transform.y, 'top and bottom slots have distinct vertical positions');

  // view_timeline_frames and view_asset_frames must execute offline and produce MCP image content blocks.
  const { executeOfflineFramesTool } = await import('./offline-frames.ts');
  const { toMcpContent } = await import('./mcp-result.ts');
  const { OfflineExternalEditRuntime } = await import('./offline-runtime.ts');
  const framesDoc = projectDoc(1920, 1080);
  framesDoc.assets = [{
    id: 'asset-demo',
    kind: 'video',
    name: 'demo.mp4',
    src: '/media/uploads/demo.mp4',
    durationInFrames: 90,
    width: 1920,
    height: 1080,
  }];
  framesDoc.timelines[0].items = [{
    id: 'clip-demo',
    kind: 'video',
    name: 'demo.mp4',
    track: 'track-v1',
    startFrame: 0,
    durationInFrames: 90,
    src: '/media/uploads/demo.mp4',
  }];
  await setStoredEntry(`project:${projectId}`, framesDoc);
  const framesRuntime = await OfflineExternalEditRuntime.create(projectId, 'http://127.0.0.1:5199', {
    executeTool: (name, args, ctx) => executeOfflineFramesTool(name, args, ctx, {
      renderStills: async ({ frames }) => ({
        frames: frames.map((frame) => ({ frame, base64: `STILL_${frame}` })),
        gridBase64: 'GRID_TIMELINE_JPEG',
        renderedBy: 'remotion',
      }),
      extractAssetFrames: async () => ({
        base64: 'GRID_ASSET_JPEG',
        sampleCount: 2,
        sourceTimesMs: [500, 1500],
        labels: ['0:00.5', '0:01.5'],
        renderedBy: 'ffmpeg',
      }),
    }),
  });
  try {
    const framesBegin = await framesRuntime.execute('begin_edit_session', { approvalMode: 'auto' }) as { editSessionId: string };
    const timelineFrames = await framesRuntime.execute('view_timeline_frames', {
      editSessionId: framesBegin.editSessionId,
      frames: [0, 30],
    });
    const timelineMcpBlocks = toMcpContent(timelineFrames);
    assert.ok(
      timelineMcpBlocks.some((block) => block.type === 'image' && block.data === 'GRID_TIMELINE_JPEG' && block.mimeType === 'image/jpeg'),
      'view_timeline_frames returns MCP image content block offline',
    );
    const assetFrames = await framesRuntime.execute('view_asset_frames', {
      editSessionId: framesBegin.editSessionId,
      assetId: 'asset-demo',
      count: 2,
    });
    const assetMcpBlocks = toMcpContent(assetFrames);
    assert.ok(
      assetMcpBlocks.some((block) => block.type === 'image' && block.data === 'GRID_ASSET_JPEG' && block.mimeType === 'image/jpeg'),
      'view_asset_frames returns MCP image content block offline',
    );
    await framesRuntime.execute('discard_edit_session', { editSessionId: framesBegin.editSessionId });
  } finally {
    await framesRuntime.dispose();
  }

  // Issue #16: lock status in openchatcut_status, active-other-client protection,
  // same-client reconnect takeover, offline list/recover_edit_session, and untarget_project / disconnect cleanup.
  await setStoredEntry(`project:${projectId}`, projectDoc());
  const ownerA1 = await connect('agent-alpha');
  await ownerA1.callTool({ name: 'target_project', arguments: { projectId } });
  const draftId = sessionId(await ownerA1.callTool({
    name: 'begin_edit_session',
    arguments: { approvalMode: 'auto', clientName: 'agent-alpha' },
  }));
  const stagedEdit = await ownerA1.callTool({
    name: 'set_aspect_ratio',
    arguments: { editSessionId: draftId, ratio: '9:16', fit: 'contain' },
  });
  assert.notEqual(stagedEdit.isError, true);

  // openchatcut_status reports active offline lock holder and remaining TTL.
  const lockStatus = await ownerA1.callTool({ name: 'openchatcut_status', arguments: {} });
  const projectLock = resultField(lockStatus, 'projectLock') as Record<string, unknown>;
  assert.equal(projectLock.locked, true);
  assert.equal(projectLock.ownerKind, 'offline');
  assert.equal(typeof projectLock.ownerId, 'string');
  assert.ok(typeof projectLock.remainingLeaseMs === 'number' && projectLock.remainingLeaseMs > 0);
  assert.ok(typeof projectLock.remainingLeaseSeconds === 'number' && projectLock.remainingLeaseSeconds > 0);

  // A different client cannot steal the active offline lock.
  const otherConn = await connectWithTransport('agent-beta');
  const otherClient = otherConn.client;
  const blockedTarget = await otherClient.callTool({ name: 'target_project', arguments: { projectId } });
  assert.equal(blockedTarget.isError, true);
  assert.equal(resultField(blockedTarget, 'outcome'), 'rejected');
  assert.match(String(resultField(blockedTarget, 'message')), /already has an active offline editor/);

  // Same client reconnecting reclaims the idle offline lock and can list + recover the checkpointed draft.
  const ownerA2 = await connect('agent-alpha');
  const reclaimed = await ownerA2.callTool({ name: 'target_project', arguments: { projectId } });
  assert.notEqual(reclaimed.isError, true, JSON.stringify(reclaimed.structuredContent));
  const listed = await ownerA2.callTool({ name: 'list_edit_sessions', arguments: {} });
  assert.notEqual(listed.isError, true);
  const listedSessions = resultField(listed, 'sessions') as Array<Record<string, unknown>>;
  assert.equal(listedSessions.length, 1);
  assert.equal(listedSessions[0].editSessionId, draftId);
  assert.equal(listedSessions[0].ownership, 'orphaned');
  assert.deepEqual(listedSessions[0].recoveryActions, ['resume', 'discard']);

  const recovered = await ownerA2.callTool({
    name: 'recover_edit_session',
    arguments: { editSessionId: draftId, action: 'resume' },
  });
  assert.notEqual(recovered.isError, true, JSON.stringify(recovered.structuredContent));
  assert.equal(resultField(recovered, 'editSessionId'), draftId);
  assert.equal(resultField(recovered, 'resumed'), true);

  // Explicit untarget_project releases the lock immediately so another client can target.
  const untargeted = await ownerA2.callTool({ name: 'untarget_project', arguments: {} });
  assert.notEqual(untargeted.isError, true);
  assert.equal(resultField(untargeted, 'released'), true);
  assert.equal(resultField(untargeted, 'previousProjectId'), projectId);
  const unlockedStatus = await otherClient.callTool({
    name: 'openchatcut_status',
    arguments: { projectId },
  });
  assert.equal((resultField(unlockedStatus, 'projectLock') as Record<string, unknown>).locked, false);

  const otherTarget = await otherClient.callTool({ name: 'target_project', arguments: { projectId } });
  assert.notEqual(otherTarget.isError, true, JSON.stringify(otherTarget.structuredContent));
  const discarded = await otherClient.callTool({
    name: 'recover_edit_session',
    arguments: { editSessionId: draftId, action: 'discard' },
  });
  assert.notEqual(discarded.isError, true);
  assert.equal(resultField(discarded, 'status'), 'cancelled');

  // Terminating the MCP client session (HTTP DELETE) cleanly releases its offline ownership and run leases.
  await otherConn.transport.terminateSession();
  await otherClient.close();
  const afterCloseClient = await connect('agent-gamma');
  const afterCloseTarget = await afterCloseClient.callTool({ name: 'target_project', arguments: { projectId } });
  assert.notEqual(afterCloseTarget.isError, true, JSON.stringify(afterCloseTarget.structuredContent));

  // A large library pages through list_projects instead of failing the result size guard.
  const library = Array.from({ length: 250 }, (_, index) => ({
    id: `library-${index}`, name: `Project ${index}`, updatedAt: 10_000 - index, description: '"长"'.repeat(400),
  }));
  // The store only indexes projects whose document exists, and keeps the one already there.
  for (const { id } of library) await setStoredEntry(`project:${id}`, projectDoc());
  await setStoredEntry('projects', library);
  const expectedIds = [projectId, ...library.map((project) => project.id)];
  const unpaged = await listExternalProjects();
  assert.throws(() => projectMcpReply(unpaged), /too large/, 'the unpaged library trips the size guard');
  type ProjectPage = {
    result: Array<{ id: string; editorUrl: string; description: string }>;
    totalCount: number; truncated: boolean; nextOffset: number | null;
  };
  const listPage = async (args: Record<string, unknown>): Promise<ProjectPage> => {
    const page = await afterCloseClient.callTool({ name: 'list_projects', arguments: args });
    assert.notEqual(page.isError, true, JSON.stringify(page.structuredContent));
    return page.structuredContent as unknown as ProjectPage;
  };
  const seen: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page: ProjectPage = await listPage({ offset });
    assert.equal(page.totalCount, expectedIds.length);
    assert.equal(page.truncated, page.nextOffset !== null);
    assert(page.result.length > 0 && page.result.every((row) => row.editorUrl.endsWith(row.id)));
    seen.push(...page.result.map((row) => row.id));
    offset = page.nextOffset;
  }
  assert.deepEqual(seen, expectedIds, 'paging returns every project once, newest first');
  const limited = await listPage({ limit: 3, offset: 249 });
  assert.deepEqual(limited.result.map((row) => row.id), ['library-248', 'library-249']);
  assert.equal(limited.nextOffset, null);
  assert.equal((await listPage({ limit: 3 })).nextOffset, 3);
} finally {
  await resetMcpSessionsForTest();
  await Promise.all(clients.map(({ client }) => client.close().catch(() => undefined)));
  resetExternalAgentBrokerForTest();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await getStoredEntry('projects');
  // The store and its search index each keep the SQLite fixture files open;
  // Windows cannot remove the directory until both close.
  resetSqliteStoreForTests();
  resetSearchForTests();
  restoreHome();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
}

console.log('offline-mcp.verify: ok');
