import type { CSSProperties } from 'react';
import type { CaptionExitPreset, CaptionMotionPreset, CaptionPage } from './types';

export const CAPTION_MOTION_OPTIONS = [
  { id: 'none', label: "None" },
  { id: 'fade-up', label: "Fade up" },
  { id: 'pop', label: "Pop in" },
  { id: 'word-pop', label: "Word pop" },
  { id: 'karaoke-pulse', label: "Karaoke pulse" },
] as const satisfies ReadonlyArray<{ id: CaptionMotionPreset; label: string }>;

export const CAPTION_EXIT_OPTIONS = [
  { id: 'none', label: "None" },
  { id: 'fade', label: "Fade out" },
  { id: 'fade-down', label: "Fade down" },
  { id: 'pop-out', label: "Pop out" },
] as const satisfies ReadonlyArray<{ id: CaptionExitPreset; label: string }>;

const PRESETS = new Set<CaptionMotionPreset>(CAPTION_MOTION_OPTIONS.map((option) => option.id));
const EXIT_PRESETS = new Set<CaptionExitPreset>(CAPTION_EXIT_OPTIONS.map((option) => option.id));
const EMPTY_STYLE: CSSProperties = Object.freeze({});
const PAGE_ENTER_MS = 180;
const PAGE_EXIT_MS = 120;
const WORD_ENTER_MS = 140;

export function isCaptionMotionPreset(value: unknown): value is CaptionMotionPreset {
  return typeof value === 'string' && PRESETS.has(value as CaptionMotionPreset);
}

export function isCaptionExitPreset(value: unknown): value is CaptionExitPreset {
  return typeof value === 'string' && EXIT_PRESETS.has(value as CaptionExitPreset);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

function easeOutCubic(value: number): number {
  const clamped = clamp01(value);
  return 1 - (1 - clamped) ** 3;
}

function easeOutBack(value: number): number {
  const clamped = clamp01(value);
  const overshoot = 1.70158;
  return 1 + (overshoot + 1) * (clamped - 1) ** 3 + overshoot * (clamped - 1) ** 2;
}

function pageOpacity(page: CaptionPage, timelineMs: number): number {
  const enter = easeOutCubic((timelineMs - page.start) / PAGE_ENTER_MS);
  const exit = clamp01((page.end - timelineMs) / PAGE_EXIT_MS);
  return Math.min(enter, exit);
}

/** Page-level motion. Nest this below the placement container so layout transforms remain intact. */
export function captionPageMotionStyle(
  preset: CaptionMotionPreset | undefined,
  page: CaptionPage,
  timelineMs: number,
  exitPreset?: CaptionExitPreset,
): CSSProperties {
  const hasPageEnter = preset === 'fade-up' || preset === 'pop';
  const hasExplicitExit = exitPreset !== undefined && exitPreset !== 'none';
  if (!hasPageEnter && !hasExplicitExit) {
    return EMPTY_STYLE;
  }

  let opacity = 1;
  const transforms: string[] = [];
  let transformOrigin: string | undefined;

  if (hasPageEnter) {
    const enter = easeOutCubic((timelineMs - page.start) / PAGE_ENTER_MS);
    const enterOpacity = exitPreset === undefined ? pageOpacity(page, timelineMs) : enter;
    opacity = Math.min(opacity, enterOpacity);
    if (preset === 'fade-up') {
      transforms.push(`translateY(${Number(((1 - enter) * 18).toFixed(3))}px)`);
    } else {
      const scale = easeOutBack((timelineMs - page.start) / PAGE_ENTER_MS);
      transforms.push(`scale(${Number((0.78 + scale * 0.22).toFixed(4))})`);
      transformOrigin = 'center';
    }
  }

  if (hasExplicitExit) {
    const remaining = page.end - timelineMs;
    if (remaining < PAGE_EXIT_MS) {
      const exitT = clamp01(remaining / PAGE_EXIT_MS);
      opacity = Math.min(opacity, exitT);
      if (exitPreset === 'fade-down') {
        transforms.push(`translateY(${Number(((1 - exitT) * 14).toFixed(3))}px)`);
      } else if (exitPreset === 'pop-out') {
        transforms.push(`scale(${Number((0.82 + exitT * 0.18).toFixed(4))})`);
        transformOrigin = 'center';
      }
    }
  }

  return {
    opacity,
    ...(transforms.length ? { transform: transforms.join(' ') } : {}),
    ...(transformOrigin ? { transformOrigin } : {}),
  };
}

/** Per-word motion derived only from absolute edited-timeline milliseconds. */
export function captionWordMotionStyle(
  preset: CaptionMotionPreset | undefined,
  word: Pick<CaptionPage['words'][number], 'start' | 'end'>,
  timelineMs: number,
): CSSProperties {
  if (!preset || preset === 'none' || preset === 'fade-up' || preset === 'pop') return EMPTY_STYLE;
  if (preset === 'word-pop') {
    const enter = easeOutBack((timelineMs - word.start) / WORD_ENTER_MS);
    const visible = timelineMs >= word.start;
    return {
      display: 'inline-block',
      opacity: visible ? 1 : 0,
      transform: `scale(${Number((0.72 + enter * 0.28).toFixed(4))})`,
      transformOrigin: 'center bottom',
    };
  }
  if (timelineMs < word.start || timelineMs > word.end) return EMPTY_STYLE;
  const duration = Math.max(1, word.end - word.start);
  const progress = clamp01((timelineMs - word.start) / duration);
  const scale = 1 + Math.sin(progress * Math.PI) * 0.08;
  return {
    display: 'inline-block',
    transform: `scale(${Number(scale.toFixed(4))})`,
    transformOrigin: 'center bottom',
  };
}
