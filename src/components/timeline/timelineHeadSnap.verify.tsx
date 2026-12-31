// Snapping of the scrubbed playhead and the passive hover guide.
// npx tsx --tsconfig tsconfig.app.json src/components/timeline/timelineHeadSnap.verify.tsx
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock } from 'node:test';
import { act, type PointerEvent as ReactPointerEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { collectTimelineSnapPoints, sortTimelineSnapPoints, STICKY_RELEASE, type SnapHold } from '../../editor/snap';
import type { TimelineState } from '../../editor/types';
import {
  HOVER_CALM_PX_PER_S, HOVER_SETTLE_MS, HOVER_SNAP_PX, snapHoverFrame, snapScrubFrame, trackPointerSpeed, type PointerSpeed,
} from './timelineHeadSnap';
import type { TimelineProps } from './timelineTypes';
import { HEADER_W, SNAP_PX, type EditMode } from './timelineUtil';
import { useTimelineController } from './useTimelineController';

const state = {
  fps: 30, width: 1920, height: 1080, selectedId: null, selectedIds: [], tracks: {}, trackOrder: ['V1'],
  items: [
    { id: 'a', kind: 'video', name: 'a', track: 'V1', startFrame: 0, durationInFrames: 300 },
    { id: 'b', kind: 'video', name: 'b', track: 'V1', startFrame: 300, durationInFrames: 300 },
  ],
  markers: [
    { id: 'm', scope: 'project', fromFrame: 450, durationFrames: 0, color: 'blue', note: '' },
    { id: 'beat', scope: 'item', itemId: 'a', fromFrame: 200, durationFrames: 0, color: 'blue', note: '' },
  ],
} as unknown as TimelineState;
const points = sortTimelineSnapPoints(collectTimelineSnapPoints(state, {}));

/** Speed after moving at a constant px/s, sampled every `step` ms. */
function speedAfter(pxPerSecond: number, ms: number, step: number, from: PointerSpeed | null = null): PointerSpeed {
  let speed = from ?? trackPointerSpeed(null, 0, 0);
  const { x, time } = speed;
  for (let t = step; t <= ms; t += step) speed = trackPointerSpeed(speed, x + pxPerSecond * t / 1000, time + t);
  return speed;
}

// ── smoothed speed ──────────────────────────────────────────────────────────
{
  const first = trackPointerSpeed(null, 10, 0);
  assert.ok(!(first.pxPerSecond < HOVER_CALM_PX_PER_S), 'one sample is not evidence of a calm pointer');
  assert.equal(trackPointerSpeed(first, 50, 0), first, 'a repeated timestamp must not divide by zero');

  for (const step of [1, 8, 16]) {
    const sweep = speedAfter(-1500, 200, step);
    assert.ok(Math.abs(sweep.pxPerSecond - 1500) < 1, `direction does not matter (${step} ms samples)`);
    const slowing = speedAfter(100, 40, step, sweep);
    assert.ok(slowing.pxPerSecond > HOVER_CALM_PX_PER_S, 'one calm moment inside a sweep is smoothed away');
    assert.ok(speedAfter(100, 160, step, sweep).pxPerSecond < HOVER_CALM_PX_PER_S, 'settling takes well under 0.2 s');
  }
}

// ── hover: calm, tight, never sticky ────────────────────────────────────────
{
  assert.ok(HOVER_SNAP_PX < SNAP_PX);
  assert.equal(snapHoverFrame(303, 100, points, 1), 300, 'calm and near: snaps');
  assert.equal(snapHoverFrame(303, HOVER_CALM_PX_PER_S, points, 1), null, 'at the threshold: passes through');
  assert.equal(snapHoverFrame(300 + HOVER_SNAP_PX + 1, 100, points, 1), null, 'one pixel outside: free, no hold');
  assert.equal(snapHoverFrame(302, 100, points, 4), null, 'the radius is in pixels, not frames');
  assert.equal(snapHoverFrame(453, 100, points, 1), 450, 'markers');
  assert.equal(snapHoverFrame(3, 100, points, 1), 0, 'timeline start');
}

// ── scrub: clip-drag radius plus hysteresis ─────────────────────────────────
{
  let hold: SnapHold | null = null;
  const scrub = (frame: number) => {
    const result = snapScrubFrame(frame, points, 1, hold);
    hold = result.hold;
    return result.snapAt;
  };
  const release = SNAP_PX * STICKY_RELEASE;
  assert.equal(scrub(300 + SNAP_PX + 1), null, 'outside the radius');
  assert.equal(scrub(300 + SNAP_PX), 300, 'caught at the radius');
  assert.equal(scrub(300 + SNAP_PX + 1), 300, 'jitter over the boundary stays caught');
  assert.equal(scrub(300 + Math.floor(release)), 300, 'held up to the release radius');
  assert.equal(scrub(300 + Math.ceil(release)), null, 'then let go');
  assert.equal(scrub(300 + SNAP_PX + 1), null, 'and not recaught until inside the radius again');
}

// ── the real controller, mounted with its handlers driven by hand ───────────
const noop = () => undefined;
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop };
const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc, addEventListener: noop, removeEventListener: noop };
const frames = new Map<number, () => void>();
let nextFrame = 0;
const storage = new Map<string, string>();
class FakeElement { closest() { return this; } }
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true, window: globalThis, document: doc,
  addEventListener: noop, removeEventListener: noop, HTMLIFrameElement: class {}, Element: FakeElement,
  requestAnimationFrame: (callback: () => void) => { frames.set(++nextFrame, callback); return nextFrame; },
  cancelAnimationFrame: (handle: number) => { frames.delete(handle); },
});
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  },
});
mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
const flushFrame = () => act(() => { const due = [...frames.values()]; frames.clear(); due.forEach((run) => run()); });
/** Let `ms` pass with no pointer report, then paint. */
const rest = (ms: number) => { act(() => mock.timers.tick(ms)); flushFrame(); };

