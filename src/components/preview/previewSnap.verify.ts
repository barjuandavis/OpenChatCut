import assert from 'node:assert/strict';
import type { ClipTransform, TimelineItem, TimelineState } from '../../editor/types';
import { effectivePreviewTransform, previewCandidateGeometry, previewEdgeMidpoints, type PreviewCandidate } from './previewTransform';
import { previewSnapThreshold, snapPreviewCrop, snapPreviewMove, snapPreviewScale } from './previewSnap';

const W = 1920;
const H = 1080;
const state = { fps: 30, width: W, height: H, fit: 'contain', selectedId: null, items: [] } as TimelineState;
const clip = (transform: ClipTransform, size = { width: W, height: H }): PreviewCandidate => {
  const item: TimelineItem = {
    id: 'clip', track: 'V1', startFrame: 0, durationInFrames: 90, kind: 'image', name: 'clip', ...size, transform,
  };
  return { item, localFrame: 0, transform: effectivePreviewTransform(item, 0) };
};
const boundsOf = (candidate: PreviewCandidate, patch: ClipTransform) => {
  const { corners } = previewCandidateGeometry(state, { ...candidate, transform: { ...candidate.transform, ...patch } });
  const xs = corners.map(({ x }) => x);
  const ys = corners.map(({ y }) => y);
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
};
const near = (actual: number, expected: number, message?: string, tolerance = 0.01) => (
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? 'position'}: ${actual} vs ${expected}`)
);
const pct = (px: number, size: number) => px / size * 100;

// 8 screen px on a half-size preview is 16 composition px; Snapping off means no threshold at all.
const threshold = previewSnapThreshold(true, W, W / 2);
assert.equal(threshold, 16);
assert.equal(previewSnapThreshold(false, W, W / 2), 0);
assert.equal(previewSnapThreshold(true, W, 0), 0);

// Move. A half-size clip spans 480..1440 x 270..810, so ±480/±270 puts it on the frame edges.
{
  const half = clip({ scale: 0.5 });
  const move = (dx: number, dy: number, limit = threshold) => (
    snapPreviewMove(state, half, { x: pct(dx, W), y: pct(dy, H) }, limit)
  );
  const topLeft = move(-470, -280);
  assert.deepEqual(topLeft.guides, { x: 0, y: 0 }, 'both axes lock at once');
  assert.deepEqual(topLeft.values, { x: -25, y: -25 });
  const bottomRight = move(490, 262);
  assert.deepEqual(bottomRight.guides, { x: W, y: H });
  assert.deepEqual(bottomRight.values, { x: 25, y: 25 });
  assert.deepEqual(move(10, -200).guides, { x: W / 2 }, 'each axis decides on its own');
  assert.equal(move(10, -200).values.y, pct(-200, H), 'the free axis keeps the pointer position');
  assert.deepEqual(move(17, 200).guides, {}, 'outside the threshold');
  const off = move(-470, -280, 0);
  assert.deepEqual(off, { values: { x: pct(-470, W), y: pct(-280, H) }, guides: {} }, 'Snapping off moves freely');
}

// Move snaps the visual box of a rotated clip, not its untransformed frame.
{
  const rotated = clip({ scale: 0.5, rotation: 30 });
  const start = boundsOf(rotated, {});
  const snapped = snapPreviewMove(state, rotated, { x: pct(-start.left + 9, W), y: 20 }, threshold);
  assert.equal(snapped.guides.x, 0);
  near(boundsOf(rotated, snapped.values).left, 0, 'rotated left edge');
}

// Near a frame edge and the center at once, the closer one wins.
{
  const nearlyFull = clip({ scale: 0.99 });
  assert.equal(snapPreviewMove(state, nearlyFull, { x: pct(2, W), y: 0 }, threshold).guides.x, W / 2);
  assert.equal(snapPreviewMove(state, nearlyFull, { x: pct(9, W), y: 0 }, threshold).guides.x, W);
}

// Corner resize keeps the aspect. Corners run top-left, top-right, bottom-right, bottom-left.
{
  const half = clip({ scale: 0.5 });
  const full = snapPreviewScale(state, half, { scale: 0.99, scaleX: 0.99, scaleY: 0.99 }, 2, threshold);
  assert.deepEqual(full.values, { scale: 1, scaleX: 1, scaleY: 1 });
  assert.deepEqual(full.guides, { x: W, y: H }, 'a same-aspect clip meets both frame edges');
  assert.deepEqual(snapPreviewScale(state, half, { scale: 0.99, scaleX: 0.99, scaleY: 0.99 }, 0, threshold).guides, { x: 0, y: 0 });

  const raw = { scale: 0.8, scaleX: 0.8, scaleY: 0.8 };
  assert.deepEqual(snapPreviewScale(state, half, raw, 2, threshold), { values: raw, guides: {} });
  const near1 = { scale: 0.99, scaleX: 0.99, scaleY: 0.99 };
  assert.deepEqual(snapPreviewScale(state, half, near1, 2, 0), { values: near1, guides: {} }, 'Snapping off scales freely');

  const stretched = clip({ x: 10, scaleX: 0.4, scaleY: 0.6 });
  // Right edge = 1152 + 960 * scaleX, so it meets the frame at scaleX 0.8.
  const snapped = snapPreviewScale(state, stretched, { scaleX: 0.796, scaleY: 1.194 }, 2, threshold);
  assert.deepEqual(snapped.guides, { x: W });
  near(boundsOf(stretched, snapped.values).right, W, 'right edge');
  near(snapped.values.scaleY! / snapped.values.scaleX!, 1.5, 'aspect', 1e-9);
}

// The dragged edge can also lock to the frame center.
{
  const left = clip({ x: -40, scale: 0.3 });
  // Right edge = 192 + 960 * scale: the center is at scale 0.8.
  const snapped = snapPreviewScale(state, left, { scale: 0.795, scaleX: 0.795, scaleY: 0.795 }, 1, threshold);
  assert.equal(snapped.guides.x, W / 2);
  near(boundsOf(left, snapped.values).right, W / 2, 'right edge on center');
}

// An edge beside the scale origin must not blow up the scale to travel a few px.
{
  const cropped = clip({ scale: 1, crop: { left: 0.502 } });
  const raw = { scale: 1.3, scaleX: 1.3, scaleY: 1.3 };
  assert.deepEqual(snapPreviewScale(state, cropped, raw, 0, threshold).values, raw);
}

// Edge handles crop: the dragged edge locks to the frame edge or center.
{
  const wide = clip({ scale: 1.2 });
  const edgeAfter = (candidate: PreviewCandidate, crop: ClipTransform['crop'], edge: 'n' | 'e' | 's' | 'w') => (
    previewEdgeMidpoints(previewCandidateGeometry(state, {
      ...candidate, item: { ...candidate.item, transform: { ...candidate.item.transform, crop } },
    }).corners)[edge]
  );
  const right = snapPreviewCrop(state, wide, undefined, { x: W - 10, y: 500 }, 'e', threshold);
  assert.deepEqual(right.guides, { x: W });
  near(edgeAfter(wide, right.crop, 'e').x, W, 'right crop edge', 1.2);
  const top = snapPreviewCrop(state, wide, undefined, { x: 900, y: H / 2 + 9 }, 'n', threshold);
  assert.deepEqual(top.guides, { y: H / 2 });
  near(edgeAfter(wide, top.crop, 'n').y, H / 2, 'top crop edge', 1.2);

  assert.deepEqual(snapPreviewCrop(state, wide, undefined, { x: W - 100, y: 500 }, 'e', threshold).guides, {});
  assert.deepEqual(snapPreviewCrop(state, wide, undefined, { x: W - 10, y: 500 }, 'e', 0).guides, {}, 'Snapping off crops freely');
  assert.deepEqual(snapPreviewCrop(state, clip({ scale: 1.2, rotation: 20 }), undefined, { x: W - 10, y: 500 }, 'e', threshold).guides, {});
  // A quarter turn swaps the axes: the clip's right edge is now its bottom edge on screen.
  assert.deepEqual(
    snapPreviewCrop(state, clip({ scale: 1, rotation: 90 }), undefined, { x: 900, y: H - 10 }, 'e', threshold).guides,
    { y: H },
  );
  // Pillarboxed picture ends 6px inside the frame: it cannot reach the edge, so no guide may claim it did.
  const narrow = clip({}, { width: W - 12, height: H });
  assert.deepEqual(snapPreviewCrop(state, narrow, undefined, { x: W - 4, y: 500 }, 'e', threshold).guides, {});
}

console.log('previewSnap.verify: ok (threshold/move/rotated box/aspect-locked resize/edge crop/snapping off)');
