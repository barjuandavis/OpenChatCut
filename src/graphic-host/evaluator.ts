// Pure timeline evaluation: the state at a timestamp depends only on the arguments, never on
// earlier frames or the DOM, so cold jumps and parallel render workers agree with playback.
import { eases, spring } from 'animejs/easings';
import type {
  AnimatedProp, GraphicAnimationTrack, GraphicSpec, GraphicTrackPatch, Keyframes, NamedEase, SpringEase,
} from './types';

type EaseFunction = (progress: number) => number;

interface CompiledTrack {
  id: string;
  at: number;
  stagger: number;
  /** Each keyframe pair runs its own ease, or a full spring, over this many ms. */
  segmentMs: number;
  durationMs: number;
  ease: EaseFunction;
  keyframes: Keyframes;
}

interface CompiledTarget {
  id: string;
  split: boolean;
  /** Tracks per property, ordered by start time. */
  props: Map<AnimatedProp, CompiledTrack[]>;
}

export type CompiledGraphicTimeline = readonly CompiledTarget[];

export interface EvaluatedUnitState {
  /** Undefined when the graphic never animates it and no static opacity was supplied. */
  opacity?: number;
  x: number;
  y: number;
  rotate: number;
  scale: number;
  scaleX: number;
  scaleY: number;
  strokeDashoffset?: number;
  transformCss: string;
}

/** Splits text into stagger units. Whitespace belongs to no unit. */
export function splitGraphicText(text: string, mode: 'char' | 'word'): string[] {
  if (mode === 'word') return text.match(/\S+/g) ?? [];
  const segments = new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text);
  return Array.from(segments, ({ segment }) => segment).filter((segment) => segment.trim());
}

/** Applies human patches and drops disabled tracks. The result may still need validation. */
export function applyTrackOverrides(
  tracks: readonly GraphicAnimationTrack[],
  overrides: Record<string, GraphicTrackPatch> = {},
): GraphicAnimationTrack[] {
  return tracks.flatMap((track) => {
    if (!Object.hasOwn(overrides, track.id)) return [track];
    const { disabled, ...patch } = overrides[track.id];
    if (disabled) return [];
    const merged = { ...track, ...patch };
    // Switching to a spring replaces the authored duration, but not one patched alongside it.
    if (typeof patch.ease === 'object' && patch.duration === undefined) delete merged.duration;
    return [merged as GraphicAnimationTrack];
  });
}

export function resolveSpring({ spring: { stiffness, damping, mass = 1, velocity = 0 } }: SpringEase) {
  // anime.js clamps mass below 1. Dividing through by mass is the same motion without the clamp.
  return spring({ stiffness: stiffness / mass, damping: damping / mass, velocity });
}

function resolveNamedEase(name: NamedEase): EaseFunction {
  if (!Object.hasOwn(eases, name)) throw new Error(`Unknown ease "${name}"`);
  // The bare power, Back and Elastic entries are factories; call them for anime.js's defaults.
  return /^(in|out|inOut|outIn)(Back|Elastic)?$/.test(name)
    ? (eases[name] as () => EaseFunction)()
    : (eases[name] as EaseFunction);
}

export function compileGraphicTimeline(
  spec: Pick<GraphicSpec, 'animations'>,
  trackOverrides?: Record<string, GraphicTrackPatch>,
): CompiledGraphicTimeline {
  const targets = new Map<string, CompiledTarget>();
  for (const track of applyTrackOverrides(spec.animations, trackOverrides)) {
    const settled = typeof track.ease === 'object' ? resolveSpring(track.ease) : null;
    const ease = settled?.ease ?? resolveNamedEase(track.ease as NamedEase | undefined ?? 'linear');
    let target = targets.get(track.target);
    if (!target) targets.set(track.target, target = { id: track.target, split: false, props: new Map() });
    target.split ||= track.split !== undefined;
    for (const [prop, keyframes] of Object.entries(track.props) as [AnimatedProp, Keyframes][]) {
      // `duration` covers the whole track, while a spring settles once per keyframe pair.
      const segments = keyframes.length - 1;
      const segmentMs = settled ? settled.settlingDuration : track.duration! / segments;
      const compiled = {
        id: track.id, at: track.at, stagger: track.stagger ?? 0, segmentMs, durationMs: segmentMs * segments, ease, keyframes,
      };
      target.props.set(prop, [...target.props.get(prop) ?? [], compiled].sort((a, b) => a.at - b.at));
    }
  }
  return [...targets.values()];
}

function valueAt(tracks: CompiledTrack[], timeMs: number, unit: number): number {
  const start = (track: CompiledTrack): number => track.at + track.stagger * unit;
  const track = tracks.findLast((candidate) => start(candidate) <= timeMs);
  if (!track) return tracks[0].keyframes[0];
  const { keyframes, segmentMs } = track;
  const elapsed = timeMs - start(track);
  if (elapsed >= track.durationMs) return keyframes.at(-1)!;
  const segment = Math.min(Math.floor(elapsed / segmentMs), keyframes.length - 2);
  const from = keyframes[segment];
  return from + (keyframes[segment + 1] - from) * track.ease(elapsed / segmentMs - segment);
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
const css = (value: number): string => String(Number(value.toFixed(4)));

export function composeTransformCss(
  { x, y, rotate, scale, scaleX, scaleY }: Omit<EvaluatedUnitState, 'transformCss'>,
): string {
  const scaling = scaleX === 1 && scaleY === 1
    ? `scale(${css(scale)})`
    : `scaleX(${css(scale * scaleX)}) scaleY(${css(scale * scaleY)})`;
  return `translate3d(${css(x)}px, ${css(y)}px, 0px) rotate(${css(rotate)}deg) ${scaling}`;
}

/**
 * Returns one state per unit for every animated target: a single state, or one per split child.
 *
 * `staticOpacitiesByTarget` is multiplied into unsplit targets, whose inline opacity replaces the
 * static one. A split target keeps its static opacity on the parent element, so its children
 * carry only the animated value and the browser multiplies the two once.
 */
export function evaluateGraphicAtTime(
  compiled: CompiledGraphicTimeline,
  timeMs: number,
  unitCountsByTarget: Record<string, number> = {},
  staticOpacitiesByTarget: Record<string, number> = {},
): Record<string, EvaluatedUnitState[]> {
  return Object.fromEntries(compiled.map(({ id, split, props }) => {
    const count = split && Object.hasOwn(unitCountsByTarget, id) ? unitCountsByTarget[id] : 1;
    const staticOpacity = !split && Object.hasOwn(staticOpacitiesByTarget, id)
      ? clamp01(staticOpacitiesByTarget[id]) : undefined;
    return [id, Array.from({ length: count }, (_, unit) => {
      const state = { x: 0, y: 0, rotate: 0, scale: 1, scaleX: 1, scaleY: 1 } as EvaluatedUnitState;
      for (const [prop, tracks] of props) state[prop] = valueAt(tracks, timeMs, unit);
      if (state.opacity !== undefined || staticOpacity !== undefined) {
        state.opacity = clamp01(state.opacity ?? 1) * (staticOpacity ?? 1);
      }
      state.transformCss = composeTransformCss(state);
      return state;
    })];
  }));
}
