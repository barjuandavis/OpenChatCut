// npx tsx src/perf/renderer-profiler.verify.ts
import assert from 'node:assert/strict';
import type { PerfEvent } from '../../shared/perf-profiler';

let clock = 1_000;
performance.now = () => clock;
Date.now = () => 1_700_000_000_000 + clock;

class FakeVideo {
  paused = true;
  readyState = 2;
  networkState = 1;
  currentTime = 1.23456;
}
const videos: FakeVideo[] = [];
const handlers = new Map<string, (event: unknown) => void>();
const listen = (name: string, handler: (event: unknown) => void) => { handlers.set(name, handler); };
const page = {
  visibilityState: 'visible',
  addEventListener: listen,
  querySelectorAll: () => videos,
};
let frame: ((now: number) => void) | null = null;
let tick = () => {};
let intervals = 0;
let reportLongTasks: (list: unknown) => void = () => {};
const posts: Array<{ url: string; init: RequestInit; body: { events: PerfEvent[]; note?: string } }> = [];
let respond: () => Promise<{ ok: boolean }> = async () => ({ ok: true });
const beacons: PerfEvent[][] = [];
let beaconAccepts = true;
let beaconThrows = false;

const stubs = {
  document: page,
  window: { addEventListener: listen },
  HTMLVideoElement: FakeVideo,
  navigator: {
    sendBeacon: (_url: string, body: string) => {
      if (beaconThrows) throw new TypeError('beacon');
      assert.ok(body.length <= 60_000, `a beacon of ${body.length} characters is over the limit`);
      if (beaconAccepts) beacons.push(JSON.parse(body).events);
      return beaconAccepts;
    },
  },
  requestAnimationFrame: (callback: (now: number) => void) => { frame = callback; return 1; },
  cancelAnimationFrame: () => { frame = null; },
  setInterval: (callback: () => void) => { tick = callback; intervals += 1; return 1; },
  fetch: (url: string, init: RequestInit) => {
    posts.push({ url, init, body: JSON.parse(String(init.body)) });
    return respond();
  },
  PerformanceObserver: class {
    static supportedEntryTypes = ['longtask'];
    constructor(callback: (list: unknown) => void) { reportLongTasks = callback; }
    observe() {}
  },
};
for (const [name, value] of Object.entries(stubs)) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

const {
  getLivePerfSnapshot, markRendererLag, recordRendererMilestone, recordRendererProject, startRendererProfiler, startRendererSpan,
  subscribeLivePerfSnapshot,
} = await import('./renderer-profiler');

const settle = () => new Promise((resolve) => { setImmediate(resolve); });
/** Everything queued right now, taken through the page-hide path. */
const drain = (): PerfEvent[] => {
  beacons.length = 0;
  handlers.get('pagehide')!({});
  return beacons.flat();
};
const runFrames = (count: number, stepMs: number) => {
  for (let i = 0; i < count; i += 1) { clock += stepMs; frame?.(clock); }
};
const videoEvent = (type: string, target: unknown) => handlers.get(type)!({ type, target });

// Not started: nothing is kept.
startRendererSpan('test', 'early')(false);
startRendererProfiler();
startRendererProfiler();
assert.equal(intervals, 1, 'starting twice keeps one timer');
assert.deepEqual(drain(), [], 'events before the start are ignored');

// Spans: noise floor, failures, key operations, single end.
startRendererSpan('test', 'fast')();
clock += 9;
const slow = startRendererSpan('test', 'slow', { clipCount: 3 });
clock += 10;
slow(true, { route: 'x' });
slow(false);
startRendererSpan('test', 'failed')(false);
startRendererSpan('project', 'open')();
const spans = drain().filter((event) => event.type === 'span');
assert.deepEqual(spans.map(({ op, ok, durMs }) => [op, ok, durMs]), [['slow', true, 10], ['failed', false, 0], ['open', true, 0]]);
assert.deepEqual(spans[0]!.meta, { clipCount: 3, route: 'x' });
assert.equal(spans[0]!.t, Date.now() - 10, 't is the start of the span');

// Project changes, without repeats.
recordRendererProject(null);
recordRendererProject('p1');
recordRendererProject('p1');
recordRendererProject(null);
assert.deepEqual(drain().map((event) => event.type === 'meta' && [event.event, event.projectId]), [['project', 'p1'], ['project', null]]);

recordRendererMilestone('export_start', { renderId: 'r1' });
assert.deepEqual(drain(), [{ type: 'meta', t: Date.now(), sessionId: '', event: 'milestone', milestone: 'export_start', detail: { renderId: 'r1' } }]);

// Seeks: scrubbing counts from the first pending seek; quick, abandoned and foreign ones are ignored.
const video = new FakeVideo();
videoEvent('seeking', video);
clock += 30;
videoEvent('seeking', video);
clock += 20;
videoEvent('seeked', video);
videoEvent('seeking', video);
clock += 24;
videoEvent('seeked', video);
videoEvent('seeking', video);
videoEvent('emptied', video);
clock += 500;
videoEvent('seeked', video);
videoEvent('waiting', {});
videoEvent('waiting', video);
videoEvent('stalled', video);
const meta = { readyState: 2, networkState: 1, currentTime: 1.235 };
assert.deepEqual(drain().map(({ t: _t, ...event }) => event), [
  { type: 'span', layer: 'renderer', cat: 'video', op: 'seek', durMs: 50, ok: true, meta },
  { type: 'stall', layer: 'renderer', kind: 'video_waiting', meta },
  { type: 'stall', layer: 'renderer', kind: 'video_stalled', meta },
]);

