import type { ClipCaptionAnchor, ClipFilters, ClipFocusWindow, ClipMotionPreset, ClipTransform } from '../../editor/types';
import { FLEX_CROP_EDGES, flexCropAxisSize, flexCropPxToFraction, type FlexCropEdge } from '../../editor/flexCrop';
import { CLIP_MOTION_PRESET_TYPES, isValidMotionPresetType } from '../../editor/clipMotion';

const finiteNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

export const clampNum = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export function parseFiltersArg(raw: unknown): { filters?: ClipFilters; error?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'filters must be an object {brightness?,contrast?,saturate?,blur?}' };
  }
  const src = raw as Record<string, unknown>;
  const out: ClipFilters = {};
  for (const key of ['brightness', 'contrast', 'saturate', 'blur'] as const) {
    if (src[key] === undefined) continue;
    const n = finiteNum(src[key]);
    if (n === undefined) return { error: `filters.${key} must be a finite number` };
    if (key === 'blur') {
      if (n < 0 || n > 30) return { error: 'filters.blur must be 0..30 (px)' };
      out.blur = Math.round(n * 10) / 10;
    } else {
      if (n < 0 || n > 2) return { error: `filters.${key} must be 0..2 (1 = normal)` };
      out[key] = Math.round(n * 1000) / 1000;
    }
  }
  if (!Object.keys(out).length) return { error: 'filters needs at least one of brightness/contrast/saturate/blur' };
  return { filters: out };
}

const CROP_EDGES = FLEX_CROP_EDGES;

const FLEX_CROP_KEYS = ['crop', 'flexCrop', 'flexcrop', 'flex_crop'] as const;

function flexCropRaw(src: Record<string, unknown>): { raw?: unknown; error?: string } {
  const present = FLEX_CROP_KEYS.filter((key) => src[key] !== undefined);
  if (present.length > 1) {
    return { error: 'flex crop: send only transform.crop or transform.flexCrop, not both' };
  }
  if (!present.length) return {};
  return { raw: src[present[0]!] };
}

function parseCropArg(
  raw: unknown,
  canvas: { width: number; height: number },
): { crop?: ClipTransform['crop']; clear?: true; error?: string } {
  if (raw === null) return { clear: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'flex crop must be null (clear) or {left?,right?,top?,bottom?} in composition pixels (transform.crop / transform.flexCrop)' };
  }
  const width = canvas.width;
  const height = canvas.height;
  if (!(width > 0) || !(height > 0)) {
    return { error: 'flex crop needs a positive canvas size' };
  }
  const src = raw as Record<string, unknown>;
  const unknown = Object.keys(src).filter((key) => !CROP_EDGES.includes(key as FlexCropEdge));
  if (unknown.length) return { error: `flex crop unknown field: ${unknown.join(', ')}` };
  const crop: NonNullable<ClipTransform['crop']> = {};
  for (const edge of CROP_EDGES) {
    if (src[edge] === undefined) continue;
    const n = finiteNum(src[edge]);
    const axis = flexCropAxisSize(edge, width, height);
    if (n === undefined || n < 0 || n > axis) {
      return { error: `flex crop ${edge} must be 0..${axis} (composition px)` };
    }
    crop[edge] = flexCropPxToFraction(n, axis);
  }
  if (!Object.keys(crop).length) {
    return { error: 'flex crop needs at least one of left/right/top/bottom, or null to clear' };
  }
  return { crop };
}

function parseSourceCropArg(
  raw: unknown,
): { sourceCrop?: ClipTransform['sourceCrop']; clear?: true; error?: string } {
  if (raw === null) return { clear: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'transform.sourceCrop must be null (clear) or {x,y,width,height} in source pixels' };
  }
  const src = raw as Record<string, unknown>;
  const x = finiteNum(src.x);
  const y = finiteNum(src.y);
  const width = finiteNum(src.width);
  const height = finiteNum(src.height);
  if (x === undefined || x < 0 || y === undefined || y < 0) {
    return { error: 'transform.sourceCrop x and y must be finite numbers ≥ 0 (source px)' };
  }
  if (width === undefined || width <= 0 || height === undefined || height <= 0) {
    return { error: 'transform.sourceCrop width and height must be finite numbers > 0 (source px)' };
  }
  return {
    sourceCrop: {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    },
  };
}