function mount({ snapping = true, editMode = 'selection' as EditMode } = {}) {
  storage.clear();
  storage.set('cc.editMode', JSON.stringify(editMode));
  const seeks: number[] = [];
  const hovers: (number | null)[] = [];
  let live!: ReturnType<typeof useTimelineController>;
  const player = {
    pause: noop, seekTo: (frame: number) => { seeks.push(frame); }, getCurrentFrame: () => 0, isPlaying: () => false,
    getContainerNode: () => null, addEventListener: noop, removeEventListener: noop,
  };
  const props = {
    state, setSnapping: noop, commands: {}, projectId: 'p', playerRef: { current: player },
    onHoverPreviewFrameChange: (frame: number | null) => { hovers.push(frame); },
  };
  function Probe({ snap }: { snap: boolean }) {
    live = useTimelineController({ ...props, snapping: snap } as unknown as TimelineProps);
    return null;
  }
  const root = createRoot(container as unknown as HTMLElement);
  const render = (snap: boolean) => act(() => root.render(<Probe snap={snap} />));
  render(snapping);
  live.innerRef.current = { getBoundingClientRect: () => ({ left: 0, top: 0 }) } as HTMLDivElement;
  seeks.length = 0;
  const { px } = live;
  const event = (clientX: number, timeStamp: number, over: { buttons?: number; altKey?: boolean } = {}) => ({
    clientX, timeStamp, buttons: 0, altKey: false, clientY: 0, button: 0, pointerId: 1, target: new FakeElement(), ...over,
  }) as unknown as ReactPointerEvent<HTMLDivElement>;
  let now = 0;
  let x = 0;
  const move = (clientX: number, altKey = false) => {
    x = clientX;
    now += 8;
    act(() => { live.updateHoverPreview(event(x, now, { altKey })); mock.timers.tick(8); });
  };
  return {
    seeks, hovers, px, render, move,
    xOf: (frame: number) => HEADER_W + frame * px,
    shown: () => live.hoverPreviewFrame,
    guide: () => live.snapGuideFrame,
    /** Move at a constant speed, one report and one animation frame every 8 ms. */
    glide(fromX: number, toX: number, pxPerSecond: number, altKey = false) {
      const steps = Math.max(1, Math.round(Math.abs(toX - fromX) / pxPerSecond * 1000 / 8));
      for (let i = 0; i <= steps; i += 1) { move(fromX + (toX - fromX) * i / steps, altKey); flushFrame(); }
    },
    press: (altKey = false) => act(() => live.startSeekGesture(event(x, now, { altKey }))),
    twitch: (byPx: number) => act(() => {
      x += byPx;
      live.updateSeekGesture(event(x, now += 4, { buttons: 1 }));
      live.updateHoverPreview(event(x, now, { buttons: 1 }));
    }),
    release: () => act(() => live.finishSeekGesture(event(x, now += 4))),
    leave: () => act(() => live.clearHoverPreview()),
    scrub: (clientX: number, bypass = false) => act(() => live.seekTo(clientX, bypass)),
    endScrub: () => act(() => live.endScrub()),
    unmount: () => act(() => root.unmount()),
  };
}
type Timeline = ReturnType<typeof mount>;
/** Run one scenario on a fresh timeline and always unmount it. */
function on(options: Parameters<typeof mount>[0], scenario: (t: Timeline) => void) {
  const timeline = mount(options);
  try { scenario(timeline); } finally { timeline.unmount(); }
}