// Long tasks keep their own start time.
reportLongTasks({ getEntries: () => [{ startTime: clock - 80, duration: 70 }] });
const [longTask] = drain();
assert.ok(longTask?.type === 'stall' && longTask.kind === 'longtask' && longTask.durMs === 70);
assert.equal(longTask.t, Date.now() - 80);

// Frames: a burst of jank is one stall, and the live snapshot changes only on the tick.
clock += 70_000;
tick();
drain();
const seen: unknown[] = [];
const unsubscribe = subscribeLivePerfSnapshot((next) => { seen.push(next); });
runFrames(2, 10);
runFrames(3, 200);
runFrames(1, 300);
runFrames(8, 10);
const before = getLivePerfSnapshot();
assert.equal(before.recentStalls, 0, 'stalls older than a minute no longer count');
videos.push(video);
tick();
const janky = drain();
assert.deepEqual(janky.map((event) => event.type === 'stall' && [event.kind, event.durMs]), [['raf_jank', 300], false]);
const sample = janky[1]!;
assert.ok(sample.type === 'sample' && sample.droppedFrames === 50 && sample.activeVideos === 1, 'dropped frames trigger a sample at once');
assert.notEqual(getLivePerfSnapshot(), before);
assert.deepEqual(seen, [getLivePerfSnapshot()]);
assert.equal(getLivePerfSnapshot().recentStalls, 1);
assert.equal(getLivePerfSnapshot().lastStallMs, 300);

// Idle: a sample every 5 s. Playing: every second.
posts.length = 0;
respond = () => Promise.reject(new Error('offline'));
for (let i = 0; i < 5; i += 1) { runFrames(50, 20); tick(); await settle(); }
assert.equal(getLivePerfSnapshot().fps, 50);
assert.equal(drain().filter((event) => event.type === 'sample').length, 1);
video.paused = false;
beacons.length = 0;
for (let i = 0; i < 2; i += 1) { runFrames(50, 20); tick(); await settle(); }
assert.equal(drain().filter((event) => event.type === 'sample').length, 2);
video.paused = true;
unsubscribe();
assert.equal(seen.length, 8, 'one notification per tick, none after unsubscribing');

// Hidden: the frame loop stops, the queue leaves by beacon, and no fake 0 fps is reported.
startRendererSpan('test', 'pending')(false);
page.visibilityState = 'hidden';
beacons.length = 0;
handlers.get('visibilitychange')!({});
assert.equal(frame, null);
assert.equal(beacons.flat().length, 1);
clock += 1_000;
tick();
assert.equal(getLivePerfSnapshot().fps, null);
page.visibilityState = 'visible';
handlers.get('visibilitychange')!({});
assert.ok(frame);
clock += 5;
tick();
assert.equal(getLivePerfSnapshot().fps, null, 'a window that just opened has no rate yet');
await settle();
drain();

// Queue cap, batches, retry while offline, and no retry after a refusal.
for (let i = 0; i < 520; i += 1) startRendererSpan('test', `op${i}`)(false);
beaconAccepts = false;
assert.deepEqual(drain(), [], 'a refused beacon keeps the queue');
beaconAccepts = true;
const flushNow = async () => {
  posts.length = 0;
  for (let i = 0; i < 3; i += 1) { clock += 1; tick(); }
  await settle();
  return posts;
};
await flushNow();
assert.equal(posts.length, 1);
assert.equal(posts[0]!.url, '/api/perf/ingest');
assert.equal(posts[0]!.init.method, 'POST');
assert.equal(posts[0]!.init.keepalive, true);
assert.deepEqual(posts[0]!.init.headers, { 'Content-Type': 'application/json' });
assert.equal(posts[0]!.body.events.length, 200);
const [oldest] = posts[0]!.body.events;
assert.ok(oldest?.type === 'span' && oldest.op === 'op20', 'the oldest events make room');
respond = async () => ({ ok: false });
const retried = (await flushNow())[0]!.body.events[0];
assert.ok(retried?.type === 'span' && Number(retried.op.slice(2)) <= 22, 'an unreachable server keeps the batch');
const rest = drain();
assert.ok(rest.length >= 300 && rest.length <= 302, `a refused batch is gone (${rest.length} left)`);

// A burst of large events leaves in several beacons, complete and in order; a throwing beacon loses nothing.
for (let i = 0; i < 200; i += 1) startRendererSpan('test', `big${i}`, { pad: 'x'.repeat(500) })(false);
beaconThrows = true;
assert.deepEqual(drain(), []);
beaconThrows = false;
assert.deepEqual(drain().map((event) => event.type === 'span' && event.op), Array.from({ length: 200 }, (_, i) => `big${i}`));
assert.ok(beacons.length > 1);

// Marks.
posts.length = 0;
respond = async () => ({ ok: true });
const mark = await markRendererLag('here', { route: 'editor' });
assert.deepEqual(mark, { ok: true, t: Date.now(), note: 'here' });
assert.equal(posts[0]!.url, '/api/perf/mark');
assert.deepEqual(posts[0]!.body, { note: 'here', meta: { route: 'editor', markedAt: mark.t } });
respond = async () => ({ ok: false });
assert.equal((await markRendererLag()).ok, false, 'a disabled profiler refuses the mark');
assert.deepEqual(drain(), []);
respond = () => Promise.reject(new Error('offline'));
assert.equal((await markRendererLag('later')).ok, true);
assert.deepEqual(drain(), [{ type: 'stall', t: Date.now(), layer: 'renderer', kind: 'user_mark', note: 'later' }]);
clock += 1_000;
tick();
assert.equal(getLivePerfSnapshot().markCount, 2);
assert.equal(getLivePerfSnapshot().lastMarkAt, Date.now() - 1_000);

console.log('renderer-profiler.verify: probes, queue, flushing, marks and the live snapshot hold');
