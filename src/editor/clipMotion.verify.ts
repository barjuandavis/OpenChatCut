import assert from 'node:assert/strict';
import { appearanceAt } from './clipFade';
import { CLIP_MOTION_PRESET_TYPES, evaluateMotionPreset, resolveElevationShadow } from './clipMotion';
import { easeProgress, isValidEasing, sampleKeyframes, splitKeyframes } from './keyframes';
import { validateGenericUpdate } from '../agent/tools/edit-item-generic';
import { projectTimelineItem } from '../agent/tools/timeline-item-projection';
import type { Keyframe, TimelineItem, TimelineState } from './types';

// 1. Named editorial easings + exact de-Casteljau split consistency
for (const easing of ['editorial', 'snappy', 'spring', 'overshoot', 'sweep'] as const) {
  assert.equal(isValidEasing(easing), true, `${easing} is valid`);
  const kfs: Keyframe[] = [
    { frame: 0, value: 0, easing },
    { frame: 30, value: 100 },
  ];
  const [left, right] = splitKeyframes(kfs, 13);
  for (let f = 0; f <= 30; f += 1) {
    const orig = sampleKeyframes(kfs, f);
    const split = f < 13 ? sampleKeyframes(left, f) : sampleKeyframes(right, f - 13);
    assert.ok(Math.abs(orig - split) < 1e-4, `${easing} split mismatch at f=${f}: ${orig} vs ${split}`);
  }
}
assert.ok(easeProgress(0.5, 'spring') > 1, 'spring overshoots past 1');

// 2. All 9 clip motion presets evaluate cleanly
for (const type of CLIP_MOTION_PRESET_TYPES) {
  const start = evaluateMotionPreset({ type }, 0);
  const end = evaluateMotionPreset({ type }, 1);
  assert.equal(end.opacity, 1, `${type} settles at opacity 1`);
  assert.equal(end.scale, 1, `${type} settles at scale 1`);
  assert.equal(end.dxPx, 0, `${type} settles at dx=0`);
  assert.equal(end.dyPx, 0, `${type} settles at dy=0`);
  assert.ok(start.opacity <= 0.01, `${type} starts hidden`);
}

// 3. appearanceAt composes entrance, exit, transformOrigin, elevation, border, and keyframed blur
const baseItem: TimelineItem = {
  id: 'clip_p0',
  track: 'V1',
  startFrame: 0,
  durationInFrames: 90,
  name: 'Card',
  kind: 'solid',
  props: { color: '#FFFFFF' },
  entrance: { type: 'rise', durationFrames: 15, distancePx: 30 },
  exit: { type: 'fade', durationFrames: 10 },
  transform: {
    x: 10,
    y: -5,
    transformOrigin: '0% 100%',
    elevation: 'board',
    border: { width: 2, color: '#DCE3EF' },
    borderRadius: 24,
  },
  keyframes: {
    blur: [
      { frame: 0, value: 12, easing: 'editorial' },
      { frame: 30, value: 0 },
    ],
  },
};

const a0 = appearanceAt(baseItem, 0, false, { width: 1920, height: 1080 });
assert.equal(a0.opacity, 0, 'rise entrance starts at opacity 0');
assert.equal(a0.foregroundStyle.transformOrigin, '0% 100%');
assert.equal(a0.foregroundStyle.boxShadow, resolveElevationShadow('board'));
assert.equal(a0.foregroundStyle.border, '2px solid #DCE3EF');
assert.match(String(a0.foregroundStyle.filter), /blur\(12px\)/);

const aMid = appearanceAt(baseItem, 45, false, { width: 1920, height: 1080 });
assert.equal(aMid.opacity, 1, 'settled in middle of clip');
assert.match(String(aMid.foregroundStyle.filter), /blur\(0px\)/);

const aEnd = appearanceAt(baseItem, 85, false, { width: 1920, height: 1080 });
assert.ok(aEnd.opacity > 0 && aEnd.opacity < 1, 'exit fade reduces opacity near clip end');

// 4. MCP edit_item validation + read_timeline projection parity
const state: TimelineState = {
  fps: 30,
  width: 1920,
  height: 1080,
  items: [baseItem],
  selectedId: baseItem.id,
  trackOrder: ['V1'],
  tracks: { V1: { kind: 'video' } },
};

const plan = validateGenericUpdate(state, {
  type: 'solid',
  itemId: baseItem.id,
  entrance: { type: 'land', durationFrames: 24, distancePx: 40 },
  exit: { type: 'stage', durationFrames: 12 },
  transform: {
    transformOrigin: '100% 0%',
    elevation: 'card',
    border: { width: 3, color: '#2F5BEA' },
  },
  keyframes: {
    blur: [{ frame: 0, value: 8, easing: 'snappy' }, { frame: 15, value: 0 }],
  },
});
assert.equal(plan.error, undefined, `P0 edit_item update should validate: ${String(plan.error ?? '')}`);

const projected = projectTimelineItem(baseItem, state, []);
assert.deepEqual(projected.entrance, baseItem.entrance);
assert.deepEqual(projected.exit, baseItem.exit);
assert.equal(projected.transform?.transformOrigin, '0% 100%');
assert.equal(projected.transform?.elevation, 'board');
console.log('clipMotion.verify: P0 motion presets, editorial easings, surface depth, blur keyframes, and MCP parity passed');
