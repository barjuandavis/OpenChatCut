// Runnable check: `npx tsx server/perf-store.verify.ts`.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ViteDevServer } from 'vite';
import type { PerfEvent } from '../shared/perf-profiler.ts';

// The profile directory comes from the runtime profile, resolved when perf-store loads.
const root = mkdtempSync(join(tmpdir(), 'occ-perf-store-'));
process.env.OPENCHATCUT_DATA_DIR = root;
delete process.env.OPENCHATCUT_PROFILER;
delete process.env.OPENCHATCUT_EDITOR_URL;
const store = await import('./perf-store.ts');
const { perfProfilerPlugin } = await import('./plugins/perf-profiler.ts');
const { profileExport, recordQueuedExportFailure } = await import('./plugins/export-perf.ts');
const { planExport } = await import('./plugins/export-plan.ts');
const { acquireExportPermit } = await import('./plugins/export-runtime.ts');
const { startExportJob } = await import('./plugins/export-job-submission.ts');
const { registerExportRoute } = await import('./plugins/export-job-routes.ts');
const { createExportFailure, ExportFailureError } = await import('../src/export/exportFailure.ts');
const { resetSqliteStoreForTests } = await import('./storage/sqlite-store.ts');
const { serverPlugins } = await import('./plugins/index.ts');
const { createMiniConnect } = await import('../desktop/mini-connect.ts');

const lines = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as PerfEvent);
const span = (durMs: number, ok = true) => ({ layer: 'server' as const, cat: 'c', op: 'op', durMs, ok });

