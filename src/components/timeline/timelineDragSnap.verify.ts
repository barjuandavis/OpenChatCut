// Drives the real pointer gesture of the timeline: what a drag previews is what it commits,
// it never snaps to its own old place, and a click does not move anything.
// npx tsx src/components/timeline/timelineDragSnap.verify.ts
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import type { EditorCommands } from '../../editor/store';
import type { TimelineItem, TimelineState } from '../../editor/types';
import { useTimelinePointer } from './useTimelinePointer';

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
    stopPropagation: () => undefined, currentTarget: { setPointerCapture: () => undefined },
  }) as unknown as React.PointerEvent;
  const clip = state.items.find((it) => it.id === id)!;
  pointer.startDrag(at(0), id, 'move', clip.startFrame, clip.durationInFrames, clip.track);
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

console.log('timelineDragSnap.verify: OK');
