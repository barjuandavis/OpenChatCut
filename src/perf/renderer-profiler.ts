// Renderer probes for the session performance profiler (server/perf-store.ts keeps the
// session). Everything periodic hangs off one 1 Hz tick; the frame callback only touches
// numbers. Until startRendererProfiler() runs, every record* call is a no-op.
import { roundMs, type PerfEvent, type PerfMetaRecord, type PerfStallKind } from '../../shared/perf-profiler';

const INGEST_URL = '/api/perf/ingest';
const TICK_MS = 1_000;
const SAMPLE_TICKS = 5;
const FLUSH_TICKS = 3;
const MAX_QUEUE = 500;
/** Keeps a request below the 64 KB that browsers allow for beacons and keepalive bodies. */
const MAX_BATCH = 200;
const MAX_KEEPALIVE_CHARS = 60_000;
const FRAME_MS = 1000 / 60;
const DROPPED_FRAME_MS = 34;
const JANK_FRAME_MS = 100;
/** ponytail: a longer gap is taken for system sleep, as in desktop/perf-main.ts. */
const SLEEP_GAP_MS = 60_000;
const MIN_SPAN_MS = 10;
const MIN_SEEK_MS = 25;
const RECENT_STALL_MS = 60_000;
/** Recorded however fast they were: their count matters as much as their duration. */
const KEY_OPS: ReadonlySet<string> = new Set(['project.open', 'export.export.job']);
const VIDEO_EVENTS = ['waiting', 'stalled', 'seeking', 'seeked', 'emptied'] as const;

export interface LivePerfSnapshot {
  /** Null while the page is hidden and before the first full second. */
  fps: number | null;
  /** Stalls during the last minute, user marks excluded. */
  recentStalls: number;
  /** Duration of the latest stall that has one (video waits do not). */
  lastStallMs: number | null;
  /** Null where the browser does not expose heap numbers. */
  jsHeapMB: number | null;
  activeVideos: number;
  markCount: number;
  lastMarkAt: number | null;
}

export type EndRendererSpan = (ok?: boolean, extraMeta?: PerfMetaRecord) => void;

let started = false;
let queue: PerfEvent[] = [];
let sending = false;
let projectId: string | null = null;

let frameHandle = 0;
let lastFrameAt = 0;
let windowStartedAt = 0;
let frames = 0;
let droppedFrames = 0;
let worstFrameMs = 0;
let worstFrameAt = 0;

let ticks = 0;
let lastSampleTick = 0;
let stallTimes: number[] = [];
let lastStallMs: number | null = null;
let markCount = 0;
let lastMarkAt: number | null = null;
let snapshot: LivePerfSnapshot = {
  fps: null, recentStalls: 0, lastStallMs: null, jsHeapMB: null, activeVideos: 0, markCount: 0, lastMarkAt: null,
};
const listeners = new Set<(snapshot: LivePerfSnapshot) => void>();
const seekStarts = new WeakMap<HTMLVideoElement, number>();

/** performance.now() time as epoch ms; timeOrigin would drift after sleep or a clock change. */
const toEpoch = (at: number): number => Math.round(Date.now() - (performance.now() - at));

function record(event: PerfEvent): void {
  if (!started) return;
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push(event);
}

function recordStall(kind: PerfStallKind, at: number, durMs?: number, meta?: PerfMetaRecord): void {
  stallTimes.push(performance.now());
  if (durMs !== undefined) lastStallMs = Math.round(durMs);
  record({ type: 'stall', t: toEpoch(at), layer: 'renderer', kind, durMs: durMs && roundMs(durMs), meta });
}

async function flush(): Promise<void> {
  if (sending || !queue.length) return;
  sending = true;
  const batch = queue.splice(0, MAX_BATCH);
  try {
    const body = JSON.stringify({ events: batch });
    // An HTTP refusal would repeat on retry, so only an unreachable server keeps the batch.
    await fetch(INGEST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: body.length <= MAX_KEEPALIVE_CHARS,
    });
  } catch {
    queue = [...batch, ...queue].slice(-MAX_QUEUE);
  } finally {
    sending = false;
  }
}

function flushBeforeHide(): void {
  let size = MAX_BATCH;
  while (queue.length) {
    const batch = queue.slice(0, size);
    const body = JSON.stringify({ events: batch });
    if (body.length > MAX_KEEPALIVE_CHARS && batch.length > 1) {
      size = Math.ceil(batch.length / 2);
      continue;
    }
    // Refused either way: what is left stays queued for the next flush.
    try {
      if (!navigator.sendBeacon(INGEST_URL, body)) return;
    } catch {
      return;
    }
    queue.splice(0, batch.length);
  }
}

function onFrame(now: number): void {
  const frameMs = now - lastFrameAt;
  if (lastFrameAt && frameMs < SLEEP_GAP_MS) {
    frames += 1;
    // ponytail: counted against 60 Hz, whatever the display runs at.
    if (frameMs > DROPPED_FRAME_MS) droppedFrames += Math.round(frameMs / FRAME_MS) - 1;
    if (frameMs > worstFrameMs) {
      worstFrameMs = frameMs;
      worstFrameAt = lastFrameAt;
    }
  }
  lastFrameAt = now;
  frameHandle = requestAnimationFrame(onFrame);
}

function onVisibilityChange(): void {
  cancelAnimationFrame(frameHandle);
  frameHandle = 0;
  if (document.visibilityState !== 'visible') {
    flushBeforeHide();
    return;
  }
  lastFrameAt = 0;
  frames = 0;
  windowStartedAt = performance.now();
  frameHandle = requestAnimationFrame(onFrame);
}

