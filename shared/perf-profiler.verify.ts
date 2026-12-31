// Runnable check: `npx tsx shared/perf-profiler.verify.ts`.
import assert from 'node:assert/strict';
import {
  extractPerfWindow,
  formatPerfSummaryMarkdown,
  markMoment,
  normalizePerfRoute,
  sanitizePerfMeta,
  summarizePerfEvents,
  toChromeTraceEvents,
  type PerfEvent,
  type PerfSpanEvent,
} from './perf-profiler.ts';

const T0 = 1_800_000_000_000;
const span = (t: number, durMs: number, extra: Partial<PerfSpanEvent> = {}): PerfSpanEvent => ({
  type: 'span', t: T0 + t, layer: 'server', cat: 'http', op: 'GET /api/x', durMs, ok: true, ...extra,
});

// Routes: bounded cardinality, no query, no user file names.
const uuid = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
assert.equal(normalizePerfRoute('/api/preview-proxy?src=%2Fmedia%2Fsecret.mp4&token=abc'), '/api/preview-proxy');
assert.equal(normalizePerfRoute(`http://127.0.0.1:5199/api/agent-runs/${uuid}/events#x`), '/api/agent-runs/:id/events');
assert.equal(normalizePerfRoute('/a/42/b/0123456789abcdef0123'), '/a/:id/b/:id');
assert.equal(normalizePerfRoute('/api/p/V1StGXR8_Z5jdHi6B-myT'), '/api/p/:id');
assert.equal(normalizePerfRoute('/media/uploads/My%20holiday.mp4?v=2'), '/media/uploads/:id.mp4');
assert.equal(normalizePerfRoute('/api/extract-audio'), '/api/extract-audio');
assert.equal(normalizePerfRoute(''), '/');

// Meta: secrets dropped, primitives only, long text cut.
assert.deepEqual(sanitizePerfMeta({
  apiKey: 'x', Authorization: 'x', sessionToken: 'x', COOKIE: 'x', db_password: 'x', clientSecret: 'x',
  bytes: 12, hit: false, none: null, bad: Number.NaN, nested: { a: 1 }, list: [1], skip: undefined,
}), { bytes: 12, hit: false, none: null });
assert.equal(String(sanitizePerfMeta({ note: 'a'.repeat(500) })?.note).length, 160);
assert.equal(sanitizePerfMeta({ token: 'x' }), undefined);
assert.equal(sanitizePerfMeta(), undefined);
const wide = sanitizePerfMeta({ token: 'x', list: [], ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i])) });
assert.deepEqual(Object.keys(wide!), Array.from({ length: 32 }, (_, i) => `k${i}`), 'at most 32 keys, dropped ones not counted');

assert.equal(markMoment({ t: 9_000, meta: { markedAt: 5_000 } }), 5_000);
assert.equal(markMoment({ t: 9_000, meta: { markedAt: 'soon' } }), 9_000);
assert.equal(markMoment({ t: 9_000 }), 9_000);