const cut = 300;
let rawNear = 0; // the frame three pixels right of the cut
on({}, (t) => { rawNear = Math.round(cut + 3 / t.px); });
assert.notEqual(rawNear, cut, 'the fixture zoom must tell "snapped" from "raw" at three pixels');

on({}, (t) => {
  t.glide(t.xOf(cut) + 30, t.xOf(cut) + 3, 80);
  assert.deepEqual([t.shown(), t.guide()], [cut, cut], 'a slow approach is caught and says so');
  t.press();
  t.twitch(3);
  t.release();
  assert.deepEqual(t.seeks, [cut], 'a mouse-down twitch does not move the click off the shown frame');
});

on({}, (t) => {
  const out = HOVER_SNAP_PX + 1 + t.px;
  t.glide(t.xOf(cut), t.xOf(cut) + out, 60);
  assert.deepEqual([t.shown(), t.guide()], [Math.round(cut + out / t.px), null], 'a slow exit is not trapped');
});

on({}, (t) => {
  t.glide(t.xOf(cut) + 30, t.xOf(cut) + 12, 80);
  t.move(t.xOf(cut) + 11);
  t.press();
  t.release();
  assert.deepEqual(t.seeks, [Math.round(cut + 11 / t.px)], 'a click that beats the animation frame uses the newest position');
  assert.equal(t.shown(), t.seeks[0], 'guide and seek agree');
  assert.equal(frames.size, 0, 'no stale hover frame is left behind');
});

on({}, (t) => {
  t.glide(t.xOf(600) - 30, t.xOf(600) - 2, 80);
  assert.equal(t.shown(), 599, 'the end of the last clip clamps to the last real frame');
});

on({ snapping: false }, (t) => {
  t.glide(t.xOf(cut) + 30, t.xOf(cut) + 3, 80);
  assert.deepEqual([t.shown(), t.guide()], [rawNear, null], 'Snapping off: raw frames');
});

// ── a sweep that stops dead: nothing while moving, caught once at rest ──────
const sweepTo = (t: Timeline) => t.glide(t.xOf(250), t.xOf(cut) + 3, 1500);
on({}, (t) => {
  sweepTo(t);
  assert.deepEqual([t.shown(), t.guide()], [rawNear, null], 'a fast sweep is not caught');
  rest(HOVER_SETTLE_MS - 9);
  assert.equal(t.shown(), rawNear, 'not yet at rest');
  rest(9);
  assert.deepEqual([t.shown(), t.guide()], [cut, cut], 'caught at rest, with no further pointer report');
  t.press();
  t.release();
  assert.deepEqual(t.seeks, [cut]);
});
on({}, (t) => {
  sweepTo(t);
  t.press();
  rest(HOVER_SETTLE_MS * 2);
  assert.equal(t.shown(), rawNear, 'the guide does not move while the button is down');
  t.release();
  assert.deepEqual(t.seeks, [rawNear]);
});
for (const [name, stop] of [
  ['leaving', (t: Timeline) => t.leave()],
  ['a scrub', (t: Timeline) => t.scrub(t.xOf(150))],
  ['unmounting', (t: Timeline) => t.unmount()],
] as const) {
  const t = mount();
  sweepTo(t);
  stop(t);
  const reported = t.hovers.length;
  act(() => mock.timers.tick(HOVER_SETTLE_MS * 2));
  assert.equal(frames.size, 0, `${name} cancels the settle timer`);
  assert.equal(t.hovers.length, reported, `${name}: the hover guide does not come back`);
  t.unmount();
}