export function parseTransformArg(
  raw: unknown,
  canvas: { width: number; height: number } = { width: 0, height: 0 },
): {
  transform?: ClipTransform;
  cropClear?: boolean;
  sourceCropClear?: boolean;
  error?: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'transform must be an object {scale?,scaleX?,scaleY?,x?,y?,rotation?,opacity?,borderRadius?,fit?,crop?|flexCrop?,sourceCrop?}' };
  }
  const src = raw as Record<string, unknown>;
  const out: ClipTransform = {};
  let cropClear = false;
  let sourceCropClear = false;
  const cropField = flexCropRaw(src);
  if (cropField.error) return { error: cropField.error };
  if (src.scale !== undefined) {
    const n = finiteNum(src.scale);
    if (n === undefined || n < 0.05 || n > 16) return { error: 'transform.scale must be 0.05..16 (1 = 100%)' };
    out.scale = Math.round(n * 1000) / 1000;
  }
  for (const key of ['scaleX', 'scaleY'] as const) {
    if (src[key] === undefined) continue;
    const n = finiteNum(src[key]);
    if (n === undefined || n < 0.05 || n > 16) return { error: `transform.${key} must be 0.05..16 (1 = 100%)` };
    out[key] = Math.round(n * 1000) / 1000;
  }
  if (src.x !== undefined) {
    const n = finiteNum(src.x);
    if (n === undefined || n < -400 || n > 400) return { error: 'transform.x must be -400..400 (% of canvas width)' };
    out.x = Math.round(n * 100) / 100;
  }
  if (src.y !== undefined) {
    const n = finiteNum(src.y);
    if (n === undefined || n < -400 || n > 400) return { error: 'transform.y must be -400..400 (% of canvas height)' };
    out.y = Math.round(n * 100) / 100;
  }
  if (src.rotation !== undefined) {
    const n = finiteNum(src.rotation);
    if (n === undefined) return { error: 'transform.rotation must be a finite number (degrees)' };
    out.rotation = Math.round(n * 100) / 100;
  }
  if (src.opacity !== undefined) {
    const n = finiteNum(src.opacity);
    if (n === undefined || n < 0 || n > 1) return { error: 'transform.opacity must be 0..1' };
    out.opacity = Math.round(n * 1000) / 1000;
  }
  if (src.borderRadius !== undefined) {
    const n = finiteNum(src.borderRadius);
    if (n === undefined || n < 0) return { error: 'transform.borderRadius must be ≥ 0 (composition px)' };
    out.borderRadius = Math.round(n * 10) / 10;
  }
  if (src.transformOrigin !== undefined) {
    if (typeof src.transformOrigin !== 'string' || !src.transformOrigin.trim()) {
      return { error: 'transform.transformOrigin must be a non-empty CSS origin string (e.g. "50% 50%", "0% 100%")' };
    }
    out.transformOrigin = src.transformOrigin.trim();
  }
  if (src.elevation !== undefined) {
    if (src.elevation === null || src.elevation === '' || src.elevation === 'none') {
      out.elevation = 'none';
    } else if (typeof src.elevation === 'string') {
      out.elevation = src.elevation.trim();
    } else {
      return { error: 'transform.elevation must be "none" | "card" | "board" | "lift" or a CSS box-shadow string' };
    }
  }
  if (src.border !== undefined) {
    if (src.border === null) {
      out.border = { width: 0, color: 'transparent' };
    } else if (typeof src.border === 'object' && !Array.isArray(src.border)) {
      const b = src.border as Record<string, unknown>;
      const w = finiteNum(b.width);
      if (w === undefined || w < 0 || w > 64) {
        return { error: 'transform.border.width must be a finite number in 0..64 (px)' };
      }
      const color = typeof b.color === 'string' && b.color.trim() ? b.color.trim() : '#DCE3EF';
      out.border = { width: Math.round(w * 10) / 10, color };
    } else {
      return { error: 'transform.border must be null or {width: number, color: string}' };
    }
  }
  if (src.fit !== undefined) {
    if (src.fit !== 'contain' && src.fit !== 'cover') {
      return { error: 'transform.fit must be "contain" or "cover"' };
    }
    out.fit = src.fit;
  }
  if (cropField.raw !== undefined) {
    const parsed = parseCropArg(cropField.raw, canvas);
    if (parsed.error) return { error: parsed.error };
    if (parsed.clear) cropClear = true;
    else out.crop = parsed.crop;
  }
  if (src.sourceCrop !== undefined) {
    const parsed = parseSourceCropArg(src.sourceCrop);
    if (parsed.error) return { error: parsed.error };
    if (parsed.clear) sourceCropClear = true;
    else out.sourceCrop = parsed.sourceCrop;
  }
  if (!Object.keys(out).length && !cropClear && !sourceCropClear) {
    return { error: 'transform needs at least one of scale/scaleX/scaleY/x/y/rotation/transformOrigin/opacity/borderRadius/elevation/border/fit/crop/flexCrop/sourceCrop' };
  }
  return { transform: out, cropClear, sourceCropClear };
}

