// Reducer boundary guards: numeric validation (finite + round + clamp) on the
// LLM/tool-facing action channels, and the no-op reference-stability contract
// (a rejected/no-op action must return the ORIGINAL state, or historyReduce
// records a phantom undo step and clears redo). npx tsx src/editor/reducerGuards.verify.ts
import assert from 'node:assert/strict';
import { directionalSelection } from './multiSelect';
import { planOverwrite } from './overwrite';
import { projectReduce, reduce } from './reduce';
import type { ProjectDoc, TimelineItem, TimelineState } from './types';
import type { TransitionItem } from './transitionTypes';

const clip = (over: Partial<TimelineItem>): TimelineItem =>
  ({ id: 'a', track: 'V1', startFrame: 0, durationInFrames: 60, kind: 'video', name: 'clip', src: '/m.mp4', ...over });

const transition: TransitionItem = {
  id: 't1', type: 'cross-dissolve', durationInFrames: 10,
  outgoingItemId: 'a', incomingItemId: 'b', trackId: 'V1',
};

/** Two adjacent clips a[0,60) b[60,120) with a valid transition at the seam. */
const seamState = (): TimelineState => ({
  fps: 30, width: 1920, height: 1080, selectedId: null,
  items: [clip({}), clip({ id: 'b', startFrame: 60 })],
  transitions: [transition],
});

{
  const state: TimelineState = {
    ...seamState(), transitions: [], selectedId: 'b',
    tracks: { V2: { locked: true } },
    items: [
      clip({ id: 'b', startFrame: 120 }), clip({ startFrame: 20 }),
      clip({ id: 'tie', track: 'A1', startFrame: 120 }),
      clip({ id: 'later', track: 'A1', startFrame: 200 }),
      clip({ id: 'locked', track: 'V2', startFrame: 120 }),
    ],
  };
  assert.deepEqual(directionalSelection(state, 'backward'), ['a', 'tie', 'b']);
  assert.deepEqual(directionalSelection(state, 'forward'), ['tie', 'later', 'b']);
  assert.deepEqual(directionalSelection({ ...state, selectedId: null }, 'forward'), []);
  const toggle = { type: 'toggleTrack', track: 'V1', flag: 'magnetise' } as const;
  assert.equal(reduce(state, { ...toggle, track: 'V2' }), state);
  const packed = reduce(state, toggle);
  assert.deepEqual(packed.items.map((item) => item.startFrame), [60, 0, 120, 200, 120]);
  const remove = { type: 'remove', id: 'a', ripple: false } as const;
  assert.equal(reduce(JSON.parse(JSON.stringify(packed)), remove).items[0].startFrame, 0);
  assert.equal(reduce(reduce(packed, toggle), remove).items[0].startFrame, 60);
  assert.equal(reduce(state, { type: 'track.tighten', track: 'V1' }).items[0].startFrame, 80);
}

