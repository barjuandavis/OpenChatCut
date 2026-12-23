import { easeProgress } from './keyframes';
import type { ClipBorder, ClipElevation, ClipFocusWindow, ClipMotionPreset, ClipMotionPresetType } from './clipTypes';

export const CLIP_MOTION_PRESET_TYPES: readonly ClipMotionPresetType[] = [
  'fade', 'rise', 'land', 'drop', 'letter', 'stage', 'stamp', 'result', 'pop',
];

export const CLIP_MOTION_PRESET_LABELS: Record<ClipMotionPresetType, string> = {
  fade: 'Fade',
  rise: 'Rise',
  land: 'Land',
  drop: 'Drop',
  letter: 'Letter',
  stage: 'Stage',
  stamp: 'Stamp',
  result: 'Result',
  pop: 'Pop',
};

/** Default preset durations in frames at 30fps (matching film-kit motion score). */
export const DEFAULT_MOTION_DURATION_FRAMES: Record<ClipMotionPresetType, number> = {
  fade: 8,
  rise: 15,
  land: 27,
  drop: 21,
  letter: 21,
  stage: 18,
  stamp: 15,
  result: 21,
  pop: 12,
};

/** Layered soft shadows matching film-kit depth tokens (ink rgb(14,26,61)). */
export const ELEVATION_SHADOWS: Record<'none' | 'card' | 'board' | 'lift', string | undefined> = {
  none: undefined,
  card: '0 2px 4px 0 rgba(14, 26, 61, 0.06), 0 16px 48px -24px rgba(14, 26, 61, 0.18)',
  board: '0 36px 80px -44px rgba(14, 26, 61, 0.45)',
  lift: '0 24px 56px -28px rgba(14, 26, 61, 0.32)',
};

export function resolveElevationShadow(elevation: ClipElevation | undefined): string | undefined {
  if (!elevation || elevation === 'none') return undefined;
  if (elevation === 'card') return ELEVATION_SHADOWS.card;
  if (elevation === 'board') return ELEVATION_SHADOWS.board;
  if (elevation === 'lift') return ELEVATION_SHADOWS.lift;
  const trimmed = elevation.trim();
  return trimmed || undefined;
}

export function resolveClipBorderCss(border: ClipBorder | undefined): string | undefined {
  if (!border || !Number.isFinite(border.width) || border.width <= 0) return undefined;
  const color = typeof border.color === 'string' && border.color.trim() ? border.color.trim() : '#DCE3EF';
  return `${border.width}px solid ${color}`;
}

export interface MotionEvaluation {
  dxPx: number;
  dyPx: number;
  scale: number;
  rotationDeg: number;
  opacity: number;
}

const IDENTITY_MOTION: MotionEvaluation = {
  dxPx: 0,
  dyPx: 0,
  scale: 1,
  rotationDeg: 0,
  opacity: 1,
};

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

export function isValidMotionPresetType(value: unknown): value is ClipMotionPresetType {
  return typeof value === 'string' && (CLIP_MOTION_PRESET_TYPES as readonly string[]).includes(value);
}

/**
 * Evaluate a clip entrance or exit preset at progress `p` in [0, 1]
 * where 0 = fully off-stage and 1 = fully settled on-stage.
 */
