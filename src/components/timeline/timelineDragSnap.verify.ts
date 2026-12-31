// Drives the real pointer gesture of the timeline: what a drag previews is what it commits,
// it never snaps to its own old place, and a click does not move anything.
// Also covers where a marquee may start and that it stays inside the timeline viewport.
// npx tsx src/components/timeline/timelineDragSnap.verify.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { EditorCommands } from '../../editor/store';
import type { TimelineItem, TimelineState } from '../../editor/types';
import { HEADER_W, RULER_H } from './timelineUtil';
import { canStartMarquee, useTimelinePointer } from './useTimelinePointer';

type Pointer = ReturnType<typeof useTimelinePointer>;
// Frames are queued, then flushed by the pointer-up; one pixel is one frame.
Object.assign(globalThis, { requestAnimationFrame: () => 1, cancelAnimationFrame: () => undefined });

const item = (id: string, track: string, startFrame: number, durationInFrames: number, kind: 'audio' | 'video' = 'audio') =>
  ({ id, track, startFrame, durationInFrames, kind, name: id }) as TimelineItem;
const stateOf = (items: TimelineItem[], over: Partial<TimelineState> = {}): TimelineState => ({
  fps: 30, width: 1920, height: 1080, selectedId: null, trackOrder: ['V1', 'A1', 'A2'],
  tracks: { V1: { kind: 'video' }, A1: { kind: 'audio' }, A2: { kind: 'audio' } }, items, ...over,
});

/** Press a clip, move the pointer along `path` ([dx, lane]) and let go. Returns the committed state, or null. */
function dragClip(state: TimelineState, id: string, path: [dx: number, lane?: string, dy?: number][]): TimelineState | null {
  let committed: TimelineState | null = null;
  let lane = state.items.find((it) => it.id === id)!.track;
  const commands = new Proxy({}, {
    get: (_, name) => (...args: unknown[]) => { if (name === 'applyState') committed = args[0] as TimelineState; },
  }) as EditorCommands;
  let pointer!: Pointer;
  const Host = () => {
    pointer = useTimelinePointer({
      state, commands, editMode: 'selection', snapping: true, pickMode: false, px: 1,
      playheadRef: { current: 5000 }, scrollRef: { current: null },
      frameFromClientX: (x) => x, trackFromClientY: () => lane,
      selectionInMarquee: () => ({ itemIds: [], captionSelections: [] }), onMarqueeCaptionSelect: () => undefined,
      selectedCaptions: [],
    });
    return null;
  };
  renderToString(createElement(Host));
  const at = (dx: number, dy = 0) => ({
    clientX: 1000 + dx, clientY: 50 + dy, pointerId: 1, button: 0,
    preventDefault: () => { prevented += 1; }, stopPropagation: () => undefined, currentTarget: { setPointerCapture: () => undefined },
  }) as unknown as React.PointerEvent;
  let prevented = 0;
  const clip = state.items.find((it) => it.id === id)!;
  pointer.startDrag(at(0), id, 'move', clip.startFrame, clip.durationInFrames, clip.track);
  assert.equal(prevented, 1, 'pressing a clip cancels the native browser drag');
  let last = at(0);
  // Each step is its own animation frame, so the snap hold carries over between them.
  globalThis.requestAnimationFrame = (run) => { run(0); return 0; };
  for (const [dx, to, dy] of path) { lane = to ?? lane; last = at(dx, dy); pointer.onPointerMove(last); }
  pointer.onPointerUp(last);
  return committed;
}
const startOf = (state: TimelineState | null, id: string) => state?.items.find((it) => it.id === id)?.startFrame;

// ── a click that jitters by a few pixels, six frames from a neighbour ───────
{
  const state = stateOf([item('vo', 'A1', 106, 50), item('cut', 'V1', 0, 100, 'video')]);
  assert.equal(dragClip(state, 'vo', [[-1], [-3], [-1]]), null, 'a click moves nothing');
  assert.equal(startOf(dragClip(state, 'vo', [[-5], [-2]]), 'vo'), 100, 'a real drag snaps, and may come back closer than the slop');
}

// ── a linked partner is no obstacle to moving a little ──────────────────────
{
  const state = stateOf([item('v', 'V1', 100, 200, 'video'), item('a', 'A1', 100, 200)], {
    linkGroups: [{ id: 'g', anchorItemId: 'v', itemIds: ['v', 'a'], mode: 'linked' }],
  });
  const moved = dragClip(state, 'a', [[5]]);
  assert.equal(startOf(moved, 'a'), 105, 'five frames is five frames, not a snap back to where the pair was');
  assert.equal(startOf(moved, 'v'), 105);
}

