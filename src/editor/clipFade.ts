import { sampleKeyframes } from './keyframes';
import type { AspectFit, FlexCrop, TimelineItem } from './types';
import { compactFlexCrop, flexCropClipPath, hasFlexCrop, sourceCropToFlexCrop } from './flexCrop';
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
  const resolvedFit: AspectFit = transform?.fit ?? fit;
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
  const sourceFlexCrop = transform?.sourceCrop && item.width && item.height
    ? sourceCropToFlexCrop(transform.sourceCrop, { width: item.width, height: item.height }, canvas, resolvedFit)
    : undefined;
  const baseCrop = sourceFlexCrop ?? transform?.crop;
  const kfLeft = keyframeValue('cropLeft');
  const kfTop = keyframeValue('cropTop');
  const kfRight = keyframeValue('cropRight');
  const kfBottom = keyframeValue('cropBottom');
  const crop: FlexCrop | undefined = (kfLeft !== undefined || kfTop !== undefined || kfRight !== undefined || kfBottom !== undefined)
    ? compactFlexCrop({
      left: kfLeft ?? baseCrop?.left ?? 0,
      top: kfTop ?? baseCrop?.top ?? 0,
      right: kfRight ?? baseCrop?.right ?? 0,
      bottom: kfBottom ?? baseCrop?.bottom ?? 0,
    })
    : baseCrop;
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