/** Close the current frame window; null when there is no meaningful rate to report. */
function takeFps(now: number): number | null {
  if (!frameHandle) return null;
  const elapsed = now - windowStartedAt;
  // The page became visible just now: let the window grow until the next tick.
  if (elapsed < TICK_MS / 2) return null;
  const fps = elapsed < SLEEP_GAP_MS ? Math.round((frames * 1000) / elapsed) : null;
  // One report per window, for its worst frame, so a burst of jank stays one event a second.
  if (worstFrameMs > JANK_FRAME_MS) recordStall('raf_jank', worstFrameAt, worstFrameMs);
  windowStartedAt = now;
  frames = 0;
  worstFrameMs = 0;
  return fps;
}

function tick(): void {
  const now = performance.now();
  ticks += 1;
  const fps = takeFps(now);
  const heapBytes = (performance as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
  const jsHeapMB = heapBytes === undefined ? null : Math.round(heapBytes / 1024 / 1024);
  const videos = document.querySelectorAll('video');
  let active = droppedFrames > 0;
  videos.forEach((video) => { active ||= !video.paused; });

  if (active || ticks - lastSampleTick >= SAMPLE_TICKS) {
    record({
      type: 'sample', t: Date.now(), layer: 'renderer',
      fps: fps ?? undefined, droppedFrames, jsHeapMB: jsHeapMB ?? undefined, activeVideos: videos.length,
    });
    lastSampleTick = ticks;
    droppedFrames = 0;
  }
  if (ticks % FLUSH_TICKS === 0) void flush();

  stallTimes = stallTimes.filter((at) => now - at < RECENT_STALL_MS);
  snapshot = {
    fps, recentStalls: stallTimes.length, lastStallMs, jsHeapMB, activeVideos: videos.length, markCount, lastMarkAt,
  };
  for (const listener of listeners) listener(snapshot);
}

function onVideoEvent(event: Event): void {
  const video = event.target;
  if (!(video instanceof HTMLVideoElement)) return;
  const now = performance.now();
  const meta = () => ({
    readyState: video.readyState,
    networkState: video.networkState,
    currentTime: Math.round(video.currentTime * 1000) / 1000,
  });
  if (event.type === 'seeking') {
    // Scrubbing replaces a pending seek; the user has been waiting since the first one.
    if (!seekStarts.has(video)) seekStarts.set(video, now);
  } else if (event.type === 'waiting' || event.type === 'stalled') {
    recordStall(`video_${event.type}`, now, undefined, meta());
  } else {
    // `emptied`: the source was replaced, so a pending seek will never finish.
    const startedAt = seekStarts.get(video);
    seekStarts.delete(video);
    if (event.type !== 'seeked' || startedAt === undefined || now - startedAt < MIN_SEEK_MS) return;
    record({
      type: 'span', t: toEpoch(startedAt), layer: 'renderer', cat: 'video', op: 'seek',
      durMs: roundMs(now - startedAt), ok: true, meta: meta(),
    });
  }
}

/** Idempotent; call once at app startup. */
export function startRendererProfiler(): void {
  if (started) return;
  started = true;
  if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) recordStall('longtask', entry.startTime, entry.duration);
    }).observe({ type: 'longtask', buffered: true });
  }
  for (const name of VIDEO_EVENTS) document.addEventListener(name, onVideoEvent, true);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', flushBeforeHide);
  onVisibilityChange();
  setInterval(tick, TICK_MS);
}

/** The project now open in the editor, or null when it closes. */
export function recordRendererProject(id: string | null): void {
  if (id === projectId) return;
  projectId = id;
  // The server fills in the session id.
  record({ type: 'meta', t: Date.now(), sessionId: '', event: 'project', projectId: id });
}

export function recordRendererMilestone(milestone: string, detail?: PerfMetaRecord): void {
  record({ type: 'meta', t: Date.now(), sessionId: '', event: 'milestone', milestone, detail });
}

/** Times an operation until the returned function is called; later calls do nothing. */
export function startRendererSpan(cat: string, op: string, meta?: PerfMetaRecord): EndRendererSpan {
  const startedAt = performance.now();
  let ended = false;
  return (ok = true, extraMeta) => {
    if (ended) return;
    ended = true;
    const durMs = performance.now() - startedAt;
    if (ok && durMs < MIN_SPAN_MS && !KEY_OPS.has(`${cat}.${op}`)) return;
    record({
      type: 'span', t: toEpoch(startedAt), layer: 'renderer', cat, op,
      durMs: roundMs(durMs), ok, meta: { ...meta, ...extraMeta },
    });
  };
}

export interface RendererLagMark { ok: boolean; t: number; note?: string }

/** "It lagged just now." `ok` is false only when the mark is lost: the server refused it
 *  (profiler disabled). With the server unreachable it is queued like any other event. */
export async function markRendererLag(note?: string, meta?: PerfMetaRecord): Promise<RendererLagMark> {
  const t = Date.now();
  // What led up to the mark should be on disk along with it.
  void flush();
  let ok: boolean;
  try {
    ({ ok } = await fetch('/api/perf/mark', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The server stamps the mark on arrival, which is late by seconds when it is the busy part.
      body: JSON.stringify({ note, meta: { ...meta, markedAt: t } }),
    }));
  } catch {
    ok = started;
    record({ type: 'stall', t, layer: 'renderer', kind: 'user_mark', note, meta });
  }
  if (ok) {
    markCount += 1;
    lastMarkAt = t;
  }
  return { ok, t, note };
}

/** The same object until the next tick, so it can back useSyncExternalStore. */
export function getLivePerfSnapshot(): LivePerfSnapshot {
  return snapshot;
}

/** Called once a second; returns the unsubscribe function. */
export function subscribeLivePerfSnapshot(listener: (snapshot: LivePerfSnapshot) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