// ── changing lanes: collide with the lane under the pointer, not the old one ─
{
  const state = stateOf([item('vo', 'A1', 100, 50), item('next', 'A1', 160, 300), item('low', 'A2', 0, 40)]);
  assert.equal(startOf(dragClip(state, 'vo', [[200, 'A2', 40]]), 'vo'), 300, 'the old lane no longer holds the clip back');
  assert.equal(startOf(dragClip(state, 'vo', [[200, 'A1', 0]]), 'vo'), 110, 'on its own lane it still stops at the next clip');
  assert.equal(startOf(dragClip(state, 'vo', [[200, 'V1', -40]]), 'vo'), 110, 'a lane it cannot go to counts as staying');
}

// ── marquee: starts on any empty timeline space, never on something with its own press ─
// 400×300 viewport at (100, 200) with 10px scrollbars.
const viewport = {
  clientWidth: 390, clientHeight: 290, setPointerCapture: () => undefined,
  getBoundingClientRect: () => ({ left: 100, top: 200 }),
} as unknown as HTMLDivElement;
/** An element whose ancestor chain (itself included) matches the given simple selectors. */
const inside = (...chain: string[]) => ({
  closest: (selector: string) => selector.split(', ').some((part) => chain.includes(part)) ? {} : null,
}) as unknown as Element;
{
  const starts = (target: Element, x = 300, y = 400) => canStartMarquee(viewport, target, x, y);
  assert.equal(starts(inside()), true, 'blank space below the tracks');
  assert.equal(starts(inside('.cc-caption-track-lane')), true, 'empty caption lane');
  assert.equal(starts(inside('.cc-track-lane')), true, 'empty clip lane');
  for (const owner of [
    '.cc-timeline-ruler', '.cc-track-head', '[data-timeline-clip]', '[data-caption-selection-owner]',
    '[data-track-locked="true"]', '.cc-transition-marker',
  ]) assert.equal(starts(inside(owner)), false, `${owner} keeps its own press`);
  assert.equal(starts(inside(), 490, 400), false, 'vertical scrollbar');
  assert.equal(starts(inside(), 300, 490), false, 'horizontal scrollbar');

  // The selectors above only mean something while the markup carries them.
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const timeline = read('./Timeline.tsx');
  assert.match(timeline, /<div ref=\{scrollRef\}[^>]*userSelect: 'none'/);
  assert.match(timeline, /onPointerDown=\{pointer\.startMarquee\}/);
  assert.match(timeline, /onDragStart=\{\(event\) => event\.preventDefault\(\)\}/, 'no native drag starts in the timeline');
  assert.match(timeline, /className="cc-track-row" data-track-locked=\{locked\}/);
  const trackLane = read('./TrackLane.tsx');
  assert.match(trackLane, /^\s*data-timeline-clip\r?$/m);
  assert.match(trackLane, /className="cc-transition-marker"/);
  assert.match(read('../../captions/CaptionTrackLane.tsx'), /className=\{`cc-caption-track-cue[^>]*data-caption-selection-owner=/);
}

// ── marquee: the box and what it selects stay inside the lane area: right of the track heads, below the ruler ─
{
  const boxes: number[][] = [];
  let pointer!: Pointer;
  const Host = () => {
    pointer = useTimelinePointer({
      state: stateOf([]), commands: new Proxy({}, { get: () => () => undefined }) as EditorCommands,
      editMode: 'selection', snapping: true, pickMode: false, px: 1,
      playheadRef: { current: 0 }, scrollRef: { current: viewport },
      frameFromClientX: (x) => x, trackFromClientY: () => 'V1',
      selectionInMarquee: (...box) => { boxes.push(box); return { itemIds: [], captionSelections: [] }; },
      onMarqueeCaptionSelect: () => undefined, selectedCaptions: [],
    });
    return null;
  };
  renderToString(createElement(Host));
  let prevented = 0;
  const at = (clientX: number, clientY: number, target = inside()) => ({
    clientX, clientY, target, pointerId: 1, button: 0, preventDefault: () => { prevented += 1; },
  }) as unknown as React.PointerEvent;
  const marquee = (to: [number, number], target?: Element, fromX = 350) => {
    pointer.startMarquee(at(fromX, 400, target));
    pointer.onPointerMove(at(...to));
    pointer.onPointerUp(at(...to));
    return boxes.pop();
  };
  assert.deepEqual(marquee([400, 450]), [350, 400, 400, 450], 'inside the viewport the box follows the pointer');
  assert.equal(prevented, 1, 'a marquee cancels native text selection');
  assert.deepEqual(marquee([-50, 0]), [100 + HEADER_W, 200 + RULER_H, 350, 400], 'clamped right of the track heads and below the ruler');
  assert.deepEqual(marquee([400, 450], inside(), 150), [100 + HEADER_W, 400, 400, 450], 'a press below the track heads starts at the lane edge');
  assert.deepEqual(marquee([9999, 9999]), [350, 400, 490, 490], 'clamped inside both scrollbars');
  assert.equal(marquee([400, 450], inside('[data-timeline-clip]')), undefined, 'a press on a clip starts no marquee');
}

console.log('timelineDragSnap.verify: OK');
