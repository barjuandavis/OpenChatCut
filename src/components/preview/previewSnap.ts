// Frame snapping for the preview canvas: a dragged or resized clip locks onto the canvas edges and
// center. Pure geometry in composition pixels; a threshold of 0 turns snapping off.
import { coerceKeyframeValue } from '../../editor/keyframeRegistry';
import type { ClipTransform, FlexCrop, TimelineState } from '../../editor/types';
import {
  edgeCropPreviewTransform,
  previewCandidateGeometry,
  previewEdgeMidpoints,
  uniformScaleAxesPreviewTransform,
  type PreviewCandidate,
  type PreviewPoint,
  type PreviewScaleEdge,
} from './previewTransform';

/** How close (screen px) an edge must come to a guide before it locks on. */
export const PREVIEW_SNAP_PX = 8;

/** Composition-space position of each guide the clip is locked to. */
export interface PreviewSnapGuides { x?: number; y?: number }

type Axis = 'x' | 'y';
type ScaleValues = Pick<ClipTransform, 'scale' | 'scaleX' | 'scaleY'>;

/** Screen threshold in composition px at the current preview size. */
export const previewSnapThreshold = (enabled: boolean, canvasWidth: number, displayWidth: number): number => (
  enabled && displayWidth > 0 ? PREVIEW_SNAP_PX * canvasWidth / displayWidth : 0
);

/** Closest [position, guide] pair. The first pair wins a tie, so guides do not flicker on float noise. */
function closest(pairs: ReadonlyArray<readonly [number, number]>, threshold: number): { delta: number; guide: number } | null {
  let best: { delta: number; guide: number } | null = null;
  for (const [position, guide] of pairs) {
    const delta = guide - position;
    if (Math.abs(delta) < (best ? Math.abs(best.delta) - 1e-6 : threshold)) best = { delta, guide };
  }
  return best;
}

const closestGuide = (position: number, size: number, threshold: number) => (
  closest([[position, size / 2], [position, 0], [position, size]], threshold)
);

const canvasSize = (state: TimelineState, axis: Axis): number => (axis === 'x' ? state.width : state.height);

/** Move: the visual bounding box locks left/center/right and top/center/bottom, each axis on its own. */
export function snapPreviewMove(
  state: TimelineState,
  start: PreviewCandidate,
  moved: Pick<ClipTransform, 'x' | 'y'>,
  threshold: number,
): { values: Pick<ClipTransform, 'x' | 'y'>; guides: PreviewSnapGuides } {
  const values = { x: moved.x ?? start.transform.x, y: moved.y ?? start.transform.y };
  const guides: PreviewSnapGuides = {};
  const { corners } = previewCandidateGeometry(state, { ...start, transform: { ...start.transform, ...values } });
  for (const axis of ['x', 'y'] as const) {
    const size = canvasSize(state, axis);
    const min = Math.min(...corners.map((point) => point[axis]));
    const max = Math.max(...corners.map((point) => point[axis]));
    const hit = closest([[(min + max) / 2, size / 2], [min, 0], [max, size]], threshold);
    if (!hit) continue;
    const next = Math.round((values[axis] + hit.delta / size * 100) * 1e6) / 1e6;
    if (coerceKeyframeValue(axis, next) !== next) continue;
    values[axis] = next;
    guides[axis] = hit.guide;
  }
  return { values, guides };
}

/**
 * Corner resize: the bounding-box edges on the dragged corner's side lock to the frame. Both axes share
 * one factor (the aspect is locked), so the closest axis decides and the other only reports a guide
 * when it lands on one too.
 */
export function snapPreviewScale(
  state: TimelineState,
  start: PreviewCandidate,
  scaled: ScaleValues,
  corner: number,
  threshold: number,
): { values: ScaleValues; guides: PreviewSnapGuides } {
  const { transform } = start;
  const { corners } = previewCandidateGeometry(state, start);
  const dragged = corners[corner];
  if (!dragged) return { values: scaled, guides: {} };
  const factor = (scaled.scaleX ?? transform.scaleX) / transform.scaleX;
  // Clips scale around the canvas center plus their own offset.
  const origin = {
    x: state.width / 2 + transform.x / 100 * state.width,
    y: state.height / 2 + transform.y / 100 * state.height,
  };
  const reach = Math.hypot(dragged.x - origin.x, dragged.y - origin.y);
  const lever = (axis: Axis): number => {
    const values = corners.map((point) => point[axis]);
    const min = Math.min(...values);
    const max = Math.max(...values);
    return (dragged[axis] < (min + max) / 2 ? min : max) - origin[axis];
  };
  let best: { distance: number; factor: number } | null = null;
  for (const axis of ['x', 'y'] as const) {
    const hit = closestGuide(origin[axis] + lever(axis) * factor, canvasSize(state, axis), best?.distance ?? threshold);
    if (!hit) continue;
    const next = (hit.guide - origin[axis]) / lever(axis);
    // An edge level with the scale origin needs a huge scale change to move a few px: do not jump there.
    if (!(next > 0 && Math.abs(next - factor) * reach < threshold * 3)) continue;
    best = { distance: Math.abs(hit.delta), factor: next };
  }
  if (!best) return { values: scaled, guides: {} };
  const values = uniformScaleAxesPreviewTransform(transform, { x: 0, y: 0 }, { x: 1, y: 0 }, { x: best.factor, y: 0 });
  const clamped = Math.abs((values.scaleX ?? 0) - transform.scaleX * best.factor) > 1e-9
    || Math.abs((values.scaleY ?? 0) - transform.scaleY * best.factor) > 1e-9;
  if (clamped) return { values: scaled, guides: {} };
  const guides: PreviewSnapGuides = {};
  for (const axis of ['x', 'y'] as const) {
    const landed = closestGuide(origin[axis] + lever(axis) * best.factor, canvasSize(state, axis), 0.5);
    if (landed) guides[axis] = landed.guide;
  }
  return { values, guides };
}

/** Edge resize (crop): the dragged edge locks to the frame. A tilted edge cannot line up, so it stays free. */
export function snapPreviewCrop(
  state: TimelineState,
  start: PreviewCandidate,
  startCrop: FlexCrop | undefined,
  pointer: PreviewPoint,
  edge: PreviewScaleEdge,
  threshold: number,
): { crop: FlexCrop | undefined; guides: PreviewSnapGuides } {
  const { item, transform } = start;
  const cropAt = (point: PreviewPoint) => edgeCropPreviewTransform(state, transform, startCrop, point, edge).crop;
  const free = { crop: cropAt(pointer), guides: {} };
  const quarterTurns = Math.round(transform.rotation / 90);
  if (Math.abs(transform.rotation - quarterTurns * 90) > 0.01) return free;
  const axis: Axis = (edge === 'e' || edge === 'w') === (quarterTurns % 2 === 0) ? 'x' : 'y';
  const edgePosition = (crop: FlexCrop | undefined): number => previewEdgeMidpoints(previewCandidateGeometry(
    state, { ...start, item: { ...item, transform: { ...item.transform, crop } } },
  ).corners)[edge][axis];
  const hit = closestGuide(edgePosition(free.crop), canvasSize(state, axis), threshold);
  if (!hit) return free;
  const crop = cropAt({ ...pointer, [axis]: hit.guide });
  // The picture may end before the guide; crops are whole layer pixels, so allow one scaled pixel.
  const reached = Math.abs(edgePosition(crop) - hit.guide) <= Math.max(1, transform.scaleX, transform.scaleY);
  return reached ? { crop, guides: { [axis]: hit.guide } } : free;
}