{
  // Magnetised track: a batch plans against the pre-batch timeline, so gaps close once at the end.
  const timeline = { ...seamState(), transitions: [], tracks: { V1: { magnetise: true } }, id: 'tl', name: 'Main', order: 0 };
  const doc = { activeTimelineId: 'tl', timelines: [timeline], assets: [] } as unknown as ProjectDoc;
  const batched = projectReduce(doc, { type: 'batch', actions: [
    { type: 'split', id: 'a', atFrame: 30, newId: 'a2' },
    { type: 'remove', id: 'a2', ripple: false },
    { type: 'split', id: 'b', atFrame: 90, newId: 'b2' },
    { type: 'remove', id: 'b', ripple: false },
  ] });
  assert.deepEqual(batched.timelines[0].items.map((item) => [item.id, item.startFrame, item.durationInFrames]),
    [['a', 0, 30], ['b2', 30, 30]], 'the second cut must land where the planner aimed it');
  // Dragging the last clip away snaps straight back: same state, so no phantom undo step.
  const state: TimelineState = timeline;
  assert.equal(reduce(state, { type: 'move', id: 'b', startFrame: 200, track: 'V1' }), state);
  // A document that arrives unpackable must not freeze later edits, and magnetise can be switched off while locked.
  const stuck: TimelineState = { ...state, tracks: { V1: { magnetise: true, locked: true } },
    items: [clip({}), clip({ id: 'b', startFrame: 90 }), clip({ id: 'c', track: 'V2' })] };
  assert.notEqual(reduce(stuck, { type: 'setVolume', id: 'c', volume: 0.5 }), stuck);
  assert.equal(reduce(stuck, { type: 'toggleTrack', track: 'V1', flag: 'magnetise' }).tracks?.V1?.magnetise, false);
  // A shrink or a move keeps the normalized render; a grown window drops it but keeps the setting on.
  const normalized: TimelineState = { ...seamState(), transitions: [],
    items: [clip({ srcInFrame: 30, normalizedAudioSrc: '/media/uploads/n.wav' })] };
  const shrunk = reduce(normalized, { type: 'split', id: 'a', atFrame: 30, newId: 'tail' });
  assert.deepEqual(shrunk.items.map((item) => item.normalizedAudioSrc), ['/media/uploads/n.wav', '/media/uploads/n.wav']);
  const audioOf = (state: TimelineState) => {
    const item = state.items.find(({ id }) => id === 'a')!;
    return item.normalizedAudioSrc ? 'rendered' : item.normalizeAudioPending ? 'pending' : 'off';
  };
  const short = reduce(normalized, { type: 'retime', id: 'a', durationInFrames: 30 });
  assert.equal(audioOf(short), 'rendered');
  assert.equal(audioOf(reduce(normalized, { type: 'move', id: 'a', startFrame: 500, track: 'V2' })), 'rendered');
  for (const [label, edited] of Object.entries({
    speed: reduce(normalized, { type: 'setSpeed', id: 'a', rate: 2 }),
    extendRight: reduce(normalized, { type: 'retime', id: 'a', durationInFrames: 90 }),
    extendLeft: reduce(normalized, { type: 'retime', id: 'a', srcInFrame: 10, durationInFrames: 80 }),
    shrinkThenExtend: reduce(short, { type: 'retime', id: 'a', durationInFrames: 50 }),
    slip: reduce({ ...normalized, assets: [{ id: 'm', name: 'm', kind: 'video', src: '/m.mp4', durationInFrames: 900 }] },
      { type: 'slip', id: 'a', deltaInFrames: 5 }),
    relink: reduce(normalized, { type: 'relinkTimelineItem', id: 'a', src: '/new.mp4', durationInFrames: 900 }),
  })) assert.equal(audioOf(edited), 'pending', `${label} must not turn Normalize audio off`);
  const pending = reduce(normalized, { type: 'retime', id: 'a', durationInFrames: 90 });
  assert.equal(audioOf(reduce(pending, { type: 'setNormalizedAudio', id: 'a', src: undefined })), 'off');
  assert.equal(audioOf(reduce(pending, { type: 'setItemDenoise', id: 'a', denoisedSrc: '/media/uploads/v.wav' })), 'off');
  assert.equal(audioOf(reduce(pending, { type: 'setProcessedAudio', id: 'a', src: '/media/uploads/fx.wav' })), 'off');
  // Finishing an import relinks the clips already placed from it.
  const importing = { activeTimelineId: 'tl', timelines: [{ ...normalized, id: 'tl', name: 'Main', order: 0 }],
    assets: [{ id: 'm', name: 'm', kind: 'video', src: '/m.mp4', durationInFrames: 900 }] } as unknown as ProjectDoc;
  assert.equal(audioOf(projectReduce(importing, { type: 'pool.relinkAsset', id: 'm', src: '/ready.mp4' }).timelines[0]), 'pending');
  assert.equal(audioOf(projectReduce(importing, { type: 'pool.relinkAsset', id: 'm', src: '/still.png', kind: 'image' }).timelines[0]), 'off');
  assert.equal(audioOf(reduce(normalized, { type: 'relinkTimelineItem', id: 'a', src: '/still.png', kind: 'image' })), 'off');
  const effect = { type: 'setProcessedAudio', id: 'a', src: '/media/uploads/fx.wav' } as const;
  const effectPending = { ...pending, items: pending.items.map((item) => ({ ...item, processedAudioSrc: effect.src })) };
  assert.equal(audioOf(reduce(effectPending, effect)), 'off', 're-applying the same effect render clears the setting too');
  // Moving a clip over the head of a sped-up neighbour only shortens it, whatever the rounding.
  for (let cut = 1; cut < 100; cut += 1) {
    const fast: TimelineState = { ...normalized, items: [clip({ startFrame: 100, durationInFrames: 100, srcInFrame: 50,
      playbackRate: 1.1, normalizedAudioSrc: '/media/uploads/n.wav' })] };
    const plan = planOverwrite(fast, clip({ id: 'moved', durationInFrames: cut + 10 }), 90, () => crypto.randomUUID())!;
    assert.equal(audioOf(plan.actions.reduce(reduce, fast)), 'rendered', `overwrite by ${cut} frames`);
  }
}

