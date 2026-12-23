import { easeProgress } from '../editor/keyframes';
import { evaluateMotionPreset, DEFAULT_MOTION_DURATION_FRAMES, isValidMotionPresetType } from '../editor/clipMotion';
import type { ClipMotionPresetType, KeyframeEasing } from '../editor/clipTypes';

export interface TemplateCue {
  atFrame: number;
  label?: string;
  state: Record<string, unknown>;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export function validateCuesProp(raw: unknown): { cues?: TemplateCue[]; error?: string } {
  if (!Array.isArray(raw)) {
    return { error: 'props.cues must be an array of {atFrame, label?, state}' };
  }
  const out: TemplateCue[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { error: `props.cues[${i}] must be an object {atFrame, label?, state}` };
    }
    const e = entry as Record<string, unknown>;
    if (typeof e.atFrame !== 'number' || !Number.isFinite(e.atFrame) || e.atFrame < 0) {
      return { error: `props.cues[${i}].atFrame must be a finite number ≥ 0` };
    }
    if (!e.state || typeof e.state !== 'object' || Array.isArray(e.state)) {
      return { error: `props.cues[${i}].state must be a plain object` };
    }
    out.push({
      atFrame: Math.round(e.atFrame),
      ...(typeof e.label === 'string' && e.label.trim() ? { label: e.label.trim() } : {}),
      state: { ...(e.state as Record<string, unknown>) },
    });
  }
  return { cues: out };
}

export const occMotion = Object.freeze({
  ease(progress: number, easing: KeyframeEasing = 'editorial'): number {
    return easeProgress(progress, easing);
  },

  spring(frame: number, opts?: { delayFrames?: number; durationFrames?: number; overshoot?: boolean }): number {
    const delay = opts?.delayFrames ?? 0;
    const dur = Math.max(1, opts?.durationFrames ?? 18);
    const p = clamp01((frame - delay) / dur);
    return easeProgress(p, opts?.overshoot === false ? 'snappy' : 'spring');
  },

  enter(
    type: ClipMotionPresetType,
    frame: number,
    opts?: { delayFrames?: number; durationFrames?: number; distancePx?: number; overshoot?: number; width?: number; height?: number },
  ) {
    const presetType: ClipMotionPresetType = isValidMotionPresetType(type) ? type : 'rise';
    const delay = opts?.delayFrames ?? 0;
    const dur = Math.max(1, opts?.durationFrames ?? DEFAULT_MOTION_DURATION_FRAMES[presetType]);
    const p = clamp01((frame - delay) / dur);
    const ev = evaluateMotionPreset(
      { type: presetType, durationFrames: dur, distancePx: opts?.distancePx, overshoot: opts?.overshoot },
      p,
      { width: opts?.width ?? 1920, height: opts?.height ?? 1080 },
    );
    const transform = `translate(${ev.dxPx.toFixed(2)}px, ${ev.dyPx.toFixed(2)}px) rotate(${ev.rotationDeg.toFixed(2)}deg) scale(${ev.scale.toFixed(4)})`;
    return {
      ...ev,
      progress: p,
      style: {
        opacity: ev.opacity,
        transform,
      },
    };
  },

  tweenRect(
    from: readonly [number, number, number, number],
    to: readonly [number, number, number, number],
    progress: number,
    easing: KeyframeEasing = 'editorial',
  ): [number, number, number, number] {
    const k = easeProgress(clamp01(progress), easing);
    return [
      lerp(from[0], to[0], k),
      lerp(from[1], to[1], k),
      lerp(from[2], to[2], k),
      lerp(from[3], to[3], k),
    ];
  },

  highlightSweep(frame: number, startFrame: number, durationFrames = 21): number {
    if (frame < startFrame) return 0;
    return easeProgress(clamp01((frame - startFrame) / Math.max(1, durationFrames)), 'sweep');
  },

  typedText(text: string, frame: number, opts?: { startFrame?: number; fps?: number; staggerMs?: number }) {
    const start = opts?.startFrame ?? 0;
    const fps = opts?.fps && opts.fps > 0 ? opts.fps : 30;
    const staggerMs = Math.max(4, opts?.staggerMs ?? 16);
    const elapsedMs = ((frame - start) / fps) * 1000;
    const visibleCount = elapsedMs <= 0 ? 0 : Math.min(text.length, Math.floor(elapsedMs / staggerMs) * 3);
    return {
      text: text.slice(0, visibleCount),
      visibleCount,
      caretVisible: frame >= start && visibleCount < text.length,
    };
  },

  evalCues<T extends Record<string, unknown>>(
    rawCues: unknown,
    frame: number,
    baseState: T = {} as T,
  ): {
    state: T;
    prevState: T | null;
    activeIndex: number;
    framesSinceCue: number;
    cue: TemplateCue | null;
  } {
    const list: TemplateCue[] = Array.isArray(rawCues)
      ? [...rawCues]
          .filter((c): c is TemplateCue => Boolean(c && typeof c === 'object' && typeof (c as TemplateCue).atFrame === 'number'))
          .sort((a, b) => a.atFrame - b.atFrame)
      : [];
    let merged = { ...baseState };
    let prev: T | null = null;
    let activeIndex = -1;
    let activeCue: TemplateCue | null = null;
    for (let i = 0; i < list.length; i += 1) {
      const c = list[i]!;
      if (c.atFrame <= frame) {
        prev = { ...merged };
        merged = { ...merged, ...(c.state as Partial<T>) };
        activeIndex = i;
        activeCue = c;
      } else {
        break;
      }
    }
    return {
      state: merged,
      prevState: activeIndex > 0 ? prev : null,
      activeIndex,
      framesSinceCue: activeCue ? Math.max(0, frame - activeCue.atFrame) : frame,
      cue: activeCue,
    };
  },
});