export function parseMotionPresetArg(
  raw: unknown,
  field: 'entrance' | 'exit',
): { preset?: ClipMotionPreset | null; error?: string } {
  if (raw === null) return { preset: null };
  if (typeof raw === 'string') {
    if (raw === 'none' || raw === '') return { preset: null };
    if (!isValidMotionPresetType(raw)) {
      return { error: `${field} must be null or one of ${CLIP_MOTION_PRESET_TYPES.join('/')}` };
    }
    return { preset: { type: raw } };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `${field} must be null, a preset name, or {type, durationFrames?, distancePx?, overshoot?}` };
  }
  const src = raw as Record<string, unknown>;
  if (!isValidMotionPresetType(src.type)) {
    return { error: `${field}.type must be one of ${CLIP_MOTION_PRESET_TYPES.join('/')}` };
  }
  const preset: ClipMotionPreset = { type: src.type };
  if (src.durationFrames !== undefined) {
    const n = finiteNum(src.durationFrames);
    if (n === undefined || n < 1 || n > 600) {
      return { error: `${field}.durationFrames must be a finite number in 1..600` };
    }
    preset.durationFrames = Math.round(n);
  }
  if (src.distancePx !== undefined) {
    const n = finiteNum(src.distancePx);
    if (n === undefined || n < -2000 || n > 2000) {
      return { error: `${field}.distancePx must be a finite number in -2000..2000` };
    }
    preset.distancePx = Math.round(n * 10) / 10;
  }
  if (src.overshoot !== undefined) {
    const n = finiteNum(src.overshoot);
    if (n === undefined || n < 0 || n > 4) {
      return { error: `${field}.overshoot must be a finite number in 0..4` };
    }
    preset.overshoot = Math.round(n * 100) / 100;
  }
  return { preset };
}

export function parseFocusWindowsArg(
  raw: unknown,
): { focusWindows?: ClipFocusWindow[] | null; error?: string } {
  if (raw === null) return { focusWindows: null };
  if (!Array.isArray(raw)) {
    return { error: 'focusWindows must be null or an array of {startFrame, endFrame, liftPx?, outlineColor?, elevation?}' };
  }
  const out: ClipFocusWindow[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { error: `focusWindows[${i}] must be an object` };
    }
    const e = entry as Record<string, unknown>;
    const startFrame = finiteNum(e.startFrame);
    const endFrame = finiteNum(e.endFrame);
    if (startFrame === undefined || startFrame < 0) {
      return { error: `focusWindows[${i}].startFrame must be a finite number ≥ 0` };
    }
    if (endFrame === undefined || endFrame <= startFrame) {
      return { error: `focusWindows[${i}].endFrame must be > startFrame` };
    }
    const win: ClipFocusWindow = {
      startFrame: Math.round(startFrame),
      endFrame: Math.round(endFrame),
    };
    if (e.liftPx !== undefined) {
      const liftPx = finiteNum(e.liftPx);
      if (liftPx === undefined || liftPx < -200 || liftPx > 200) {
        return { error: `focusWindows[${i}].liftPx must be a finite number in -200..200` };
      }
      win.liftPx = Math.round(liftPx * 10) / 10;
    }
    if (e.outlineColor !== undefined) {
      if (typeof e.outlineColor !== 'string' || !e.outlineColor.trim()) {
        return { error: `focusWindows[${i}].outlineColor must be a non-empty color string` };
      }
      win.outlineColor = e.outlineColor.trim();
    }
    if (e.elevation !== undefined) {
      if (typeof e.elevation !== 'string' || !e.elevation.trim()) {
        return { error: `focusWindows[${i}].elevation must be a string ("none"|"card"|"board"|"lift" or CSS box-shadow)` };
      }
      win.elevation = e.elevation.trim();
    }
    out.push(win);
  }
  return { focusWindows: out };
}

export function parseAnchorArg(
  raw: unknown,
): { anchor?: ClipCaptionAnchor | null; error?: string } {
  if (raw === null) return { anchor: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'anchor must be null or {captionTrackId?, phrase?, cueIndex?, offsetFrames?}' };
  }
  const src = raw as Record<string, unknown>;
  const anchor: ClipCaptionAnchor = {};
  if (src.captionTrackId !== undefined) {
    if (typeof src.captionTrackId !== 'string' || !src.captionTrackId.trim()) {
      return { error: 'anchor.captionTrackId must be a non-empty string' };
    }
    anchor.captionTrackId = src.captionTrackId.trim();
  }
  if (src.phrase !== undefined) {
    if (typeof src.phrase !== 'string' || !src.phrase.trim()) {
      return { error: 'anchor.phrase must be a non-empty string' };
    }
    anchor.phrase = src.phrase.trim();
  }
  if (src.cueIndex !== undefined) {
    const idx = finiteNum(src.cueIndex);
    if (idx === undefined || idx < 0) return { error: 'anchor.cueIndex must be a finite number ≥ 0' };
    anchor.cueIndex = Math.round(idx);
  }
  if (src.offsetFrames !== undefined) {
    const off = finiteNum(src.offsetFrames);
    if (off === undefined) return { error: 'anchor.offsetFrames must be a finite number' };
    anchor.offsetFrames = Math.round(off);
  }
  if (anchor.phrase === undefined && anchor.cueIndex === undefined) {
    return { error: 'anchor requires either phrase or cueIndex' };
  }
  return { anchor };
}