for (const mode of ['linked', 'sync-lock'] as const) {
  const toggle = { type: 'toggleTrack', track: 'V1', flag: 'magnetise' } as const;
  const state: TimelineState = {
    ...seamState(), transitions: [],
    items: [clip({}), clip({ id: 'b', startFrame: 90 }),
      clip({ id: 'audio', kind: 'audio', track: 'A1', startFrame: 100 })],
    linkGroups: [{ id: 'av', anchorItemId: 'b', itemIds: ['b', 'audio'], mode }],
  };
  const packed = reduce(state, toggle);
  assert.deepEqual(packed.items.map((item) => item.startFrame), [0, 60, 70]);
  assert.deepEqual(reduce(state, { type: 'track.tighten', track: 'V1' }).items, packed.items);
  const remove = { type: 'remove', id: 'a', ripple: false } as const;
  assert.deepEqual(reduce(packed, remove).items.map((item) => item.startFrame), [0, 10]);
  const locked = { ...packed, tracks: { ...packed.tracks, A1: { locked: true } } };
  assert.equal(reduce(locked, remove), locked);
  const collision = { ...state, items: [...state.items, clip({ id: 'other', track: 'A1', startFrame: 30 })] };
  assert.equal(reduce(collision, toggle), collision);
  const negative = { ...state, items: state.items.map((item) => item.id === 'audio' ? { ...item, startFrame: 10 } : item) };
  assert.equal(reduce(negative, toggle), negative);
  assert.equal(reduce(packed, { ...toggle, track: 'A1' }), packed);
}

// Magnetised track trimming: lengthening or shortening any clip ripples downstream clips
// (and their linked/sync-locked partners) while keeping the track flush from 0.
{
  const state: TimelineState = {
    fps: 30, width: 1920, height: 1080, selectedId: null,
    tracks: { V1: { magnetise: true }, A1: { kind: 'audio' } },
    items: [
      clip({ id: 'a', startFrame: 0, durationInFrames: 60, srcInFrame: 100 }),
      clip({ id: 'b', startFrame: 60, durationInFrames: 60, srcInFrame: 200 }),
      clip({ id: 'c', startFrame: 120, durationInFrames: 60, srcInFrame: 300 }),
      clip({ id: 'audioC', kind: 'audio', track: 'A1', startFrame: 120, durationInFrames: 60, srcInFrame: 300 }),
    ],
    linkGroups: [{ id: 'lg-c', anchorItemId: 'c', itemIds: ['c', 'audioC'], mode: 'linked' }],
  };
  // Right-extend clip b without explicit ripple flag (e.g. Selection mode): c + audioC push forward.
  const rightExtended = reduce(state, { type: 'retime', id: 'b', durationInFrames: 90 });
  assert.deepEqual(
    rightExtended.items.map((it) => [it.id, it.startFrame, it.durationInFrames]),
    [['a', 0, 60], ['b', 60, 90], ['c', 150, 60], ['audioC', 150, 60]],
    'right-extend on a magnetised track ripples later clips and linked partners forward',
  );
  // Right-shorten clip b: c + audioC pull back to stay flush.
  const rightShortened = reduce(rightExtended, { type: 'retime', id: 'b', durationInFrames: 40 });
  assert.deepEqual(
    rightShortened.items.map((it) => [it.id, it.startFrame, it.durationInFrames]),
    [['a', 0, 60], ['b', 60, 40], ['c', 100, 60], ['audioC', 100, 60]],
    'right-shorten on a magnetised track pulls later clips and linked partners backward',
  );
  // Left-extend clip a at 00:00 (revealing earlier source frames): a stays at 0, grows, b/c/audioC push forward.
  const firstLeftExtended = reduce(state, { type: 'retime', id: 'a', startFrame: 0, durationInFrames: 80, srcInFrame: 80, ripple: true });
  assert.deepEqual(
    firstLeftExtended.items.map((it) => [it.id, it.startFrame, it.durationInFrames, it.srcInFrame]),
    [['a', 0, 80, 80], ['b', 80, 60, 200], ['c', 140, 60, 300], ['audioC', 140, 60, 300]],
    'left-extend on first clip at 00:00 pushes downstream clips forward',
  );
  // Locked linked partner track rejects the magnetised ripple cleanly.
  const lockedPartner: TimelineState = { ...state, tracks: { ...state.tracks, A1: { kind: 'audio', locked: true } } };
  assert.equal(reduce(lockedPartner, { type: 'retime', id: 'b', durationInFrames: 90 }), lockedPartner);
}