// ── modes whose click acts on the raw frame show the raw frame, also at rest ─
for (const editMode of ['blade', 'pen'] as const) {
  on({ editMode }, (t) => {
    t.glide(t.xOf(cut) + 30, t.xOf(cut) + 3, 80);
    rest(HOVER_SETTLE_MS);
    assert.deepEqual([t.shown(), t.guide()], [rawNear, null], `${editMode} mode does not snap the guide`);
  });
}
on({}, (t) => {
  t.glide(t.xOf(cut) + 30, t.xOf(cut) + 3, 80);
  t.render(false);
  assert.deepEqual([t.shown(), t.guide()], [null, null], 'turning Snapping off drops a guide that was locked on');
});

// ── Alt reaches every frame next to an edge ─────────────────────────────────
on({}, (t) => {
  t.glide(t.xOf(cut) + 30, t.xOf(cut) + 3, 80, true);
  rest(HOVER_SETTLE_MS);
  assert.deepEqual([t.shown(), t.guide()], [rawNear, null], 'Alt frees the guide, also at rest');
});
on({}, (t) => {
  t.glide(t.xOf(cut) + 30, t.xOf(cut) + 3, 80);
  t.press(true);
  assert.deepEqual([t.shown(), t.guide()], [rawNear, null], 'Alt pressed at rest takes effect on the click');
  t.release();
  assert.deepEqual(t.seeks, [rawNear]);
});

// ── targets: never the playhead, never a marker the ruler does not draw ─────
on({}, (t) => {
  t.scrub(t.xOf(150));
  t.endScrub();
  const beside = Math.round(150 + 3 / t.px);
  t.glide(t.xOf(150) + 30, t.xOf(150) + 3, 80);
  assert.equal(t.shown(), beside, 'the guide is free beside the playhead');
  t.press();
  t.release();
  assert.deepEqual(t.seeks, [150, beside], 'so a click beside the playhead nudges it');

  const nearBeat = Math.round(200 + 3 / t.px);
  t.glide(t.xOf(200) + 30, t.xOf(200) + 3, 80);
  assert.equal(t.shown(), nearBeat, 'hover ignores item-scoped markers');
  t.scrub(t.xOf(200) + 3);
  assert.equal(t.seeks.at(-1), nearBeat, 'scrub ignores item-scoped markers');
  t.scrub(t.xOf(450) + 3);
  assert.equal(t.seeks.at(-1), 450, 'project markers still catch');
});

// ── ruler: snaps at any speed, Alt bypasses, the guide goes with the scrub ──
on({}, (t) => {
  const at = t.xOf(cut) + 5;
  const raw = Math.round(cut + 5 / t.px);
  t.scrub(at);
  assert.equal(t.guide(), cut);
  t.scrub(at, true);
  assert.equal(t.guide(), null);
  t.scrub(at);
  t.endScrub();
  assert.equal(t.guide(), null, 'the guide clears when the scrub ends');
  t.scrub(t.xOf(150));
  t.scrub(t.xOf(150) + 3);
  assert.deepEqual(t.seeks, [cut, raw, cut, 150, Math.round(150 + 3 / t.px)], 'scrubbing off the playhead is free');
});
on({ snapping: false }, (t) => {
  t.scrub(t.xOf(cut) + 5);
  assert.deepEqual(t.seeks, [Math.round(cut + 5 / t.px)]);
});

const timelineSource = readFileSync(new URL('./Timeline.tsx', import.meta.url), 'utf8');
assert.match(timelineSource, /snapGuideFrame !== null && \(\s*<div className="cc-snap-guide"/, 'one guide serves drag, scrub and hover');
assert.match(timelineSource, /onScrubEnd=\{endScrub\}/, 'the guide clears when the scrub ends');

console.log('timelineHeadSnap.verify: scrub hysteresis, speed-gated hover and click-to-seek passed');
