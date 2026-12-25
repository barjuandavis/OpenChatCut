import assert from 'node:assert/strict';
import { appearanceAt, clipCropAt } from './clipFade';
import { sourceCropToFlexCrop } from './flexCrop';
import { KEYFRAME_PROPS } from './keyframeRegistry';
import { parseTransformArg } from '../agent/tools/edit-item-visual';
import { execTrackingToolWithDeps } from '../agent/tools/tracking-tools';
import type { TimelineItem, TimelineState } from './types';
import type { AgentContext } from '../agent/context';
import { validateGenericUpdate } from '../agent/tools/edit-item-generic';
import { previewCandidateGeometry, visiblePreviewCandidates } from '../components/preview/previewTransform';
import { projectSourceRectThroughItem } from '../geometry/placement';

// 1. Per-clip fit and sourceCrop parsing
const parsed = parseTransformArg(
  { fit: 'cover', sourceCrop: { x: 420, y: 0, width: 1080, height: 1080 } },
  { width: 1080, height: 1920 },
);
assert.equal(parsed.error, undefined);
assert.equal(parsed.transform?.fit, 'cover');
assert.deepEqual(parsed.transform?.sourceCrop, { x: 420, y: 0, width: 1080, height: 1080 });

const cleared = parseTransformArg({ sourceCrop: null }, { width: 1080, height: 1920 });
assert.equal(cleared.sourceCropClear, true);

// 2. sourceCropToFlexCrop maps intrinsic source pixels to canvas fractions accurately
const flex = sourceCropToFlexCrop(
  { x: 480, y: 270, width: 960, height: 540 },
  { width: 1920, height: 1080 },
  { width: 1920, height: 1080 },
  'contain',
);
assert.ok(flex);
assert.equal(flex.left, 0.25);
assert.equal(flex.top, 0.25);
assert.equal(flex.right, 0.25);
assert.equal(flex.bottom, 0.25);

// 3. Keyframable crop edges interpolate smoothly in appearanceAt
assert.ok(KEYFRAME_PROPS.includes('cropLeft'));
assert.ok(KEYFRAME_PROPS.includes('cropTop'));
assert.ok(KEYFRAME_PROPS.includes('cropRight'));
assert.ok(KEYFRAME_PROPS.includes('cropBottom'));

const animatedClip: TimelineItem = {
  id: 'clip-1',
  kind: 'video',
  name: 'demo.mp4',
  track: 'V1',
  startFrame: 0,
  durationInFrames: 100,
  width: 1920,
  height: 1080,
  src: '/media/uploads/demo.mp4',
  transform: { fit: 'cover' },
  keyframes: {
    cropLeft: [{ frame: 0, value: 0 }, { frame: 100, value: 0.5 }],
  },
};
const mid = appearanceAt(animatedClip, 50, false, { width: 1000, height: 1000 }, 'contain');
assert.equal(mid.foregroundStyle.clipPath, 'inset(0px 0px 0px 250px)');

const sourceCroppedClip: TimelineItem = {
  ...animatedClip,
  keyframes: undefined,
  transform: { fit: 'contain', sourceCrop: { x: 480, y: 270, width: 960, height: 540 } },
};
const srcApp = appearanceAt(sourceCroppedClip, 0, false, { width: 1920, height: 1080 }, 'contain');
assert.equal(srcApp.foregroundStyle.clipPath, 'inset(270px 480px 270px 480px)');

// 3b. sourceCrop intersects with (static or keyframed) FlexCrop instead of replacing it
const canvas = { width: 1920, height: 1080 };
const both: TimelineItem = {
  ...sourceCroppedClip,
  transform: { ...sourceCroppedClip.transform, crop: { left: 0.4 } },
  keyframes: { cropTop: [{ frame: 0, value: 0 }, { frame: 100, value: 0.5 }] },
};
assert.deepEqual(clipCropAt(both, 0, canvas, 'contain'), { left: 0.4, top: 0.25, right: 0.25, bottom: 0.25 });
assert.equal(clipCropAt(both, 100, canvas, 'contain')?.top, 0.5);
assert.equal(clipCropAt({ ...animatedClip, keyframes: undefined, transform: undefined }, 0, canvas, 'contain'), undefined, 'old clips stay uncropped');

// 3c. The selection outline and safe-zone projection use the same per-clip fit and crop as the render
const portrait = (item: TimelineItem) => ({
  fps: 30, width: 1080, height: 1920, fit: 'contain', items: [item], trackOrder: ['V1'], tracks: { V1: { kind: 'video' } },
}) as unknown as TimelineState;
const outline = (item: TimelineItem, frame: number) => {
  const preview = portrait(item);
  return previewCandidateGeometry(preview, visiblePreviewCandidates(preview, frame)[0]!).baseRect;
};
assert.deepEqual(outline(animatedClip, 0), { x: 0, y: 0, width: 1080, height: 1920 }, 'per-clip cover fills the canvas');
assert.deepEqual(outline(animatedClip, 50), { x: 270, y: 0, width: 810, height: 1920 }, 'outline follows crop keyframes');
assert.deepEqual(projectSourceRectThroughItem({ x: 0, y: 0, w: 1, h: 1 }, portrait(animatedClip), animatedClip, 50), { x: 0.25, y: 0, w: 0.75, h: 1 });

// 3d. edit_item rejects a sourceCrop it cannot map
const updateError = (item: TimelineItem, x: number) => {
  const result = validateGenericUpdate(portrait(item), { itemId: item.id, type: item.kind, transform: { sourceCrop: { x, y: 0, width: 100, height: 100 } } });
  return 'error' in result ? String(result.error) : '';
};
assert.equal(updateError(animatedClip, 0), '');
assert.match(updateError(animatedClip, 1920), /outside the 1920x1080 source/);
assert.match(updateError({ ...animatedClip, width: undefined }, 0), /known source dimensions/);

// 4. track_subject MCP tool dispatches tracking and writes follow keyframes
const overlay: TimelineItem = {
  id: 'txt-1',
  kind: 'text',
  name: 'Label',
  track: 'V2',
  startFrame: 0,
  durationInFrames: 100,
  props: { text: 'Subject' },
};
const state = {
  fps: 30,
  width: 1920,
  height: 1080,
  fit: 'contain',
  items: [animatedClip, overlay],
  tracks: { V1: { kind: 'video' }, V2: { kind: 'video' } },
} as unknown as TimelineState;
const batches: unknown[] = [];
const ctx = {
  getState: () => state,
  getDoc: () => ({ activeTimelineId: 'tl-1', assets: [] }),
  commands: { batch: (actions: unknown[]) => batches.push(...actions) },
} as unknown as AgentContext;

const trackRes = await execTrackingToolWithDeps('track_subject', {
  itemId: 'clip-1',
  targetItemId: 'txt-1',
  region: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 },
  mode: 'follow',
}, ctx, {
  analyze: async () => ({
    points: [
      { frame: 0, x: 0.5, y: 0.5, confidence: 0.95 },
      { frame: 30, x: 0.6, y: 0.55, confidence: 0.92 },
    ],
    averageConfidence: 0.935,
    processedFrames: 2,
    totalFrames: 2,
    videoWidth: 1920,
    videoHeight: 1080,
    stoppedBecauseLost: false,
  }),
}) as { ok: boolean; keyframesApplied: number; targetItemId: string };

assert.equal(trackRes.ok, true);
assert.equal(trackRes.targetItemId, 'txt-1');
assert.equal(trackRes.keyframesApplied, 4);
assert.ok(batches.length > 0);

console.log('crop-fit-tracking verify: all assertions passed');
