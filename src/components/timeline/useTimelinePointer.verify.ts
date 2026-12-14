import assert from 'node:assert/strict';
import type { EditorCommands } from '../../editor/store';
import type { TimelineState } from '../../editor/types';
import type { Drag } from './timelineUtil';
import { commitTimelineDragGesture } from './useTimelinePointer';
import { computeMagnetisedTrimPreview, leftTrimFloor, magnetisedTrimSnapExcludeIds } from './timelineDragCommit';

const state: TimelineState = {
  fps: 30,
  width: 1920,
  height: 1080,
  selectedId: 'clip-a',
  selectedIds: ['clip-a'],
  items: [{
    id: 'clip-a',
    track: 'video-main',
    startFrame: 100,
    durationInFrames: 50,
    name: 'Clip A',
    kind: 'video',
    srcInFrame: 12,
  }],
};

const drag: Drag = {
  id: 'clip-a',
  mode: 'move',
  baseStart: 100,
  baseDur: 50,
  baseTrack: 'video-main',
  baseSrcIn: 12,
  startX: 0,
  deltaF: 15,
  targetTrack: 'video-main',
  snapAt: null,
};

const calls: Array<{ method: string; args: unknown[] }> = [];
const commands = new Proxy({}, {
  get: (_target, property) => (...args: unknown[]) => {
    calls.push({ method: String(property), args });
  },
}) as EditorCommands;

commitTimelineDragGesture(state, commands, drag, 'selection');
assert.equal(calls.length, 1, 'pointer release delegates one EditorCore commit');
assert.equal(calls[0]?.method, 'moveItem');
assert.deepEqual(calls[0]?.args, ['clip-a', { startFrame: 115, track: 'video-main' }]);

calls.length = 0;
commitTimelineDragGesture(state, commands, {
  ...drag,
  mode: 'trim-left',
  deltaF: 10,
}, 'trim');
assert.deepEqual(
  calls[0]?.args,
  ['clip-a', { startFrame: 110, durationInFrames: 40, srcInFrame: 22 }],
  '1x left trim keeps the established source in-point behavior',
);

calls.length = 0;
const fastState: TimelineState = {
  ...state,
  items: [{ ...state.items[0]!, playbackRate: 2 }],
};
commitTimelineDragGesture(fastState, commands, {
  ...drag,
  mode: 'trim-left',
  deltaF: 10,
}, 'trim');
assert.equal(calls[0]?.method, 'setItemTiming');
assert.deepEqual(
  calls[0]?.args,
  ['clip-a', { startFrame: 110, durationInFrames: 40, srcInFrame: 32 }],
  '2x left trim consumes twice as many source frames while keeping the timeline right edge fixed',
);

calls.length = 0;
const slowState: TimelineState = {
  ...state,
  items: [{ ...state.items[0]!, playbackRate: 0.5 }],
};
commitTimelineDragGesture(slowState, commands, {
  ...drag,
  mode: 'trim-left',
  deltaF: 10,
}, 'trim');
assert.deepEqual(
  calls[0]?.args,
  ['clip-a', { startFrame: 110, durationInFrames: 40, srcInFrame: 17 }],
  '0.5x left trim consumes half as many source frames',
);

calls.length = 0;
const edgeState: TimelineState = {
  ...fastState,
  items: [{ ...fastState.items[0]!, startFrame: 1, srcInFrame: 100 }],
};
commitTimelineDragGesture(edgeState, commands, {
  ...drag,
  mode: 'trim-left',
  baseStart: 1,
  baseSrcIn: 100,
  deltaF: -100,
}, 'trim');
assert.deepEqual(
  calls[0]?.args,
  ['clip-a', { startFrame: 0, durationInFrames: 51, srcInFrame: 98 }],
  'timeline-head clamp adjusts the effective delta so the right edge remains fixed',
);

for (const kind of ['image', 'gif', 'svg', 'motion-graphic', 'text', 'solid'] as const) {
  calls.length = 0;
  const extensibleState: TimelineState = {
    ...state,
    items: [{ ...state.items[0]!, kind, srcInFrame: undefined }],
  };
  commitTimelineDragGesture(extensibleState, commands, {
    ...drag,
    mode: 'trim-left',
    baseSrcIn: 0,
    deltaF: -10,
  }, 'selection');
  assert.equal(calls[0]?.method, 'setItemTiming', `${kind} left extension commits one retime`);
  assert.deepEqual(
    calls[0]?.args,
    ['clip-a', { startFrame: 90, durationInFrames: 60 }],
    `${kind} has no source in-point, so empty timeline space is valid trim handle`,
  );
}

// A source-free clip must not extend past the nearest preceding same-track clip's
// right edge: the preview and commit clamp there instead of bouncing on release
// (an overlapping retime would be rolled back by the reducer's overlap guard).
for (const kind of ['image', 'gif', 'svg', 'motion-graphic', 'text', 'solid'] as const) {
  calls.length = 0;
  const collidingState: TimelineState = {
    ...state,
    items: [
      { ...state.items[0]!, kind, startFrame: 120, durationInFrames: 50, srcInFrame: undefined },
      { id: 'prev', track: 'video-main', startFrame: 70, durationInFrames: 40, name: 'Prev', kind: kind as never },
    ],
  };
  commitTimelineDragGesture(collidingState, commands, {
    ...drag,
    id: 'clip-a',
    mode: 'trim-left',
    baseStart: 120,
    baseDur: 50,
    baseSrcIn: 0,
    deltaF: -120, // attempts to extend far past the predecessor
  }, 'selection');
  assert.equal(calls[0]?.method, 'setItemTiming', `${kind} collision commits a clamped retime`);
  assert.deepEqual(
    calls[0]?.args,
    ['clip-a', { startFrame: 110, durationInFrames: 60 }],
    `${kind} left extension clamps to the predecessor right edge (70+40) instead of overlapping`,
  );
}

