// Pure logic behind the keyframe diamonds on timeline clips: which markers a clip has, where they
// sit along its bottom edge, and the atomic edit that retimes one.
import { effectiveTrack, trackDurationMs } from '../../graphic-host/overridePatch';
import { isWindowedMotionGraphic } from '../../editor/motionGraphicTime';
import { supportsKeyframeProperty } from '../../editor/keyframeRegistry';
import type { AtomicAction } from '../../editor/reducerActions';
import type { Keyframe, KeyframeProp, TimelineItem } from '../../editor/types';

export type ClipKeyframeMarkerKind = 'graphic' | 'zoom' | 'keyframe';

export interface ClipKeyframeMarker {
  /** Only `keyframe` markers can be retimed from the timeline. */
  kind: ClipKeyframeMarkerKind;
  /** Clip-local frame. */
  frame: number;
  labels: string[];
  title: string;
}

/** Paint order: where kinds share a frame, the editable keyframe ends up on top. */
const KIND_ORDER: readonly ClipKeyframeMarkerKind[] = ['graphic', 'zoom', 'keyframe'];

/** The usable part of a persisted curve: saved projects are not validated on load. */
const validKeyframes = (curve: unknown): Keyframe[] => (Array.isArray(curve)
  ? curve.filter((keyframe) => Number.isFinite(keyframe?.frame) && Number.isFinite(keyframe?.value))
  : []);

/**
 * One marker per kind and frame, sorted by frame. Anything outside the clip is dropped rather than
 * pinned to an edge, where it would show a time at which nothing happens.
 */
export function collectClipKeyframeMarkers(item: TimelineItem, fps: number): ClipKeyframeMarker[] {
  const labelsByKind = {
    graphic: new Map<number, string[]>(),
    zoom: new Map<number, string[]>(),
    keyframe: new Map<number, string[]>(),
  };
  const add = (kind: ClipKeyframeMarkerKind, frame: number, label: string): void => {
    if (!(frame >= 0 && frame <= item.durationInFrames)) return;
    const labels = labelsByKind[kind].get(frame);
    if (!labels) labelsByKind[kind].set(frame, [label]);
    else if (!labels.includes(label)) labels.push(label);
  };

  for (const [prop, keyframes] of Object.entries(item.keyframes ?? {})) {
    for (const { frame, value } of validKeyframes(keyframes)) add('keyframe', frame, `${prop}: ${Number(value.toFixed(2))}`);
  }
  for (const { frame } of item.zoom?.reframeCurve?.keyframes ?? []) add('zoom', frame, 'Zoom/Reframe');
  if (item.graphic) {
    const { definition, trackOverrides = {} } = item.graphic;
    // A split piece plays a window of the whole design, so its beats shift by the in-point.
    const offset = isWindowedMotionGraphic(item) ? item.srcInFrame ?? 0 : 0;
    const localFrame = (ms: number): number => Math.round((ms / 1000) * fps) - offset;
    for (const authored of definition.animations) {
      const patch = trackOverrides[authored.id];
      if (patch?.disabled) continue;
      const track = effectiveTrack(authored, patch);
      const name = track.label ? `${track.label} (${track.target})` : track.target;
      // ponytail: the end is the first unit's, as in the inspector; staggered units settle later
      // and their count needs the rendered text.
      add('graphic', localFrame(track.at), `${name} start`);
      add('graphic', localFrame(track.at + trackDurationMs(track)), `${name} end`);
    }
  }

  return KIND_ORDER
    .flatMap((kind) => [...labelsByKind[kind]].map(([frame, labels]) => ({
      kind, frame, labels, title: `${(frame / fps).toFixed(2)}s · ${labels.join(', ')}`,
    })))
    .sort((a, b) => a.frame - b.frame);
}

/** Half the diagonal of a rotated diamond, rounded up. */
const HALF_MARKER = 5;
const TRIM_HANDLE = 8;
const MIN_GAP = 5;

export interface ClipKeyframeLayout {
  /** Centers stay within [inset, width - inset], clear of both trim handles. */
  inset: number;
  /** False when the clip is too narrow for diamonds to be hit without covering its handles. */
  roomy: boolean;
  placed: { marker: ClipKeyframeMarker; x: number }[];
}

/**
 * Marker centers in clip-local px. Markers of one kind closer than MIN_GAP collapse into the first
 * (zoom in to separate them); the ones that sit under a trim handle are nudged beside it.
 */
export function layoutClipKeyframeMarkers(
  markers: readonly ClipKeyframeMarker[],
  px: number,
  width: number,
): ClipKeyframeLayout {
  const roomy = width >= 2 * (TRIM_HANDLE + HALF_MARKER) + MIN_GAP;
  const inset = roomy ? TRIM_HANDLE + HALF_MARKER : HALF_MARKER;
  if (width < 2 * HALF_MARKER) return { inset, roomy, placed: [] };
  const clamp = (x: number): number => Math.min(width - inset, Math.max(inset, x));
  const placed = KIND_ORDER.flatMap((kind) => {
    const row: ClipKeyframeLayout['placed'] = [];
    let lastTrueX = -Infinity;
    for (const marker of markers) {
      const trueX = marker.frame * px;
      if (marker.kind !== kind || trueX - lastTrueX < MIN_GAP) continue;
      lastTrueX = trueX;
      row.push({ marker, x: Math.max(trueX, inset, (row.at(-1)?.x ?? -Infinity) + MIN_GAP) });
    }
    let limit = width - inset;
    for (const entry of row.toReversed()) {
      entry.x = clamp(Math.min(entry.x, limit));
      limit = entry.x - MIN_GAP;
    }
    return row;
  });
  return { inset, roomy, placed };
}

/**
 * Moves every clip keyframe at `from` to `target`, replacing what those properties already had there.
 * Stops at the last rendered frame: past it, the reducer trims the curve and the value would be lost.
 */
export function retimeClipKeyframesActions(item: TimelineItem, from: number, target: number): AtomicAction[] {
  const to = Math.max(0, Math.min(item.durationInFrames - 1, target));
  if (from === to) return [];
  return (Object.entries(item.keyframes ?? {}) as [KeyframeProp, Keyframe[] | undefined][])
    // The reducer refuses to set an unsupported property, so removing it first would lose it.
    .filter(([prop]) => supportsKeyframeProperty(item, prop))
    .flatMap(([prop, keyframes]) => validKeyframes(keyframes).filter(({ frame }) => frame === from)
      .flatMap(({ value, easing }): AtomicAction[] => [
        { type: 'removeKeyframe', id: item.id, prop, frame: from },
        { type: 'setKeyframe', id: item.id, prop, frame: to, value, easing },
      ]));
}
