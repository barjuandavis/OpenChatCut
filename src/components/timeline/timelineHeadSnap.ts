// Snapping for the timeline's two heads: the playhead while the ruler is scrubbed,
// and the passive hover guide. Both reuse the editor snap registry (editor/snap.ts).
import { findClosestSnapPoint, snapDraggedEdges, type SnapHold, type SnapPoint } from '../../editor/snap';
import { SNAP_PX } from './timelineUtil';

/** Tighter than the drag radius. The registry's 1.5x weight still applies to frame 0. */
export const HOVER_SNAP_PX = 4;
/** At or above this smoothed speed the pointer is travelling, not aiming. */
export const HOVER_CALM_PX_PER_S = 300;
/** No pointer report for this long means the pointer is at rest; a browser sends nothing to say so. */
export const HOVER_SETTLE_MS = 100;
const SPEED_SMOOTHING_MS = 50;

export interface PointerSpeed { x: number; time: number; pxPerSecond: number }

/** Time-based moving average, so 60 Hz and 1000 Hz mice settle alike. The first sample has no speed yet: not calm. */
export function trackPointerSpeed(previous: PointerSpeed | null, x: number, time: number): PointerSpeed {
  if (!previous) return { x, time, pxPerSecond: Infinity };
  const elapsed = time - previous.time;
  if (elapsed <= 0) return previous; // same timestamp: the next sample covers this distance
  const current = Math.abs(x - previous.x) / elapsed * 1000;
  if (previous.pxPerSecond === Infinity) return { x, time, pxPerSecond: current };
  const keep = Math.exp(-elapsed / SPEED_SMOOTHING_MS);
  return { x, time, pxPerSecond: previous.pxPerSecond * keep + current * (1 - keep) };
}

/**
 * Frame the hover guide locks onto, or null. Stateless on purpose: leaving the radius always
 * releases. The playhead is no target either: that would fight nudging it by clicking beside it.
 */
export function snapHoverFrame(
  frame: number,
  pxPerSecond: number,
  points: SnapPoint[],
  pixelsPerFrame: number,
): number | null {
  if (!(pxPerSecond < HOVER_CALM_PX_PER_S)) return null;
  return findClosestSnapPoint(points, frame, HOVER_SNAP_PX / pixelsPerFrame)?.frame ?? null;
}

/** The scrubbed playhead is a dragged zero-length edge, so it gets the clip drag's radius and sticky release. */
export function snapScrubFrame(
  frame: number,
  points: SnapPoint[],
  pixelsPerFrame: number,
  hold: SnapHold | null,
): { snapAt: number | null; hold: SnapHold | null } {
  return snapDraggedEdges({
    mode: 'trim-left', baseStart: 0, baseDuration: 0, rawDelta: frame,
    points, thresholdFrames: SNAP_PX / pixelsPerFrame, hold,
  });
}