// Aggregation over 1..100 ms, plus a slower operation that must rank first.
const events: PerfEvent[] = [
  { type: 'meta', t: T0, sessionId: 's', event: 'start', appVersion: '1.2.3', platform: 'win32' },
  { type: 'meta', t: T0 + 5, sessionId: 's', event: 'milestone', milestone: 'app_ready', durMs: 900_000 },
  { type: 'meta', t: T0 + 6, sessionId: 's', event: 'project', projectId: 'p1' },
  { type: 'meta', t: T0 + 7, sessionId: 's', event: 'project', projectId: 'p1' },
  ...Array.from({ length: 100 }, (_, i) => span(1000 + i, 100 - i, { ok: i !== 0, ...(i < 2 ? { waitMs: 10 + i * 20 } : {}) })),
  span(2000, 60_000, { cat: 'proxy', op: 'proxy.build' }),
  ...[0, 1000, 2000, 30_000].map((t): PerfEvent => ({ type: 'stall', t: T0 + 3000 + t, layer: 'renderer', kind: 'video_waiting' })),
  { type: 'stall', t: T0 + 4000, layer: 'main', kind: 'event_loop', durMs: 700 },
  { type: 'stall', t: T0 + 50_000, layer: 'renderer', kind: 'user_mark', note: 'laggy | here' },
  { type: 'sample', t: T0 + 100, layer: 'renderer', fps: 60, jsHeapMB: 100 },
  { type: 'sample', t: T0 + 200, layer: 'renderer', fps: 10, jsHeapMB: 300 },
  { type: 'sample', t: T0 + 300, layer: 'main', rssMB: 512 },
];
const summary = summarizePerfEvents('s', events);
assert.deepEqual(summary.hotspots.map((spot) => spot.op), ['proxy.build', 'GET /api/x']);
const { totalMs, p50Ms, p95Ms, maxMs, count, errorCount, avgWaitMs } = summary.hotspots[1]!;
assert.deepEqual(
  { totalMs, p50Ms, p95Ms, maxMs, count, errorCount, avgWaitMs },
  { totalMs: 5050, p50Ms: 50, p95Ms: 95, maxMs: 100, count: 100, errorCount: 1, avgWaitMs: 20 },
);
assert.equal(summary.appVersion, '1.2.3');
assert.deepEqual(summary.projectIds, ['p1']);
assert.equal(summary.durationMs, 62_000, 'the session ends with its last operation; a milestone duration is not one');
assert.deepEqual(summary.stalls.byKind, { video_waiting: 4, event_loop: 1 }, 'a user mark is not a stall');
assert.equal(summary.stalls.worst[0]?.kind, 'event_loop');
assert.deepEqual(summary.marks.map(({ index, t }) => [index, t]), [[0, T0 + 50_000]]);
assert.deepEqual(summary.resources.fps, { avg: 35, min: 10, peak: 60 });
assert.equal(summary.resources.rssMB?.peak, 512);
assert.equal(summary.resources.queueDepth, undefined);
assert.match(summary.highlights.join('\n'), /proxy\.build[\s\S]*event_loop for 700 ms[\s\S]*4 time\(s\), including 1 burst[\s\S]*512 MB/);
const empty = summarizePerfEvents('empty', []);
assert.deepEqual([empty.durationMs, empty.hotspots, empty.highlights], [0, [], []]);