try {
  const dir = store.perfProfileDir();
  assert.equal(dir, join(root, 'profiles'));

  // Kill switch, and nothing recorded before a host starts a session.
  for (const value of ['0', 'false', 'OFF']) assert.equal(store.perfProfilerEnabled(value), false);
  for (const value of [undefined, '', '1']) assert.equal(store.perfProfilerEnabled(value), true);
  process.env.OPENCHATCUT_PROFILER = '0';
  assert.equal(store.startPerfRecorder(), null);
  store.recordPerfSpan(span(500));
  assert.equal(store.recordPerfStall({ layer: 'main', kind: 'user_mark' }), null);
  assert.equal(store.ingestPerfEvents([{ type: 'span' }]), 0);
  assert.equal(await store.timePerfSpan({ cat: 'c', op: 'op' }, async () => 7), 7);
  delete process.env.OPENCHATCUT_PROFILER;
  store.recordPerfSpan(span(500));
  const exportPlan = planExport({
    state: { fps: 30, width: 64, height: 36, items: [], tracks: {}, trackOrder: [], selectedId: null }, fps: 60,
  });
  const profile = (waitMs = 0, signal = new AbortController().signal) => ({ waitMs, signal, failureCode: 'export_render_failed' });
  mock.timers.enable({ apis: ['setInterval'] });
  assert.equal(await profileExport(exportPlan, 'r0', profile(), async () => 7), 7, 'an export works without a recorder');
  recordQueuedExportFailure(exportPlan, 'r0', 1, 'export_cancelled');
  assert.equal(existsSync(dir), false, 'a disabled or unstarted profiler never touches the disk');

  // Buffered: in memory first, on disk after the timer.
  const recorder = store.startPerfRecorder({ appVersion: '9.9.9' })!;
  assert.equal(store.startPerfRecorder(), recorder, 'the desktop main process and its server share a session');
  const path = join(dir, `session-${recorder.sessionId}.ndjson`);
  assert.match(path, /session-\d{8}-\d{6}-\d+\.ndjson$/);
  store.recordPerfSpan({ ...span(12.3456), waitMs: 1.26, meta: { apiKey: 'leak', bytes: 1 } });
  assert.equal(existsSync(path), false, 'recording does no synchronous I/O');
  await delay(2_600);
  const written = lines(path);
  assert.deepEqual(written.map((event) => event.type), ['meta', 'span']);
  assert.deepEqual(written[1], { ...written[1], durMs: 12.3, waitMs: 1.3, meta: { bytes: 1 } });
  assert.equal(readFileSync(path, 'utf8').includes('leak'), false);

  // timePerfSpan: fast successes are noise, failures and refined labels are kept.
  await store.timePerfSpan({ cat: 't', op: 'fast' }, async () => {});
  await assert.rejects(store.timePerfSpan({ cat: 't', op: 'fails' }, async () => { throw new Error('x'); }), /x/);
  const refined = { cat: 't', op: 'before', minMs: 0 };
  await store.timePerfSpan(refined, async () => { refined.op = 'after'; });
  const timed = (await store.readPerfSessionEvents(recorder.sessionId)).flatMap((event) => event.type === 'span' && event.cat === 't' ? [[event.op, event.ok]] : []);
  assert.deepEqual(timed, [['fails', false], ['after', true]]);

  // Exports: start, outcome and load; one shared timer that only lives while something is exporting.
  const exportEvents = async (from: number) => (await store.readPerfSessionEvents(recorder.sessionId)).slice(from);
  let seen = (await exportEvents(0)).length;
  mock.timers.tick(60_000);
  assert.equal((await exportEvents(seen)).length, 0, 'nothing is sampled while no export runs');
  await profileExport(exportPlan, 'r1', profile(3), async (meta) => {
    meta.route = 'remotion';
    await assert.rejects(profileExport(exportPlan, 'r2', profile(), async () => {
      mock.timers.tick(5_000);
      throw new Error('C:\\private\\path');
    }), /private/);
    mock.timers.tick(5_000);
    meta.outputBytes = 42;
  });
  mock.timers.tick(60_000);
  const exported = await exportEvents(seen);
  assert.deepEqual(exported.map((event) => event.type === 'meta' ? event.milestone : event.type === 'sample' ? event.activeExports : event.type === 'span' && event.op),
    ['export_start', 'export_start', 2, 'export.job', 2, 1, 'export.job', 1], 'no sample after the last export ended');
  const [failedJob, finishedJob] = exported.flatMap((event) => event.type === 'span' ? [event] : []);
  const planned = { codec: 'h264', encoder: null, frames: 30, fps: 60, mediaSec: 1 };
  assert.deepEqual([failedJob!.ok, failedJob!.meta], [false, { renderId: 'r2', ...planned, failure: 'export_render_failed' }], 'a failure is a code, never a message');
  assert.deepEqual([finishedJob!.ok, finishedJob!.waitMs, finishedJob!.meta], [true, 3, { renderId: 'r1', ...planned, route: 'remotion', outputBytes: 42 }]);
  for (const event of exported) {
    if (event.type !== 'sample') continue;
    assert.ok(event.rssMB! > 0 && event.nodeHeapMB! > 0 && event.hostFreeMemMB! > 0 && event.hostUsedMemMB! > 0);
    assert.ok(event.hostCpuPct === undefined || (event.hostCpuPct >= 0 && event.hostCpuPct <= 100), `host CPU ${event.hostCpuPct}`);
  }
  seen += exported.length;
  await profileExport(exportPlan, 'r3', profile(), async () => { mock.timers.tick(5_000); });
  assert.equal((await exportEvents(seen)).filter((event) => event.type === 'sample').length, 2, 'sampling restarts for the next export');
  assert.equal((await store.getPerfSessionSummary(recorder.sessionId))!.exports.length, 3);
  mock.timers.reset();

  // Failure codes: the error's own, else a cancel, else what the caller says.
  const cancelled = AbortSignal.abort();
  const failures = [
    [new ExportFailureError(createExportFailure({ stage: 'timeout', code: 'export_timeout', retryable: true, cleanupStatus: 'succeeded', targetPath: null, message: 'x' })), undefined],
    [new DOMException('x', 'AbortError'), undefined], [new Error('killed'), cancelled], [new TypeError('x'), undefined],
  ] as const;
  for (const [error, signal] of failures) {
    await assert.rejects(profileExport(exportPlan, 'codes', profile(0, signal), async () => { throw error; }), error);
  }
  const jobsOf = async (id?: string) => (await store.readPerfSessionEvents(recorder.sessionId))
    .flatMap((event) => event.type === 'span' && event.op === 'export.job' && (!id || event.meta?.renderId === id) ? [event] : []);
  assert.deepEqual((await jobsOf('codes')).map((job) => job.meta?.failure), ['export_timeout', 'export_cancelled', 'export_cancelled', 'export_render_failed']);

  // Cancelled while queued behind another export, on both server routes: recorded without a start.
  const release = await acquireExportPermit();
  const queuedFrom = (await store.readPerfSessionEvents(recorder.sessionId)).length;
  const queuedId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const jobAbort = new AbortController();
  const exportBody = { state: exportPlan.state, fps: 60 as const };
  assert.equal(await startExportJob({ ...exportBody, operationId: queuedId }, { controller: jobAbort }), queuedId);
  const exportApp = createMiniConnect((error) => { throw error; });
  registerExportRoute({ middlewares: exportApp, config: { logger: console } } as unknown as ViteDevServer);
  const exportServer = createServer((req, res) => exportApp.handle(req, res)).listen(0, '127.0.0.1');
  await once(exportServer, 'listening');
  const requestAbort = new AbortController();
  const syncExport = fetch(`http://127.0.0.1:${(exportServer.address() as { port: number }).port}/export`, {
    method: 'POST', body: JSON.stringify(exportBody), signal: requestAbort.signal,
  });
  await delay(300);
  jobAbort.abort();
  requestAbort.abort();
  await assert.rejects(syncExport);
  let queuedEvents: PerfEvent[] = [];
  for (let i = 0; i < 50 && queuedEvents.length < 2; i += 1) {
    await delay(50);
    queuedEvents = (await store.readPerfSessionEvents(recorder.sessionId)).slice(queuedFrom);
  }
  release();
  exportServer.closeAllConnections();
  exportServer.close();
  assert.deepEqual(queuedEvents.map((event) => event.type === 'span' && [event.op, event.ok, event.durMs, event.meta?.failure]),
    Array.from({ length: 2 }, () => ['export.job', false, 0, 'export_cancelled']));
  assert.ok(queuedEvents.some((event) => event.type === 'span' && event.meta?.renderId === queuedId));
  for (const event of queuedEvents) assert.ok(event.type === 'span' && event.waitMs! > 100, 'the time spent waiting is kept');

  // Untrusted events: rebuilt from known fields, clamped into the session, bad ones refused.
  const before = (await store.readPerfSessionEvents(recorder.sessionId)).length;
  assert.equal(store.ingestPerfEvents([
    null, 5, [], {}, { type: 'span', t: 1 }, { type: 'stall', t: 1, layer: 'renderer', kind: 'nope' },
    { type: 'span', t: 1, layer: 'evil', cat: 'c', op: 'o', durMs: 1, ok: true },
    { type: 'meta', t: 1, event: 'end' },
    { type: 'span', t: 1, layer: 'renderer', cat: 'fetch', op: '/a?token=s3cr3t', durMs: 5, ok: true, extra: 'x', meta: { token: 's3cr3t' } },
    { type: 'sample', t: 9e15, layer: 'renderer', fps: 30, jsHeapMB: 'x' },
    { type: 'meta', t: Date.now(), event: 'project', projectId: 'p1', sessionId: 'spoofed' },
  ]), 3);
  const [fetched, sample, project] = (await store.readPerfSessionEvents(recorder.sessionId)).slice(before);
  assert.deepEqual(fetched, { type: 'span', t: recorder.startedAt, layer: 'renderer', cat: 'fetch', op: '/a', durMs: 5, ok: true });
  assert.ok(sample?.type === 'sample' && sample.fps === 30 && sample.jsHeapMB === undefined && sample.t <= Date.now());
  assert.ok(project?.type === 'meta' && project.sessionId === recorder.sessionId);

  assert.deepEqual(serverPlugins().slice(0, 2).map((plugin) => plugin.name),
    ['openchatcut-request-shape-gate', 'openchatcut-perf-profiler'], 'behind the global gate, before everything it times');

  // HTTP API through the real middleware chain.
  const app = createMiniConnect((error) => { throw error; });
  const server = createServer((req, res) => app.handle(req, res));
  const configure = perfProfilerPlugin().configureServer as (server: ViteDevServer) => void;
  configure({ middlewares: app, httpServer: server } as unknown as ViteDevServer);
  app.use('/api/slow', async (_req, res) => { await delay(30); res.end('slow'); });
  app.use('/api/fast', (_req, res) => { res.end('fast'); });
  app.use('/api/external-agent', async (_req, res) => { await delay(30); res.end('poll'); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;
  const post = (route: string, body: string, from = origin) => fetch(`${origin}/api/perf/${route}`, {
    method: 'POST', headers: { Origin: from }, body,
  });
  for (const route of ['/api/slow/42?token=abc', '/api/fast', '/api/external-agent/poll?x=1', '/missing']) await (await fetch(origin + route)).text();

  assert.equal((await post('mark', '{}', 'https://evil.example')).status, 403);
  assert.equal((await fetch(`${origin}/api/perf/mark`, { method: 'POST', body: '{}' })).status, 403, 'writes need an Origin');
  const rebound = request({ host: '127.0.0.1', port, path: '/api/perf/sessions', headers: { Host: 'evil.example' } }).end();
  const [reboundResponse] = await once(rebound, 'response');
  reboundResponse.resume();
  assert.equal(reboundResponse.statusCode, 403, 'DNS rebinding is refused');
  assert.equal((await post('ingest', 'not json')).status, 400);
  assert.equal((await post('ingest', '{"events":1}')).status, 400);
  assert.equal((await post('ingest', JSON.stringify({ events: [], pad: 'x'.repeat(600_000) }))).status, 413);
  const ingested = await (await post('ingest', JSON.stringify({ events: [{ type: 'stall', t: Date.now(), layer: 'renderer', kind: 'longtask', durMs: 80 }] }))).json();
  assert.deepEqual(ingested, { ok: true, accepted: 1 });
  const { mark } = await (await post('mark', JSON.stringify({ note: ' laggy ', meta: { frame: 3, token: 'x' } }))).json() as { mark: { t: number } };
  assert.deepEqual(mark, { type: 'stall', t: mark.t, layer: 'renderer', kind: 'user_mark', note: 'laggy', meta: { frame: 3 } });
  assert.equal(lines(path).at(-1)?.type, 'stall', 'a mark is on disk before the response');

  const get = async (route: string) => (await fetch(`${origin}/api/perf/${route}`)).json() as Promise<any>;
  const summary = await get('summary');
  const http = summary.hotspots.filter((spot: { cat: string }) => spot.cat === 'http');
  assert.deepEqual(http.map((spot: { op: string }) => spot.op).sort(), ['GET /api/slow/:id', 'GET /missing'],
    'slow and failed requests only; never long polls or the profiler itself');
  assert.equal(summary.marks.length, 1);
  const listing = await get('sessions');
  assert.equal(listing.currentSessionId, recorder.sessionId);
  assert.equal(listing.enabled, true);
  assert.deepEqual(
    [listing.sessions[0].markCount, listing.sessions[0].stallCount, listing.sessions[0].projectIds], [1, 1, ['p1']]);
  const window = await get('window?markIndex=0&windowSec=2');
  assert.equal(window.centerTs, mark.t);
  assert.ok(window.events.some((event: PerfEvent) => event.type === 'stall' && event.kind === 'user_mark'));
  const arrayMeta = await (await post('mark', JSON.stringify({ meta: ['x', 'y'] }))).json() as { mark: { meta?: unknown } };
  assert.equal(arrayMeta.mark.meta, undefined, 'meta must be a plain object');
  for (const [route, status] of [
    ['window?markIndex=9', 404], ['window?aroundTs=abc', 400], ['summary?sessionId=../../x', 404],
    ['export?format=nope', 400], ['nope', 404],
  ] as const) assert.equal((await fetch(`${origin}/api/perf/${route}`)).status, status, route);
  assert.ok((await get('export?format=perfetto')).traceEvents.length > 0);
  assert.match(await (await fetch(`${origin}/api/perf/export?format=markdown`)).text(), /^# OpenChatCut performance session/);
  const ndjson = await fetch(`${origin}/api/perf/export?format=ndjson`);
  assert.match(ndjson.headers.get('content-disposition') ?? '', /attachment; filename="openchatcut-perf-.*\.ndjson"/);
  assert.equal(JSON.parse((await ndjson.text()).split('\n')[0]!).event, 'start');

  // Closing the host ends the session synchronously; it stays readable afterwards.
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
  assert.equal(store.getPerfRecorder(), null);
  const last = lines(path).at(-1);
  assert.ok(last?.type === 'meta' && last.event === 'end');
  assert.equal((await store.getPerfSessionSummary())?.sessionId, recorder.sessionId, 'defaults to the newest session offline');

  // Soft cap: past it only fast successful spans are dropped.
  const capped = new store.PerfRecorder({ dir: join(root, 'cap'), pid: 1, softCapBytes: 1_000 });
  assert.equal(store.SESSION_SOFT_CAP_BYTES, 20 * 1024 * 1024);
  const at = { type: 'span', t: Date.now(), layer: 'server', cat: 'c' } as const;
  for (let i = 0; i < 200; i += 1) capped.append({ ...at, op: 'noise', durMs: 99, ok: true });
  capped.append({ ...at, op: 'slow', durMs: 100, ok: true });
  capped.append({ ...at, op: 'failed', durMs: 1, ok: false });
  capped.append({ type: 'stall', t: Date.now(), layer: 'renderer', kind: 'user_mark' });
  capped.append({ type: 'meta', t: Date.now(), sessionId: capped.sessionId, event: 'project', projectId: 'p' });
  await capped.flush();
  const kept = await store.readPerfSessionEvents(capped.sessionId, join(root, 'cap'));
  const noise = kept.filter((event) => event.type === 'span' && event.op === 'noise').length;
  assert.ok(noise > 0 && noise < 20, `cap reached after ~1 KB, kept ${noise} noise spans`);
  assert.deepEqual(kept.slice(-4).map((event) => event.type === 'span' ? event.op : event.type), ['slow', 'failed', 'stall', 'meta']);

  // A mark is centred on the moment the user pressed, not on its late arrival at a stalled server.
  const late = '20200102-000000-1';
  const lateMark = (t: number, meta?: object) => JSON.stringify({ type: 'stall', t, layer: 'renderer', kind: 'user_mark', meta });
  await writeFile(join(root, 'cap', `session-${late}.ndjson`), [lateMark(20_000), lateMark(90_000, { markedAt: 60_000 })].join('\n'));
  const centre = async (options: object) => (await store.getPerfSessionWindow({ sessionId: late, ...options }, join(root, 'cap')))?.centerTs;
  assert.deepEqual(
    [await centre({ markIndex: 0 }), await centre({ markIndex: 1 }), await centre({}), await centre({ markIndex: 1, aroundTs: 7 }), await centre({ markIndex: 2 })],
    [20_000, 60_000, 60_000, 7, undefined]);

  // A torn last line (crash mid-write) does not hide the session.
  await writeFile(join(root, 'cap', 'session-20200101-000000-1.ndjson'), `${JSON.stringify({ ...at, op: 'x', durMs: 1, ok: true })}\n{"type":"sp`);
  assert.equal((await store.readPerfSessionEvents('20200101-000000-1', join(root, 'cap'))).length, 1);

  // Retention: newest 20 including the running one, then total size; other files are not ours.
  const old = join(root, 'old');
  await mkdir(old);
  const name = (i: number) => `session-202601${String(i).padStart(2, '0')}-000000-1.ndjson`;
  for (let i = 1; i <= 25; i += 1) await writeFile(join(old, name(i)), 'x'.repeat(100));
  await writeFile(join(old, 'notes.txt'), 'keep');
  await store.prunePerfSessions(old, '20260101-000000-1');
  const names = await readdir(old);
  assert.equal(names.filter((file) => file.endsWith('.ndjson')).length, store.MAX_SESSION_FILES);
  assert.ok(names.includes(name(1)) && names.includes(name(25)) && !names.includes(name(6)) && names.includes(name(7)));
  assert.ok(names.includes('notes.txt'));
  await store.prunePerfSessions(old, undefined, 350);
  assert.deepEqual((await readdir(old)).sort(), ['notes.txt', name(23), name(24), name(25)]);

  console.log('perf-store.verify: kill switch, buffering, ingest, HTTP API, soft cap and retention ok');
} finally {
  store.stopPerfRecorder();
  resetSqliteStoreForTests();
  await rm(root, { recursive: true, force: true });
}