export function evaluateMotionPreset(
  preset: ClipMotionPreset | undefined,
  rawProgress: number,
  canvas: { width: number; height: number } = { width: 1920, height: 1080 },
): MotionEvaluation {
  if (!preset) return IDENTITY_MOTION;
  const p = clamp01(rawProgress);
  if (p >= 1) return IDENTITY_MOTION;
  const dist = preset.distancePx;
  const over = preset.overshoot ?? 1;

  switch (preset.type) {
    case 'fade': {
      const k = easeProgress(p, 'editorial');
      return { dxPx: 0, dyPx: 0, scale: 1, rotationDeg: 0, opacity: clamp01(k) };
    }
    case 'rise': {
      const k = easeProgress(p, 'editorial');
      const dy = dist ?? 24;
      return { dxPx: 0, dyPx: lerp(dy, 0, k), scale: 1, rotationDeg: 0, opacity: clamp01(k) };
    }
    case 'result': {
      const k = easeProgress(p, 'snappy');
      const dy = dist ?? 44;
      return { dxPx: 0, dyPx: lerp(dy, 0, k), scale: 1, rotationDeg: 0, opacity: clamp01(k) };
    }
    case 'stage': {
      const k = easeProgress(p, 'editorial');
      return { dxPx: 0, dyPx: 0, scale: lerp(0.97, 1, k), rotationDeg: 0, opacity: clamp01(k) };
    }
    case 'letter': {
      const k = easeProgress(p, 'overshoot');
      const w = canvas.width > 0 ? canvas.width : 1920;
      const h = canvas.height > 0 ? canvas.height : 1080;
      const dx0 = dist !== undefined ? -dist : -0.04 * w;
      const dy0 = dist !== undefined ? dist : 0.07 * h;
      return {
        dxPx: lerp(dx0, 0, k),
        dyPx: lerp(dy0, 0, k),
        scale: lerp(0.93, 1, k),
        rotationDeg: lerp(-5, 0, k),
        opacity: clamp01(easeProgress(p, 'editorial')),
      };
    }
    case 'stamp': {
      const k = easeProgress(p, 'spring');
      const startScale = 1 + 1.2 * over;
      return {
        dxPx: 0,
        dyPx: 0,
        scale: Math.max(0.1, lerp(startScale, 1, k)),
        rotationDeg: lerp(-14, 0, k),
        opacity: clamp01(easeProgress(Math.min(1, p * 2), 'editorial')),
      };
    }
    case 'pop': {
      const k = easeProgress(p, 'spring');
      const startScale = Math.max(0.1, 1 - 0.28 * over);
      return {
        dxPx: 0,
        dyPx: 0,
        scale: Math.max(0.05, lerp(startScale, 1, k)),
        rotationDeg: 0,
        opacity: clamp01(easeProgress(Math.min(1, p * 2), 'editorial')),
      };
    }
    case 'land': {
      const dy0 = dist ?? 44;
      const midDy = -6 * over;
      const midScale = 1 + 0.01 * over;
      if (p <= 0.6) {
        const k = easeProgress(p / 0.6, 'editorial');
        return {
          dxPx: 0,
          dyPx: lerp(dy0, midDy, k),
          scale: lerp(0.96, midScale, k),
          rotationDeg: 0,
          opacity: clamp01(k),
        };
      }
      const k = easeProgress((p - 0.6) / 0.4, 'editorial');
      return {
        dxPx: 0,
        dyPx: lerp(midDy, 0, k),
        scale: lerp(midScale, 1, k),
        rotationDeg: 0,
        opacity: 1,
      };
    }
    case 'drop': {
      const dy0 = dist !== undefined ? -Math.abs(dist) : -52;
      const midDy = 6 * over;
      const midScale = 1 + 0.15 * over;
      if (p <= 0.6) {
        const k = easeProgress(p / 0.6, 'editorial');
        return {
          dxPx: 0,
          dyPx: lerp(dy0, midDy, k),
          scale: lerp(0.4, midScale, k),
          rotationDeg: 0,
          opacity: clamp01(k),
        };
      }
      const k = easeProgress((p - 0.6) / 0.4, 'editorial');
      return {
        dxPx: 0,
        dyPx: lerp(midDy, 0, k),
        scale: lerp(midScale, 1, k),
        rotationDeg: 0,
        opacity: 1,
      };
    }
  }
}

export function combineClipMotion(
  entrance: ClipMotionPreset | undefined,
  exit: ClipMotionPreset | undefined,
  frame: number,
  durationInFrames: number,
  canvas: { width: number; height: number },
): MotionEvaluation {
  let dxPx = 0;
  let dyPx = 0;
  let scale = 1;
  let rotationDeg = 0;
  let opacity = 1;

  if (entrance) {
    const dur = Math.max(1, Math.min(durationInFrames, entrance.durationFrames ?? DEFAULT_MOTION_DURATION_FRAMES[entrance.type]));
    const p = clamp01(frame / dur);
    if (p < 1) {
      const ev = evaluateMotionPreset(entrance, p, canvas);
      dxPx += ev.dxPx;
      dyPx += ev.dyPx;
      scale *= ev.scale;
      rotationDeg += ev.rotationDeg;
      opacity *= ev.opacity;
    }
  }

  if (exit) {
    const dur = Math.max(1, Math.min(durationInFrames, exit.durationFrames ?? DEFAULT_MOTION_DURATION_FRAMES[exit.type]));
    const framesRemaining = durationInFrames - frame;
    if (framesRemaining < dur) {
      const p = clamp01(framesRemaining / dur);
      const ev = evaluateMotionPreset(exit, p, canvas);
      dxPx += ev.dxPx;
      dyPx += ev.dyPx;
      scale *= ev.scale;
      rotationDeg += ev.rotationDeg;
      opacity *= ev.opacity;
    }
  }

  return { dxPx, dyPx, scale, rotationDeg, opacity };
}

export interface FocusWindowEvaluation {
  focus: number;
  liftPx: number;
  outlineColor?: string;
  elevation?: ClipElevation;
}

/**
 * Evaluate intra-clip focus windows at an item-local frame.
 * Eases in and out over 250ms (~8 frames at 30fps) with the editorial curve.
 */
export function evaluateFocusWindows(
  windows: readonly ClipFocusWindow[] | undefined,
  frame: number,
  fps = 30,
): FocusWindowEvaluation {
  if (!windows?.length) return { focus: 0, liftPx: 0 };
  const easeFrames = Math.max(1, Math.round(0.25 * (fps > 0 ? fps : 30)));
  let bestFocus = 0;
  let bestWin: ClipFocusWindow | null = null;
  for (const w of windows) {
    if (w.endFrame <= w.startFrame) continue;
    if (frame < w.startFrame || frame > w.endFrame + easeFrames) continue;
    let f = 0;
    if (frame <= w.endFrame) {
      f = easeProgress((frame - w.startFrame) / easeFrames, 'editorial');
    } else {
      f = 1 - easeProgress((frame - w.endFrame) / easeFrames, 'editorial');
    }
    if (f > bestFocus) {
      bestFocus = f;
      bestWin = w;
    }
  }
  if (!bestWin || bestFocus <= 1e-4) return { focus: 0, liftPx: 0 };
  return {
    focus: bestFocus,
    liftPx: (bestWin.liftPx ?? 8) * bestFocus,
    outlineColor: bestWin.outlineColor ?? '#2F5BEA',
    elevation: bestWin.elevation ?? 'lift',
  };
}
