// Snapping of the scrubbed playhead and the passive hover guide.
// npx tsx --tsconfig tsconfig.app.json src/components/timeline/timelineHeadSnap.verify.tsx
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { collectTimelineSnapPoints, sortTimelineSnapPoints, STICKY_RELEASE, type SnapHold } from '../../editor/snap';
import type { TimelineState } from '../../editor/types';
import {
  HOVER_CALM_PX_PER_S, HOVER_SNAP_PX, snapHoverFrame, snapScrubFrame, trackPointerSpeed, type PointerSpeed,
} from './timelineHeadSnap';
import type { TimelineProps } from './timelineTypes';
import { HEADER_W, SNAP_PX } from './timelineUtil';
import { useTimelineController } from './useTimelineController';

const state = {
  fps: 30, width: 1920, height: 1080, selectedId: null, selectedIds: [], tracks: {}, trackOrder: ['V1'],
  items: [
    { id: 'a', kind: 'video', name: 'a', track: 'V1', startFrame: 0, durationInFrames: 300 },
    { id: 'b', kind: 'video', name: 'b', track: 'V1', startFrame: 300, durationInFrames: 300 },
  ],
  markers: [{ id: 'm', scope: 'project', fromFrame: 450, durationFrames: 0, color: 'blue', note: '' }],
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
  assert.equal(snapHoverFrame(303, 100, points, 1, 0), 300, 'calm and near: snaps');
  assert.equal(snapHoverFrame(303, HOVER_CALM_PX_PER_S, points, 1, 0), null, 'at the threshold: passes through');
  assert.equal(snapHoverFrame(300 + HOVER_SNAP_PX + 1, 100, points, 1, 0), null, 'one pixel outside: free, no hold');
  assert.equal(snapHoverFrame(302, 100, points, 4, 0), null, 'the radius is in pixels, not frames');
  assert.equal(snapHoverFrame(453, 100, points, 1, 0), 450, 'markers');
  assert.equal(snapHoverFrame(3, 100, points, 1, 200), 0, 'timeline start');
  assert.equal(snapHoverFrame(202, 100, points, 1, 200), 200, 'the playhead');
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

// ── the real controller: one server render, then its handlers driven by hand ─
// The server renderer ignores setState after rendering, so everything asserted
// here goes through refs, the player and the hover callback.
const frames = new Map<number, () => void>();
let nextFrame = 0;
class FakeElement { closest() { return this; } }
Object.assign(globalThis, {
  Element: FakeElement,
  requestAnimationFrame: (callback: () => void) => { frames.set(++nextFrame, callback); return nextFrame; },
  cancelAnimationFrame: (handle: number) => { frames.delete(handle); },
});
const flushFrame = () => { const due = [...frames.values()]; frames.clear(); due.forEach((run) => run()); };

function mount(snapping: boolean) {
  const seeks: number[] = [];
  const hovers: (number | null)[] = [];
  let controller!: ReturnType<typeof useTimelineController>;
  function Probe() {
    controller = useTimelineController({
      state, snapping, setSnapping: () => {}, commands: {}, projectId: 'p',
      playerRef: { current: { pause: () => {}, seekTo: (frame: number) => seeks.push(frame) } },
      onHoverPreviewFrameChange: (frame: number | null) => hovers.push(frame),
    } as unknown as TimelineProps);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  controller.innerRef.current = { getBoundingClientRect: () => ({ left: 0, top: 0 }) } as HTMLDivElement;
  const { px } = controller;
  const xOf = (frame: number) => HEADER_W + frame * px;
  const event = (clientX: number, timeStamp: number, buttons = 0) => ({
    clientX, timeStamp, buttons, clientY: 0, button: 0, pointerId: 1, target: new FakeElement(),
  }) as unknown as ReactPointerEvent<HTMLDivElement>;
  let now = 0;
  let x = 0;
  return {
    controller, seeks, hovers, xOf, px,
    /** Glide to a position at a constant speed, one report and one animation frame every 8 ms. */
    glide(fromX: number, toX: number, pxPerSecond: number) {
      const steps = Math.max(1, Math.round(Math.abs(toX - fromX) / pxPerSecond * 1000 / 8));
      for (let i = 0; i <= steps; i += 1) {
        x = fromX + (toX - fromX) * i / steps;
        now += 8;
        controller.updateHoverPreview(event(x, now));
        flushFrame();
      }
    },
    queueMove(clientX: number) { x = clientX; now += 8; controller.updateHoverPreview(event(x, now)); },
    click(twitchPx = 0) {
      controller.startSeekGesture(event(x, now));
      const shown = hovers.at(-1);
      if (twitchPx) {
        const moved = event(x + twitchPx, now + 4, 1);
        controller.updateSeekGesture(moved);
        controller.updateHoverPreview(moved);
      }
      controller.finishSeekGesture(event(x + twitchPx, now + 8));
      return shown;
    },
  };
}

{
  const { px } = mount(true);
  assert.ok(px > 0);
  const cut = 300;
  const near = 3 / px; // three pixels, in frames
  const rawNear = Math.round(cut + near);
  assert.notEqual(rawNear, cut, 'the fixture zoom must tell "snapped" from "raw" at three pixels');

  // fast sweep across everything: the guide only ever shows raw frames
  const sweep = mount(true);
  sweep.glide(sweep.xOf(250), sweep.xOf(cut + near), 1500);
  assert.equal(sweep.hovers.at(-1), rawNear, 'a fast sweep is not caught');

  // slow approach: caught; click with a twitch seeks to the frame on screen
  const slow = mount(true);
  slow.glide(slow.xOf(cut) + 30, slow.xOf(cut) + 3, 80);
  assert.equal(slow.hovers.at(-1), cut, 'a slow approach is caught');
  assert.equal(slow.click(3), cut);
  assert.deepEqual(slow.seeks, [cut], 'a mouse-down twitch does not move the click off the shown frame');

  // slow exit: free as soon as it leaves the radius
  const exit = mount(true);
  exit.glide(exit.xOf(cut), exit.xOf(cut) + HOVER_SNAP_PX + 1 + px, 60);
  assert.equal(exit.hovers.at(-1), Math.round(cut + (HOVER_SNAP_PX + 1 + px) / px), 'a slow exit is not trapped');

  // a click that beats the animation frame settles the pending move first
  const pending = mount(true);
  pending.glide(pending.xOf(cut) + 30, pending.xOf(cut) + 12, 80);
  pending.queueMove(pending.xOf(cut) + 11);
  assert.equal(pending.click(), Math.round(cut + 11 / px));
  assert.equal(pending.seeks[0], pending.hovers.at(-1), 'guide and seek agree');
  assert.equal(frames.size, 0, 'no stale hover frame is left behind');

  // the end edge of the last clip is one past the last real frame
  const end = mount(true);
  end.glide(end.xOf(600) - 30, end.xOf(600) - 2, 80);
  assert.equal(end.hovers.at(-1), 599);

  const off = mount(false);
  off.glide(off.xOf(cut) + 30, off.xOf(cut) + 3, 80);
  assert.equal(off.hovers.at(-1), rawNear, 'Snapping off: raw frames');

  // ruler: snaps at any speed, Alt bypasses, the playhead is never its own target
  const ruler = mount(true);
  const at = ruler.xOf(cut) + 5;
  const raw = Math.round(cut + 5 / px);
  ruler.controller.seekTo(at, false);
  ruler.controller.seekTo(at, true);
  ruler.controller.seekTo(at, false);
  assert.deepEqual(ruler.seeks, [cut, raw, cut]);
  const open = 150;
  ruler.controller.seekTo(ruler.xOf(open), false);
  ruler.controller.seekTo(ruler.xOf(open) + 3, false);
  assert.equal(ruler.seeks.at(-1), Math.round(open + near), 'scrubbing away from the playhead is free');
  const rulerOff = mount(false);
  rulerOff.controller.seekTo(at, false);
  assert.deepEqual(rulerOff.seeks, [raw]);
}

const timelineSource = readFileSync(new URL('./Timeline.tsx', import.meta.url), 'utf8');
assert.match(timelineSource, /snapGuideFrame !== null && \(\s*<div className="cc-snap-guide"/, 'one guide serves drag, scrub and hover');
assert.match(timelineSource, /onScrubEnd=\{endScrub\}/, 'the guide clears when the scrub ends');

console.log('timelineHeadSnap.verify: scrub hysteresis, speed-gated hover and click-to-seek passed');
