// The single write path for override edits, shared by the inspector and the edit_graphic tool.
import { createMediaSourceRevision } from '../editor/mediaSourceRevision';
import { applyTrackOverrides, resolveSpring } from './evaluator';
import type {
  GraphicAnimationTrack, GraphicInstance, GraphicIssue, GraphicPropValue, GraphicSpec, GraphicTrackPatch,
  PartStyleOverrides,
} from './types';
import { validateGraphicInstance } from './validate';

type Clearable<T> = { [K in keyof T]?: T[K] | null };

/** JSON merge patch over the override maps: `null` resets a field, or a whole entry, to authored. */
export interface GraphicOverridePatch {
  propOverrides?: Record<string, GraphicPropValue | null>;
  partOverrides?: Record<string, (Clearable<Omit<PartStyleOverrides, 'customCss'>> & {
    customCss?: Record<string, string | null> | null;
  }) | null>;
  trackOverrides?: Record<string, Clearable<GraphicTrackPatch> | null>;
}

type Fields = Record<string, unknown>;
const isRecord = (value: unknown): value is Fields => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);

/** RFC 7386, except that objects left empty are dropped: an empty override is no override. */
function mergePatch(base: unknown, patch: Fields): Fields | undefined {
  const merged = new Map(Object.entries(isRecord(base) ? base : {}));
  for (const [key, value] of Object.entries(patch)) {
    const next = isRecord(value) ? mergePatch(merged.get(key), value) : value;
    if (next === null || next === undefined) merged.delete(key);
    else merged.set(key, next);
  }
  return merged.size > 0 ? Object.fromEntries(merged) : undefined;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The track as it plays after human edits, ignoring whether it is disabled. */
export function effectiveTrack(track: GraphicAnimationTrack, patch: GraphicTrackPatch = {}): GraphicAnimationTrack {
  return applyTrackOverrides([track], { [track.id]: { ...patch, disabled: false } })[0];
}

/** How long one unit of the track moves. A spring settles once per keyframe pair. */
export function trackDurationMs(track: GraphicAnimationTrack): number {
  if (typeof track.ease !== 'object') return track.duration!;
  const segments = Math.max(...Object.values(track.props).map((keyframes) => keyframes.length - 1));
  return resolveSpring(track.ease).settlingDuration * segments;
}

/** Keeps duration consistent with the ease kind and drops values equal to the authored ones. */
function normalizeTrackPatch(track: GraphicAnimationTrack, input: GraphicTrackPatch): GraphicTrackPatch | undefined {
  const patch = { ...input };
  const ease = patch.ease ?? track.ease ?? 'linear';
  if (typeof ease === 'object') delete patch.duration;
  else if (patch.duration === undefined && typeof track.ease === 'object') {
    patch.duration = Math.max(1, Math.round(trackDurationMs(track)));
  }
  const authored: GraphicTrackPatch = {
    at: track.at, duration: track.duration, ease: track.ease ?? 'linear', stagger: track.stagger ?? 0, disabled: false,
  };
  const kept = Object.entries(patch).filter(([key, value]) => !same(value, authored[key as keyof GraphicTrackPatch]));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** Applies a patch without validating it. All three override keys are always present in the result. */
export function patchGraphicOverrides(instance: GraphicInstance, patch: GraphicOverridePatch): GraphicInstance {
  const { definition } = instance;
  const props = mergePatch(instance.propOverrides, patch.propOverrides ?? {}) ?? {};
  const tracks = mergePatch(instance.trackOverrides, patch.trackOverrides ?? {}) ?? {};
  const keptProps = Object.entries(props).filter(([key, value]) => (
    !Object.hasOwn(definition.props, key) || !same(value, definition.props[key])
  ));
  const keptTracks = Object.entries(tracks).flatMap(([id, value]) => {
    const track = definition.animations.find((candidate) => candidate.id === id);
    // Unknown IDs and malformed values stay, so that validation can name them.
    const next = track && isRecord(value) ? normalizeTrackPatch(track, value) : value;
    return next === undefined ? [] : [[id, next]];
  });
  return {
    ...instance,
    propOverrides: keptProps.length > 0 ? Object.fromEntries(keptProps) as GraphicInstance['propOverrides'] : undefined,
    partOverrides: mergePatch(instance.partOverrides, patch.partOverrides ?? {}) as GraphicInstance['partOverrides'],
    trackOverrides: keptTracks.length > 0 ? Object.fromEntries(keptTracks) : undefined,
  };
}

export type OverrideEdit = { ok: true; value: GraphicInstance } | { ok: false; issues: GraphicIssue[] };

/** Patches and validates. Problems the instance already had do not block an unrelated edit. */
export function editGraphicOverrides(instance: GraphicInstance, patch: GraphicOverridePatch): OverrideEdit {
  const next = patchGraphicOverrides(instance, patch);
  const result = validateGraphicInstance(next);
  if (result.ok) return { ok: true, value: { ...next, ...result.value } };
  const before = validateGraphicInstance(instance);
  const known = new Set(before.ok ? [] : before.issues.map((issue) => JSON.stringify(issue)));
  const issues = result.issues.filter((issue) => !known.has(JSON.stringify(issue)));
  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: next };
}

/** Content identity, so the same definition always has the same revision. */
export function graphicRevisionOf(spec: GraphicSpec): string {
  return createMediaSourceRevision({ src: '', props: { ...spec } }).replace('source-v1', 'graphic');
}

/** Identity of a placed clip's graphic, human edits included. An absent map equals an empty one. */
export function graphicInstanceRevisionOf(
  { definition, propOverrides = {}, partOverrides = {}, trackOverrides = {} }: GraphicInstance,
): string {
  return createMediaSourceRevision({ src: '', props: { definition, propOverrides, partOverrides, trackOverrides } })
    .replace('source-v1', 'instance');
}