calls.length = 0;
commitTimelineDragGesture(state, commands, {
  ...drag,
  mode: 'slip',
  deltaF: 7,
}, 'slip');
assert.equal(calls.length, 1, 'slip release commits exactly one editor operation');
assert.equal(calls[0]?.method, 'slipItem');
assert.deepEqual(calls[0]?.args, ['clip-a', 7]);

// Magnetised track trimming: left/right extend and shorten ripple automatically in both
// selection and trim modes, even when clips sit flush against predecessors or at 00:00.
{
  const magState: TimelineState = {
    fps: 30,
    width: 1920,
    height: 1080,
    selectedId: 'b',
    selectedIds: ['b'],
    tracks: { V1: { magnetise: true }, A1: { kind: 'audio' } },
    items: [
      { id: 'a', track: 'V1', startFrame: 0, durationInFrames: 100, name: 'A', kind: 'video', srcInFrame: 50 },
      { id: 'b', track: 'V1', startFrame: 100, durationInFrames: 100, name: 'B', kind: 'video', srcInFrame: 200 },
      { id: 'c', track: 'V1', startFrame: 200, durationInFrames: 100, name: 'C', kind: 'video', srcInFrame: 400 },
      { id: 'audioC', track: 'A1', startFrame: 200, durationInFrames: 100, name: 'Audio C', kind: 'audio', srcInFrame: 400 },
    ],
    linkGroups: [{ id: 'lg-c', anchorItemId: 'c', itemIds: ['c', 'audioC'], mode: 'linked' }],
  };

  assert.equal(
    leftTrimFloor(magState, 'b', 100, 200, 'V1', 'selection'),
    -200,
    'magnetised left-trim floor is bounded by source media, not predecessor edge',
  );
  assert.equal(
    leftTrimFloor(magState, 'a', 0, 50, 'V1', 'selection'),
    -50,
    'magnetised first clip at 00:00 can still extend left up to its srcInFrame',
  );

  // Left-extend clip b in selection mode: stays anchored at 100, grows to 130, srcInFrame 170, ripples.
  calls.length = 0;
  const leftExtendDrag: Drag = {
    id: 'b', mode: 'trim-left', baseStart: 100, baseDur: 100, baseTrack: 'V1',
    baseSrcIn: 200, startX: 0, deltaF: -30, targetTrack: 'V1', snapAt: null,
  };
  commitTimelineDragGesture(magState, commands, leftExtendDrag, 'selection');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'setItemTiming');
  assert.deepEqual(
    calls[0]?.args,
    ['b', { startFrame: 100, durationInFrames: 130, srcInFrame: 170, ripple: true }],
  );

  // Live preview shifts downstream clip c and its linked partner audioC forward by +30.
  const preview = computeMagnetisedTrimPreview(magState, leftExtendDrag, 'selection');
  assert.ok(preview, 'magnetised trim produces a live neighbor preview');
  assert.equal(preview.deltaDur, 30);
  assert.equal(preview.deltaF, -30);
  assert.equal(preview.rippleShifts.get('c'), 30);
  assert.equal(preview.rippleShifts.get('audioC'), 30);
  assert.equal(preview.rippleShifts.has('a'), false);

  // Over-shortening clamps preview deltaF to match the 1-frame minimum commit.
  const overShortenPreview = computeMagnetisedTrimPreview(magState, { ...leftExtendDrag, deltaF: 250 }, 'selection');
  assert.ok(overShortenPreview);
  assert.equal(overShortenPreview.deltaDur, -99);
  assert.equal(overShortenPreview.deltaF, 99);

  // Locked partner track zeroes preview instead of showing a bounce on release.
  const lockedMagState: TimelineState = {
    ...magState,
    tracks: { ...magState.tracks, A1: { kind: 'audio', locked: true } },
  };
  const lockedPreview = computeMagnetisedTrimPreview(lockedMagState, leftExtendDrag, 'selection');
  assert.ok(lockedPreview);
  assert.equal(lockedPreview.deltaDur, 0);
  assert.equal(lockedPreview.rippleShifts.size, 0);

  // Snap exclusion skips the trimmed clip, downstream clips, and their linked partners (keeps predecessor).
  const excluded = new Set(magnetisedTrimSnapExcludeIds(magState, 'b'));
  assert.equal(excluded.has('b'), true);
  assert.equal(excluded.has('c'), true);
  assert.equal(excluded.has('audioC'), true);
  assert.equal(excluded.has('a'), false);

  // Right-extend clip b in selection mode: commits ripple retime instead of colliding.
  calls.length = 0;
  commitTimelineDragGesture(magState, commands, {
    ...leftExtendDrag, mode: 'trim-right', deltaF: 40,
  }, 'selection');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, 'setItemTiming');
  assert.deepEqual(calls[0]?.args, ['b', { durationInFrames: 140, ripple: true }]);
}