// ── no-op reference stability(有转场在场时被拒/被夹为 0 的 action 不得产生新 state) ──
{
  const s = seamState();
  assert.equal(reduce(s, { type: 'move', id: 'b', startFrame: 50 }), s,
    'move clamped to zero delta returns the ORIGINAL state (no phantom history)');
  assert.equal(reduce(s, { type: 'move', id: 'missing', startFrame: 10 }), s,
    'move of an unknown id returns the original state');
  assert.equal(reduce(s, { type: 'move', id: 'b', startFrame: Infinity }), s,
    'non-finite move target is rejected, state untouched');
  assert.equal(reduce(s, { type: 'move', id: 'b', startFrame: Number.NaN }), s,
    'NaN move target is rejected, state untouched');
  console.log('no-op reference stability: OK');
}

// ── move:小数帧取整入档 ──────────────────────────────────────────────────
{
  const out = reduce(seamState(), { type: 'move', id: 'b', startFrame: 100.6 });
  assert.equal(out.items.find((it) => it.id === 'b')?.startFrame, 101,
    'fractional move target is rounded to an integral frame');
  console.log('move rounding: OK');
}

// ── split:小数切点取整,边界仍拒绝 ────────────────────────────────────────
{
  const out = reduce(seamState(), { type: 'split', id: 'a', atFrame: 30.4, newId: 'a2' });
  const left = out.items.find((it) => it.id === 'a');
  const right = out.items.find((it) => it.id === 'a2');
  assert.equal(left?.durationInFrames, 30, 'left duration is integral');
  assert.equal(right?.startFrame, 30, 'right start is integral');
  const s = seamState();
  assert.equal(reduce(s, { type: 'split', id: 'a', atFrame: 0.4, newId: 'a2' }), s,
    'cut that rounds onto the clip start is rejected');
  assert.equal(reduce(s, { type: 'split', id: 'a', atFrame: Number.NaN, newId: 'a2' }), s,
    'NaN cut point is rejected');
  console.log('split rounding: OK');
}

// ── retime:小数 startFrame/durationInFrames 取整 ─────────────────────────
{
  const out = reduce(seamState(), { type: 'retime', id: 'b', startFrame: 70.4, durationInFrames: 50.6 });
  const b = out.items.find((it) => it.id === 'b');
  assert.equal(b?.startFrame, 70, 'retime startFrame rounded');
  assert.equal(b?.durationInFrames, 51, 'retime duration rounded');
  console.log('retime rounding: OK');
}

// ── reorderTrackItems.starts:LLM 通道,非法整体拒绝、小数取整 ──────────────
{
  const s = seamState();
  assert.equal(reduce(s, {
    type: 'reorderTrackItems', track: 'V1', orderedIds: ['a', 'b'], starts: { b: -500 },
  }), s, 'negative pinned start rejects the whole action');
  assert.equal(reduce(s, {
    type: 'reorderTrackItems', track: 'V1', orderedIds: ['a', 'b'], starts: { b: Number.NaN },
  }), s, 'NaN pinned start rejects the whole action');
  const out = reduce(s, {
    type: 'reorderTrackItems', track: 'V1', orderedIds: ['a', 'b'], starts: { b: 70.75 },
  });
  assert.equal(out.items.find((it) => it.id === 'b')?.startFrame, 71,
    'fractional pinned start is rounded');
  console.log('reorderTrackItems starts guard: OK');
}

// ── setVolume / setFade / setSpeed:NaN 拒绝 ─────────────────────────────
{
  const s = seamState();
  assert.equal(reduce(s, { type: 'setVolume', id: 'a', volume: Number.NaN }), s, 'NaN volume rejected');
  assert.equal(reduce(s, { type: 'setFade', id: 'a', fadeInFrames: Number.NaN }), s, 'NaN fade rejected');
  assert.equal(reduce(s, { type: 'setSpeed', id: 'a', rate: Number.NaN }), s, 'NaN rate rejected');
  assert.equal(reduce(s, { type: 'setSpeed', id: 'a', rate: Infinity }), s, 'Infinite rate rejected');
  const rated = reduce(s, { type: 'setSpeed', id: 'a', rate: 2 });
  assert.equal(rated.items.find((it) => it.id === 'a')?.playbackRate, 2, 'valid rate still applies');
  console.log('setVolume/setFade/setSpeed guards: OK');
}