// Exports: listed one by one with their details, next to the machine load sampled while they ran.
const exportSpan = (t: number, extra: Partial<PerfSpanEvent> = {}) => span(t, 4_000, { cat: 'export', op: 'export.job', ...extra });
const exporting = summarizePerfEvents('s', [
  ...['r1', 'r2'].map((renderId): PerfEvent => ({ type: 'meta', t: T0, sessionId: 's', event: 'milestone', milestone: 'export_start', detail: { renderId } })),
  exportSpan(0, { waitMs: 7, meta: { renderId: 'r1', route: 'ffmpeg-fastpath', codec: 'h264', encoder: 'h264_nvenc', frames: 90, fps: 30, outputBytes: 1234 } }),
  exportSpan(5_000, { ok: false, meta: { renderId: 'r2', route: 'remotion', failure: 'export_cancelled' } }),
  span(0, 100, { cat: 'export', op: 'export.render', ok: false, meta: { renderId: 'r1' } }),
  span(200, 3_800, { cat: 'export', op: 'export.render', meta: { renderId: 'r1' } }),
  span(5_000, 3_900, { cat: 'export', op: 'export.render', ok: false, meta: { renderId: 'r2' } }),
  { type: 'sample', t: T0 + 100, layer: 'server', activeExports: 1, hostCpuPct: 40, hostFreeMemMB: 9_000, hostUsedMemMB: 7_000, nodeHeapMB: 80 },
  { type: 'sample', t: T0 + 200, layer: 'server', activeExports: 2, hostCpuPct: 90, hostFreeMemMB: 5_000, hostUsedMemMB: 11_000, nodeHeapMB: 120 },
]);
assert.deepEqual(exporting.exports.map(({ ok, durMs, waitMs, meta }) => [ok, durMs, waitMs, meta?.renderId]), [[true, 4_000, 7, 'r1'], [false, 4_000, undefined, 'r2']]);
assert.deepEqual(exporting.resources.hostCpuPct, { avg: 65, min: 40, peak: 90 });
assert.deepEqual([exporting.resources.activeExports?.peak, exporting.resources.hostFreeMemMB?.min, exporting.resources.nodeHeapMB?.peak], [2, 5_000, 120]);
assert.match(exporting.highlights.join('\n'), /Load during server exports: host CPU 65% on average, 90% at its peak; at least 5000 MB of RAM free/);
assert.match(formatPerfSummaryMarkdown(exporting), /## Exports[\s\S]*\| ok \| 4000 \| 7 \| ffmpeg-fastpath \| h264 \| h264_nvenc \| 90 \| 30 \| 1234 \| r1 \|[\s\S]*\| export_cancelled \|/);
assert.equal(exporting.errorCount, 2, 'a recovered stage counts, the stage of a failed export only once with it');
assert.match(formatPerfSummaryMarkdown(exporting), /only during server exports, not browser exports/);
assert.deepEqual(exporting.milestones, [], 'export starts are listed as exports');

// A start whose end is missing: interrupted once the session has ended, undecided before.
const cutOff: PerfEvent[] = [
  { type: 'meta', t: T0, sessionId: 's', event: 'milestone', milestone: 'export_start', detail: { renderId: 'r1', route: 'browser' } },
  exportSpan(1_000, { meta: { renderId: 'r2' } }),
];
const cutOffExport = { t: T0, layer: 'renderer', ok: false, meta: { renderId: 'r1', route: 'browser', failure: 'interrupted_or_running' } };
const open = summarizePerfEvents('s', cutOff);
assert.deepEqual([open.exports.length, open.exports[0], open.errorCount], [2, cutOffExport, 0]);
const ended = summarizePerfEvents('s', [...cutOff, { type: 'meta', t: T0 + 9_000, sessionId: 's', event: 'end' }]);
assert.equal(ended.exports[0]?.meta?.failure, 'interrupted');
assert.match(formatPerfSummaryMarkdown(ended), /\| interrupted \| – \|/);
assert.equal(summarizePerfEvents('s', Array.from({ length: 25 }, (_, i) => exportSpan(i))).exports.length, 20);
assert.deepEqual([summary.exports, summary.resources.hostCpuPct], [[], undefined]);

const many = Array.from({ length: 50 }, (_, i) => span(i, i + 1, { op: `op${i}` }));
assert.equal(summarizePerfEvents('s', many).hotspots.length, 30);

const markdown = formatPerfSummaryMarkdown(summary);
assert.match(markdown, /## Hotspots[\s\S]*server\/proxy proxy\.build/);
assert.match(markdown, /#0 .*laggy \\\| here/, 'user text cannot break a table');
assert.doesNotThrow(() => formatPerfSummaryMarkdown(empty));

// Window: chronological, includes an operation already running, capped by importance.
const near = extractPerfWindow(events, T0 + 50_000, 5);
assert.deepEqual(near.map((event) => event.type === 'span' ? event.op : event.type), ['proxy.build', 'stall']);
const crowded = extractPerfWindow([
  ...Array.from({ length: 1000 }, (_, i) => span(i, i === 7 ? 500 : 1)),
  { type: 'stall', t: T0 + 999, layer: 'renderer', kind: 'user_mark' },
  span(998, 1, { ok: false, op: 'failed' }),
], T0 + 500);
assert.equal(crowded.length, 400);
assert.ok(crowded.some((event) => event.type === 'stall'));
assert.ok(crowded.some((event) => event.type === 'span' && event.durMs === 500));
assert.ok(crowded.some((event) => event.type === 'span' && event.op === 'failed'));
assert.ok(crowded.every((event, i) => i === 0 || crowded[i - 1]!.t <= event.t));

// Trace: microseconds, concurrent spans on separate lanes, sequential ones share a lane.
const { traceEvents } = toChromeTraceEvents([
  { type: 'meta', t: T0, sessionId: 's', event: 'milestone', milestone: 'app_ready', durMs: 40 },
  span(10, 100, { op: 'a' }), span(20, 50, { op: 'b' }), span(110, 5, { op: 'c' }),
  { type: 'stall', t: T0 + 30, layer: 'renderer', kind: 'user_mark', note: 'n' },
  { type: 'sample', t: T0 + 40, layer: 'main', rssMB: 1 },
]);
assert.deepEqual(
  traceEvents.map(({ name, ph, ts, dur, pid, tid }) => ({ name, ph, ts, dur, pid, tid })),
  [
    { name: 'app_ready', ph: 'i', ts: 0, dur: undefined, pid: 2, tid: 0 },
    { name: 'a', ph: 'X', ts: 10_000, dur: 100_000, pid: 3, tid: 1 },
    { name: 'b', ph: 'X', ts: 20_000, dur: 50_000, pid: 3, tid: 2 },
    { name: 'user_mark', ph: 'i', ts: 30_000, dur: undefined, pid: 1, tid: 0 },
    { name: 'c', ph: 'X', ts: 110_000, dur: 5_000, pid: 3, tid: 1 },
  ],
);

console.log('perf-profiler.verify: redaction, aggregation, window, trace and markdown ok');
