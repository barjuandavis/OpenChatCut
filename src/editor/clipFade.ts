import { sampleKeyframes } from './keyframes';
import type { AspectFit, FlexCrop, TimelineItem } from './types';
import { compactFlexCrop, flexCropClipPath, hasFlexCrop, normalizedFlexCrop, sourceCropToFlexCrop } from './flexCrop';
import { combineClipMotion, evaluateFocusWindows, resolveClipBorderCss, resolveElevationShadow } from './clipMotion';

/** Fade multiplier at a Sequence-relative frame. */
export function clipFadeFactor(
  frame: number,
  durationInFrames: number,
  fadeInFrames = 0,
  fadeOutFrames = 0,
): number {
  let factor = 1;
  if (fadeInFrames > 0) factor = Math.min(factor, frame / fadeInFrames);
  if (fadeOutFrames > 0) factor = Math.min(factor, (durationInFrames - frame) / fadeOutFrames);
  return Math.max(0, Math.min(1, factor));
}

/** Visual opacity shared by the foreground and any full-canvas companion layer. */
export function clipOpacityAt(item: TimelineItem, frame: number, hidden = false): number {
  const opacityKeyframes = item.keyframes?.opacity;
  const opacity = opacityKeyframes?.length
    ? sampleKeyframes(opacityKeyframes, frame)
    : item.transform?.opacity ?? 1;
  const visibleOpacity = hidden ? 0 : Math.max(0, Math.min(1, opacity));
  return clipFadeFactor(frame, item.durationInFrames, item.fadeInFrames, item.fadeOutFrames) * visibleOpacity;
}

/** Effective canvas crop at an item-local frame: (keyframed or static) FlexCrop
 *  intersected with the source-pixel crop. `fit` is the clip's resolved fit. */
export function clipCropAt(
  item: TimelineItem,
  frame: number,
  canvas: { width: number; height: number },
  fit: AspectFit,
): FlexCrop | undefined {
  const base = normalizedFlexCrop(item.transform?.crop);
  const source = normalizedFlexCrop(item.width && item.height
    ? sourceCropToFlexCrop(item.transform?.sourceCrop, { width: item.width, height: item.height }, canvas, fit)
    : undefined);
  const edge = (prop: 'cropLeft' | 'cropTop' | 'cropRight' | 'cropBottom', fallback: number): number => {
    const keyframes = item.keyframes?.[prop];
    return keyframes?.length ? sampleKeyframes(keyframes, frame) : fallback;
  };
  return compactFlexCrop({
    left: Math.max(edge('cropLeft', base.left), source.left),
    top: Math.max(edge('cropTop', base.top), source.top),
    right: Math.max(edge('cropRight', base.right), source.right),
    bottom: Math.max(edge('cropBottom', base.bottom), source.bottom),
  });
}

export interface ClipAppearance {
  opacity: number;
  borderRadius: number;
  foregroundStyle: import('react').CSSProperties;
}

/** Per-frame clip appearance (opacity/border/transform/crop/filters) shared by
 *  the clip wrapper and the shared-visual video group. */
export function appearanceAt(
  item: import('./types').TimelineItem,
  frame: number,
  hiddenByCaptions: boolean,
  canvas: { width: number; height: number } = { width: 0, height: 0 },
  fit: AspectFit = 'contain',
  fps = 30,
): ClipAppearance {
  const keyframeValue = (prop: import('./types').KeyframeProp): number | undefined => {
    const values = item.keyframes?.[prop];
    return values?.length ? sampleKeyframes(values, frame) : undefined;
  };
  const transform = item.transform;
  const motion = combineClipMotion(item.entrance, item.exit, frame, item.durationInFrames, canvas);
  const focusEv = evaluateFocusWindows(item.focusWindows, frame, fps);
  const totalDxPx = motion.dxPx;
  const totalDyPx = motion.dyPx - focusEv.liftPx;
  const scale = keyframeValue('scale');
  const baseScaleX = keyframeValue('scaleX') ?? transform?.scaleX ?? scale ?? transform?.scale ?? 1;
  const baseScaleY = keyframeValue('scaleY') ?? transform?.scaleY ?? scale ?? transform?.scale ?? 1;
  const scaleX = baseScaleX * motion.scale;
  const scaleY = baseScaleY * motion.scale;
  const xPct = keyframeValue('x') ?? transform?.x ?? 0;
  const yPct = keyframeValue('y') ?? transform?.y ?? 0;
  const rotation = (keyframeValue('rotation') ?? transform?.rotation ?? 0) + motion.rotationDeg;
  const hasScale = scale !== undefined || keyframeValue('scaleX') !== undefined || keyframeValue('scaleY') !== undefined
    || transform?.scale !== undefined || transform?.scaleX !== undefined || transform?.scaleY !== undefined
    || Math.abs(motion.scale - 1) > 1e-6;
  const hasMotionOffset = Math.abs(totalDxPx) > 1e-6 || Math.abs(totalDyPx) > 1e-6 || Math.abs(motion.rotationDeg) > 1e-6;
  const hasTransform = Boolean(transform) || keyframeValue('x') !== undefined || keyframeValue('y') !== undefined
    || keyframeValue('rotation') !== undefined || hasScale || hasMotionOffset;
  const motionTranslate = (Math.abs(totalDxPx) > 1e-6 || Math.abs(totalDyPx) > 1e-6)
    ? ` translate(${totalDxPx.toFixed(2)}px, ${totalDyPx.toFixed(2)}px)`
    : '';
  const cssTransform = hasTransform
    ? `translate(${xPct}%, ${yPct}%)${motionTranslate} rotate(${rotation}deg) scale(${scaleX}, ${scaleY})`
    : undefined;
  const crop = clipCropAt(item, frame, canvas, fit);
  const clipPath = hasFlexCrop(crop) ? flexCropClipPath(crop, canvas.width, canvas.height) : undefined;
  const opacity = clipOpacityAt(item, frame, hiddenByCaptions) * motion.opacity;
  const filters = item.filters;
  const kfBlur = keyframeValue('blur');
  const resolvedBlur = Math.max(0, kfBlur ?? filters?.blur ?? 0);
  const cssFilter = filters || kfBlur !== undefined
    ? `brightness(${filters?.brightness ?? 1}) contrast(${filters?.contrast ?? 1}) saturate(${filters?.saturate ?? 1}) blur(${resolvedBlur}px)`
    : undefined;
  const baseShadow = resolveElevationShadow(transform?.elevation);
  const focusShadow = focusEv.focus > 0 ? resolveElevationShadow(focusEv.elevation) : undefined;
  const boxShadow = focusShadow && baseShadow
    ? `${baseShadow}, ${focusShadow}`
    : (focusShadow ?? baseShadow);
  const border = resolveClipBorderCss(transform?.border);
  const outline = focusEv.focus > 0.05 && focusEv.outlineColor
    ? `${(2 * focusEv.focus).toFixed(2)}px solid ${focusEv.outlineColor}`
    : undefined;
  const borderRadius = Math.max(0, keyframeValue('borderRadius') ?? transform?.borderRadius ?? 0);
  return {
    opacity,
    borderRadius,
    foregroundStyle: {
      transform: cssTransform,
      transformOrigin: transform?.transformOrigin ?? '50% 50%',
      transformBox: 'border-box',
      filter: cssFilter,
      clipPath,
      ...(boxShadow ? { boxShadow } : {}),
      ...(border ? { border, boxSizing: 'border-box' as const } : {}),
      ...(outline ? { outline, outlineOffset: '-2px' } : {}),
      ...(borderRadius && (boxShadow || border || outline) ? { borderRadius } : {}),
    },
  };
}