// ── setCanvas / updateMarker ────────────────────────────────────────────
{
  const s = seamState();
  assert.equal(reduce(s, { type: 'setCanvas', width: 0, height: 1080 }), s, 'zero canvas rejected');
  assert.equal(reduce(s, { type: 'setCanvas', width: Number.NaN, height: 1080 }), s, 'NaN canvas rejected');
  const sized = reduce(s, { type: 'setCanvas', width: 1280.4, height: 720.6 });
  assert.equal(sized.width, 1280, 'canvas width rounded');
  assert.equal(sized.height, 721, 'canvas height rounded');

  const marked: TimelineState = {
    ...seamState(),
    markers: [{ id: 'm1', scope: 'project', fromFrame: 10, durationFrames: 0, note: 'x', color: 'blue' }],
  };
  assert.equal(reduce(marked, { type: 'updateMarker', id: 'm1', patch: { fromFrame: Number.NaN } }), marked,
    'NaN marker patch rejected');
  const moved = reduce(marked, { type: 'updateMarker', id: 'm1', patch: { fromFrame: -5.4 } });
  assert.equal(moved.markers?.[0]?.fromFrame, 0, 'negative marker frame clamps to 0');
  console.log('setCanvas/updateMarker guards: OK');
}

// ── tl.retarget(projectReduce 层) ────────────────────────────────────────
{
  const p: ProjectDoc = {
    version: 3,
    assets: [],
    mediaFolders: [],
    timelines: [{ ...seamState(), id: 'tl1', name: '序列 1', order: 0 }],
    activeTimelineId: 'tl1',
  } as unknown as ProjectDoc;
  assert.equal(projectReduce(p, { type: 'tl.retarget', id: 'tl1', width: 0, height: 1080 }), p,
    'zero retarget rejected');
  assert.equal(projectReduce(p, { type: 'tl.retarget', id: 'tl1', width: Number.NaN, height: 1080 }), p,
    'NaN retarget rejected');
  const out = projectReduce(p, { type: 'tl.retarget', id: 'tl1', width: 1280.4, height: 720.6 });
  assert.equal(out.timelines[0]?.width, 1280, 'retarget width rounded');
  assert.equal(out.timelines[0]?.height, 721, 'retarget height rounded');
  console.log('tl.retarget guards: OK');
}

// Text clip props.text keeps item.name in sync for timeline labels.
{
  const state: TimelineState = {
    ...seamState(),
    items: [
      clip({ id: 'txt', kind: 'text', name: 'Fantech Helios Neo', src: undefined, props: { text: 'Fantech Helios Neo' } }),
      clip({ id: 'vid', kind: 'video', name: 'Camera 1' }),
    ],
  };
  const updated = reduce(state, { type: 'updateProps', id: 'txt', patch: { text: '5 kali, sama yang ini 6 kali' } });
  assert.equal(updated.items[0]?.name, '5 kali, sama yang ini 6 kali', 'text edit syncs item.name');
  const multiline = reduce(updated, { type: 'updateProps', id: 'txt', patch: { text: '\n  Line 1  \nLine 2' } });
  assert.equal(multiline.items[0]?.name, 'Line 1', 'multiline text uses first non-empty line');
  const blank = reduce(multiline, { type: 'updateProps', id: 'txt', patch: { text: '   \n  ' } });
  assert.equal(blank.items[0]?.name, 'Text', 'blank text resets name to Text');
  const fontOnly = reduce(multiline, { type: 'updateProps', id: 'txt', patch: { fontSize: 64 } });
  assert.equal(fontOnly.items[0]?.name, 'Line 1', 'non-text prop patch keeps name');
  const nonText = reduce(state, { type: 'updateProps', id: 'vid', patch: { text: 'Ignored' } });
  assert.equal(nonText.items[1]?.name, 'Camera 1', 'non-text clip ignores text prop for name');
  console.log('text clip label sync: OK');
}

console.log('\nreducerGuards.verify: ALL PASSED');
