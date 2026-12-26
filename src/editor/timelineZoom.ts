export interface TimelineZoomLimits {
  min: number;
  max: number;
}

export const clampTimelineZoom = (
  zoom: number,
  limits: TimelineZoomLimits,
): number => Math.min(limits.max, Math.max(limits.min, zoom));

export const scaleTimelineZoom = (
  zoom: number,
  factor: number,
  limits: TimelineZoomLimits,
): number => clampTimelineZoom(zoom * factor, limits);

export function fitTimelineZoom(
  viewportWidth: number,
  headerWidth: number,
  padding: number,
  totalFrames: number,
  basePixelsPerFrame: number,
  limits: TimelineZoomLimits,
): number | null {
  const usable = viewportWidth - headerWidth - padding;
  if (usable <= 0 || totalFrames <= 0 || basePixelsPerFrame <= 0) return null;
  return clampTimelineZoom(usable / (totalFrames * basePixelsPerFrame), limits);
}

/** A frame held at one viewport x while the zoom changes. */
export interface TimelineZoomAnchor {
  frame: number;
  viewportX: number;
  zoom: number;
}

export const timelineAnchorScrollLeft = (
  anchor: TimelineZoomAnchor,
  headerWidth: number,
  basePixelsPerFrame: number,
): number => Math.max(0, headerWidth + anchor.frame * basePixelsPerFrame * anchor.zoom - anchor.viewportX);

/**
 * Anchor the (fractional) frame under the cursor for a zoom step. `held` is the anchor of a zoom that
 * has not reached the DOM yet, or that just did: measuring from it instead of the scroll position keeps
 * rapid steps from adding up stale layout and pixel rounding.
 */
export function timelineCursorAnchor(
  viewportX: number,
  view: { scrollLeft: number; zoom: number },
  held: TimelineZoomAnchor | null,
  targetZoom: number,
  headerWidth: number,
  basePixelsPerFrame: number,
): TimelineZoomAnchor {
  const scrollLeft = held ? timelineAnchorScrollLeft(held, headerWidth, basePixelsPerFrame) : view.scrollLeft;
  const pixelsPerFrame = basePixelsPerFrame * (held?.zoom ?? view.zoom);
  return { frame: (viewportX + scrollLeft - headerWidth) / pixelsPerFrame, viewportX, zoom: targetZoom };
}

export function timelinePlayheadAnchorX(
  frame: number,
  scrollLeft: number,
  viewportWidth: number,
  headerWidth: number,
  pixelsPerFrame: number,
): number {
  const x = headerWidth + frame * pixelsPerFrame - scrollLeft;
  return x >= headerWidth && x < viewportWidth
    ? x
    : headerWidth + Math.max(0, viewportWidth - headerWidth) / 2;
}

export function defaultTimelineZoom(
  fps: number,
  basePixelsPerFrame: number,
  rulerLabelMinPx: number,
  limits: TimelineZoomLimits,
): number {
  const zoom = rulerLabelMinPx / (12 * Math.max(1, fps) * basePixelsPerFrame);
  return clampTimelineZoom(zoom, limits);
}
