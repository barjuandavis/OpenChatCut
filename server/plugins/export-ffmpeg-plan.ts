// Decides whether a timeline is plain enough to export with FFmpeg alone, and if so turns it
// into constant visual segments plus an audio span list for export-ffmpeg-runner.ts.
//
// Everything here must agree with src/editor/TimelineComposition.tsx, so the shared editor
// helpers do the maths wherever they are exported. Anything not positively recognised is
// ineligible: the caller then renders with Remotion, which is always right, only slower.
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { normalizedAudioOffsetFrame } from '../../src/audio/normalizeAudio.ts';
import { voiceIsolationMix } from '../../src/audio/voiceMix.ts';
import { audibleTranscriptSegments } from '../../src/editor/audioTranscriptGuard.ts';
import { clipCropAt, clipFadeFactor } from '../../src/editor/clipFade.ts';
import { flexCropRect, hasFlexCrop, intersectRects } from '../../src/editor/flexCrop.ts';
import { sampleKeyframes, volumeAtFrame } from '../../src/editor/keyframes.ts';
import { timelineItemAssetId } from '../../src/editor/mediaAssetUsage.ts';
import { sourceFrameAt } from '../../src/editor/sourceLimit.ts';
import { continuousVideoAudioGroups, shareableVisualItem } from '../../src/editor/transitionAudio.ts';
import { previewTextEditFields } from '../../src/components/preview/previewTextEdit.ts';
import type { AspectFit, KeyframeProp, TimelineItem, TimelineState } from '../../src/editor/types.ts';
import { captionOverlayVisible, captionTrackEntries, isVisualItemKind, timelineTrackIds, trackKind } from '../../src/editor/types.ts';
import { isMp4VideoCodec } from '../../src/export/videoEncoders.ts';
import { visibleVisualFrameRect, type VisualFrameRect } from '../../src/editor/visualFrameGeometry.ts';
import { itemEditOpts, itemWindow, keptSegments } from '../../src/transcript/edit.ts';
import { isWordDriven } from '../../src/transcript/types.ts';
import { resolveUploadFile, uploadNameOfSource, uploadReadDirs } from '../media-dir.ts';
import { overlayBlocker, overlayFrameLimit, textBlursBackdrop } from './export-ffmpeg-overlays.ts';
import type { ExportPlan } from './export-plan.ts';
import { exportOutputSize } from './export-runtime.ts';

/** Composition pixels. `window` is the part of `box` left visible by canvas and crop, before the transform. */
export interface FastGeometry {
  box: VisualFrameRect;
  cover: boolean;
  window: VisualFrameRect;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}

export interface FastVideoLayer {
  kind: 'video';
  itemId: string;
  file: string;
  /** Source time shown at the segment's first timeline frame. */
  sourceSeconds: number;
  playbackRate: number;
  geometry: FastGeometry;
}

export interface FastStillLayer {
  kind: 'still';
  /** Index into FastExportPlan.stills. */
  still: number;
}

/** The moving sibling of a still: a run of rendered frames, one per timeline frame. */
export interface FastOverlayLayer {
  kind: 'overlay';
  itemId: string;
  /** Frame of the overlay timeline shown at the segment's first frame; fractional once re-timed. */
  sourceStartFrame: number;
}

export type FastLayer = FastVideoLayer | FastStillLayer | FastOverlayLayer;

/** [startFrame, endFrame) in timeline frames; layers paint bottom to top and never change inside it. */
export interface FastSegment {
  startFrame: number;
  endFrame: number;
  layers: FastLayer[];
}

export interface FastAudioSpan {
  file: string;
  startFrame: number;
  sourceSeconds: number;
  playbackRate: number;
  /** One gain per timeline frame, as Remotion samples its volume callback. */
  gains: Float32Array;
}

export interface FastExportPlan {
  eligible: true;
  fps: number;
  targetFps: number;
  startFrame: number;
  endFrame: number;
  canvas: { width: number; height: number };
  output: { width: number; height: number };
  scale: number;
  segments: FastSegment[];
  audio: FastAudioSpan[];
  /** Static text and image clips, each with its geometry already resolved to a constant transform. */
  stills: TimelineItem[];
  /** Moving graphics end to end, so that each is alone on its frames of one synthetic timeline. */
  overlays: TimelineItem[];
  /** The frames of that timeline the export shows, ascending. */
  overlayFrames: number[];
}

export type FastExportDecision = FastExportPlan | { eligible: false; reason: string };
export type ResolveSource = (src: string) => string | null;

class Ineligible extends Error {}
const reject = (reason: string): never => { throw new Ineligible(reason); };

/** Fields that never change the picture or sound, or that this module evaluates itself. */
const KNOWN_ITEM_FIELDS = new Set([
  'id', 'track', 'startFrame', 'durationInFrames', 'name', 'kind', 'src', 'width', 'height', 'props',
  'sourceFilename', 'originalFilePath', 'sourceAssetId', 'sourceRevision', 'sourceContentHash',
  'multicamGroupId', 'multicamAngleId', 'anchor', 'speedSpan', 'backgroundFillStrength',
  'volume', 'processedAudioSrc', 'voiceCleanup', 'normalizedAudioSrc', 'normalizedAudioStartFrame', 'normalizeAudioPending',
  'denoisedSrc', 'denoiseStrength', 'srcInFrame', 'fadeInFrames', 'fadeOutFrames', 'playbackRate',
  'transform', 'keyframes', 'continuousAudio', 'transcript', 'transcriptGenerationId', 'transcriptStale',
  'transcriptRef', 'transcriptPlayOrder', 'deletedWordIdx', 'variants', 'silenceFrames', 'cutPadFrames', 'gapCapsMs',
]);
/** Transform fields and keyframes that are only accepted at the value that does nothing. */
const NEUTRAL: Record<string, unknown> = {
  rotation: 0, opacity: 1, borderRadius: 0, blur: 0, elevation: 'none', transformOrigin: '50% 50%',
};
const GEOMETRY_FIELDS = new Set(['scale', 'scaleX', 'scaleY', 'x', 'y', 'fit', 'crop', 'sourceCrop']);
const GEOMETRY_KEYFRAMES: readonly KeyframeProp[] = [
  'x', 'y', 'scale', 'scaleX', 'scaleY', 'cropLeft', 'cropTop', 'cropRight', 'cropBottom',
];
/** ponytail: moving geometry is one segment per frame, each rounded to whole output pixels. That is
 *  invisible in a short punch-in but judders in a slow pan, so longer motion goes to Remotion. */
const MAX_RAMP_SECONDS = 0.5;

const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === false
  || (typeof value === 'object' && Object.keys(value).length === 0);

const isKnownField = (key: string, value: unknown): boolean => KNOWN_ITEM_FIELDS.has(key) || isEmpty(value);

function assertPlainVisual(item: TimelineItem): void {
  const label = `${item.kind} clip ${item.id}`;
  for (const [key, value] of Object.entries(item)) {
    if (!isKnownField(key, value)) reject(`${label} uses ${key}`);
  }
  if ((item.fadeInFrames ?? 0) > 0 || (item.fadeOutFrames ?? 0) > 0) reject(`${label} fades`);
  for (const [key, value] of Object.entries(item.transform ?? {})) {
    if (GEOMETRY_FIELDS.has(key) || isEmpty(value) || value === NEUTRAL[key]) continue;
    if (key === 'border' && !((value as { width?: number }).width! > 0)) continue;
    reject(`${label} uses transform.${key}`);
  }
  for (const [prop, keyframes] of Object.entries(item.keyframes ?? {})) {
    if (prop === 'volume' || GEOMETRY_KEYFRAMES.includes(prop as KeyframeProp)) continue;
    if (keyframes?.some((keyframe) => keyframe.value !== NEUTRAL[prop])) reject(`${label} animates ${prop}`);
  }
}

function assertStaticText(item: TimelineItem): void {
  const props = item.props ?? {};
  if (props.reveal === 'words' || props.reveal === 'lines' || props.reveal === 'typewriter') reject(`text clip ${item.id} reveals`);
  if (!isEmpty(props.highlights)) reject(`text clip ${item.id} animates highlights`);
  if (textBlursBackdrop(item)) reject(`text clip ${item.id} blurs its backdrop`);
}

/** Runs of a text clip that holds still, or null when it moves. */
function staticTextRuns(item: TimelineItem, state: TimelineState, from: number, to: number): GeometryRun[] | null {
  try {
    assertPlainVisual(item);
    assertStaticText(item);
    return geometryRuns(item, state, from, to);
  } catch (error) {
    if (error instanceof Ineligible) return null;
    throw error;
  }
}

/** Numeric twin of appearanceAt() for the properties the whitelist lets through. */
export function geometryAt(item: TimelineItem, localFrame: number, state: TimelineState): FastGeometry {
  const canvas = { width: state.width, height: state.height };
  const fit: AspectFit = item.transform?.fit ?? state.fit ?? 'contain';
  const keyed = (prop: KeyframeProp): number | undefined => {
    const keyframes = item.keyframes?.[prop];
    return keyframes?.length ? sampleKeyframes(keyframes, localFrame) : undefined;
  };
  const transform = item.transform;
  const uniform = keyed('scale');
  const box = visibleVisualFrameRect(canvas, { width: item.width ?? canvas.width, height: item.height ?? canvas.height }, fit);
  const crop = clipCropAt(item, localFrame, canvas, fit);
  return {
    box,
    cover: fit === 'cover',
    window: intersectRects(
      hasFlexCrop(crop) ? intersectRects(box, flexCropRect(crop, canvas.width, canvas.height)) : box,
      { x: 0, y: 0, ...canvas },
    ),
    scaleX: keyed('scaleX') ?? transform?.scaleX ?? uniform ?? transform?.scale ?? 1,
    scaleY: keyed('scaleY') ?? transform?.scaleY ?? uniform ?? transform?.scale ?? 1,
    offsetX: (keyed('x') ?? transform?.x ?? 0) * canvas.width / 100,
    offsetY: (keyed('y') ?? transform?.y ?? 0) * canvas.height / 100,
  };
}

/** Composition-space rectangle after the clip's scale-about-centre and translate. */
export function transformRect(rect: VisualFrameRect, geometry: FastGeometry, canvas: { width: number; height: number }): VisualFrameRect {
  const cx = canvas.width / 2;
  const cy = canvas.height / 2;
  return {
    x: cx + (rect.x - cx) * geometry.scaleX + geometry.offsetX,
    y: cy + (rect.y - cy) * geometry.scaleY + geometry.offsetY,
    width: rect.width * geometry.scaleX,
    height: rect.height * geometry.scaleY,
  };
}

interface GeometryRun { from: number; to: number; geometry: FastGeometry }
/** A clip without geometry is drawn frame by frame, as an overlay. */
type PlannedClip = Omit<GeometryRun, 'geometry'> & { geometry?: FastGeometry; item: TimelineItem; source: string };

/** Constant-geometry runs of a clip inside [from, to). Steps and short ramps pass; longer motion does not. */
function geometryRuns(item: TimelineItem, state: TimelineState, from: number, to: number): GeometryRun[] {
  const animated = GEOMETRY_KEYFRAMES.some((prop) => item.keyframes?.[prop]?.length);
  const runs: GeometryRun[] = [];
  let previousKey = '';
  let ramp = 0;
  for (let frame = from; frame < to; frame += 1) {
    const geometry = geometryAt(item, frame - item.startFrame, state);
    if (!(geometry.scaleX > 0 && geometry.scaleY > 0)) reject(`${item.kind} clip ${item.id} is mirrored or collapsed`);
    if (!animated) return [{ from, to, geometry }];
    const key = JSON.stringify(geometry);
    if (key === previousKey) {
      runs.at(-1)!.to = frame + 1;
      ramp = 0;
      continue;
    }
    ramp += 1;
    if (ramp > Math.max(2, state.fps * MAX_RAMP_SECONDS)) reject(`${item.kind} clip ${item.id} has animated geometry`);
    runs.push({ from: frame, to: frame + 1, geometry });
    previousKey = key;
  }
  return runs;
}

/** Paint order of TimelineContent: shared same-source runs first, then tracks bottom-up. */
function paintOrder(state: TimelineState, visual: TimelineItem[], groups: TimelineItem[][]): TimelineItem[] {
  const shareable = (item: TimelineItem) => shareableVisualItem({
    item, hasGlEffect: false, hasBackgroundFill: false, hasExtendBefore: false, hasExtendAfter: false, hasEntrance: false,
  });
  const shared = groups.flatMap((group) => group.filter((item, index) => shareable(item)
    && [group[index - 1], group[index + 1]].some((neighbour) => neighbour && shareable(neighbour))));
  const sharedIds = new Set(shared.map((item) => item.id));
  return [...shared, ...visual.filter((item) => !sharedIds.has(item.id))]
    .filter((item) => !(state.tracks?.[item.track]?.hidden));
}

const coversCanvas = (rect: VisualFrameRect, canvas: { width: number; height: number }): boolean => rect.x <= 0.01
  && rect.y <= 0.01 && rect.x + rect.width >= canvas.width - 0.01 && rect.y + rect.height >= canvas.height - 0.01;

function planVisuals(
  state: TimelineState, painted: TimelineItem[], from: number, to: number, file: (src: string | undefined, item: TimelineItem) => string,
): Pick<FastExportPlan, 'segments' | 'stills' | 'overlays' | 'overlayFrames'> {
  const canvas = { width: state.width, height: state.height };
  const stills: TimelineItem[] = [];
  const stillIndex = new Map<string, number>();
  const stillFor = (item: TimelineItem, geometry: FastGeometry): number => {
    const key = JSON.stringify([item.kind, item.src, item.props, item.width, item.height, geometry]);
    const existing = stillIndex.get(key);
    if (existing !== undefined) return existing;
    const { box, window } = geometry;
    const cropped = window.x !== box.x || window.y !== box.y || window.width !== box.width || window.height !== box.height;
    stills.push({
      id: `still-${stills.length}`, track: 'V1', startFrame: 0, durationInFrames: 1, name: item.name, kind: item.kind,
      ...(item.src ? { src: item.src } : {}),
      ...(item.props ? { props: item.props } : {}),
      width: item.width, height: item.height,
      transform: {
        scaleX: geometry.scaleX, scaleY: geometry.scaleY,
        x: geometry.offsetX / canvas.width * 100, y: geometry.offsetY / canvas.height * 100,
        fit: geometry.cover ? 'cover' : 'contain',
        ...(cropped ? { crop: {
          left: window.x / canvas.width, top: window.y / canvas.height,
          right: 1 - (window.x + window.width) / canvas.width, bottom: 1 - (window.y + window.height) / canvas.height,
        } } : {}),
      },
    });
    stillIndex.set(key, stills.length - 1);
    return stills.length - 1;
  };

  const overlays: TimelineItem[] = [];
  const overlayStart = new Map<string, number>();
  const overlayFrames: number[] = [];
  const overlayLimit = overlayFrameLimit(to - from);
  const overlayLayer = (item: TimelineItem, startFrame: number, endFrame: number): FastOverlayLayer => {
    if (overlayFrames.length + endFrame - startFrame > overlayLimit) {
      reject(`more than ${Math.floor(overlayLimit)} overlay frames are too many for ${to - from} exported ones`);
    }
    let packed = overlayStart.get(item.id);
    if (packed === undefined) {
      const last = overlays.at(-1);
      packed = last ? last.startFrame + last.durationInFrames : 0;
      overlayStart.set(item.id, packed);
      overlays.push({ ...item, track: 'V1', startFrame: packed });
    }
    const sourceStartFrame = packed + startFrame - item.startFrame;
    for (let frame = startFrame; frame < endFrame; frame += 1) overlayFrames.push(sourceStartFrame + frame - startFrame);
    return { kind: 'overlay', itemId: item.id, sourceStartFrame };
  };

  const captionsVisible = captionOverlayVisible(state);
  const clips = painted.flatMap((item): PlannedClip[] => {
    const start = Math.max(from, item.startFrame);
    const end = Math.min(to, item.startFrame + item.durationInFrames);
    if (start >= end) return [];
    // TimelineComposition hides these together with the captions.
    if (item.kind === 'motion-graphic' && !captionsVisible && previewTextEditFields(item) !== null) return [];
    const still = item.kind === 'text' ? staticTextRuns(item, state, start, end) : null;
    if (still) return still.map((run) => ({ item, source: '', ...run }));
    if (item.kind === 'text' || item.kind === 'motion-graphic') {
      const blocker = overlayBlocker(item, isKnownField);
      return blocker ? reject(blocker) : [{ item, source: '', from: start, to: end }];
    }
    if (item.kind !== 'video' && item.kind !== 'image') reject(`${item.kind} clips need the browser renderer`);
    assertPlainVisual(item);
    const source = file(item.src, item);
    // OffthreadVideo keeps WebM alpha; the opaque pipeline here would drop it.
    if (item.kind === 'video' && /\.webm$/i.test(source)) reject(`video clip ${item.id} may carry alpha`);
    return geometryRuns(item, state, start, end).map((run) => ({ item, source, ...run }));
  });
  const cuts = [...new Set([from, to, ...clips.flatMap((clip) => [clip.from, clip.to])])].sort((a, b) => a - b);
  const segments = cuts.slice(0, -1).map((startFrame, index): FastSegment => {
    const layers: FastLayer[] = [];
    // Walk down from the top and stop at the first video that hides everything below it.
    for (const { item, source, from: runFrom, to: runTo, geometry } of clips.toReversed()) {
      if (runFrom > startFrame || runTo <= startFrame) continue;
      if (!geometry) {
        layers.unshift(overlayLayer(item, startFrame, cuts[index + 1]!));
        continue;
      }
      if (item.kind !== 'video') {
        layers.unshift({ kind: 'still', still: stillFor(item, geometry) });
        continue;
      }
      layers.unshift({
        kind: 'video',
        itemId: item.id,
        file: source,
        sourceSeconds: sourceFrameAt(item, startFrame - item.startFrame) / state.fps,
        playbackRate: Math.max(0.01, item.playbackRate ?? 1),
        geometry,
      });
      if (coversCanvas(transformRect(geometry.window, geometry, canvas), canvas)) break;
    }
    return { startFrame, endFrame: cuts[index + 1]!, layers };
  });
  return { segments, stills, overlays, overlayFrames: overlayFrames.sort((a, b) => a - b) };
}

/** Mirror of MediaFill / AudioClip / ContinuousVideoAudio / MixedRuntimeAudio. */
function planAudio(
  plan: ExportPlan, visual: TimelineItem[], groups: TimelineItem[][], from: number, to: number,
  file: (src: string | undefined, item: TimelineItem) => string,
): FastAudioSpan[] {
  const { state } = plan;
  const assets = state.assets ?? plan.project?.assets ?? [];
  const track = (item: TimelineItem) => state.tracks?.[item.track];
  const anchors = state.items.filter((item) => track(item)?.role === 'anchor' && !track(item)?.hidden && !track(item)?.muted && item.src);
  const gainAt = (item: TimelineItem, frame: number): number => {
    if (track(item)?.muted) return 0;
    const local = frame - item.startFrame;
    const ducked = track(item)?.role === 'follower'
      && anchors.some((anchor) => frame >= anchor.startFrame && frame < anchor.startFrame + anchor.durationInFrames);
    return volumeAtFrame(item, local) * clipFadeFactor(local, item.durationInFrames, item.fadeInFrames, item.fadeOutFrames)
      * (ducked ? 10 ** ((track(item)?.audioRouting?.duckDepthDb ?? -12) / 20) : 1);
  };
  const spans: FastAudioSpan[] = [];
  const add = (item: TimelineItem, startFrame: number, duration: number, sourceFrame: number, rate: number, gain: (frame: number) => number) => {
    const start = Math.max(from, startFrame);
    const end = Math.min(to, startFrame + duration);
    if (start >= end) return;
    const gains = Float32Array.from({ length: end - start }, (_, index) => gain(start + index));
    if (gains.every((value) => value === 0)) return;
    const push = (src: string, offsetFrame: number, mix = 1) => spans.push({
      file: file(src, item),
      startFrame: start,
      sourceSeconds: Math.max(0, sourceFrame - offsetFrame + (start - startFrame) * rate) / state.fps,
      playbackRate: rate,
      gains: mix === 1 ? gains : gains.map((value) => value * mix),
    });
    const rendered = item.normalizedAudioSrc ?? item.processedAudioSrc;
    if (rendered) push(rendered, item.normalizedAudioSrc ? normalizedAudioOffsetFrame(item) : 0);
    else if (item.denoisedSrc) {
      const mix = voiceIsolationMix(item.denoiseStrength);
      if (mix.dry > 0) push(item.src!, 0, mix.dry);
      if (mix.wet > 0) push(item.denoisedSrc, 0, mix.wet);
    } else push(item.src!, 0);
  };
  const rateOf = (item: TimelineItem) => Math.max(0.01, item.playbackRate ?? 1);

  const grouped = new Set(groups.flatMap((group) => group.map((item) => item.id)));
  for (const group of groups) {
    const first = group[0]!;
    const last = group.at(-1)!;
    add(first, first.startFrame, last.startFrame + last.durationInFrames - first.startFrame, first.srcInFrame ?? 0, rateOf(first), (frame) => {
      const item = group.find((candidate) => frame >= candidate.startFrame && frame < candidate.startFrame + candidate.durationInFrames);
      return item ? gainAt(item, frame) : 0;
    });
  }
  for (const item of visual) {
    if (item.kind !== 'video' || grouped.has(item.id)) continue;
    add(item, item.startFrame, item.durationInFrames, item.srcInFrame ?? 0, rateOf(item), (frame) => gainAt(item, frame));
  }
  for (const item of state.items) {
    if (item.kind !== 'audio' || !item.src || track(item)?.hidden) continue;
    const assetId = timelineItemAssetId(item, assets);
    const sourceDuration = assets.find((asset) => asset.id === assetId)?.durationInFrames;
    const segments = isWordDriven(item)
      ? audibleTranscriptSegments(
        keptSegments(item.transcript, new Set(item.deletedWordIdx ?? []), state.fps, item.startFrame, { ...itemEditOpts(item), window: itemWindow(item) }),
        {
          durationInFrames: item.durationInFrames,
          deletedWordCount: item.deletedWordIdx?.length ?? 0,
          sourceDurationInFrames: sourceDuration && sourceDuration > 0 ? sourceDuration : undefined,
        },
      )
      : null;
    if (segments) {
      for (const segment of segments) add(item, segment.fromFrame, segment.durFrames, segment.srcStartFrame, 1, (frame) => gainAt(item, frame));
    } else add(item, item.startFrame, item.durationInFrames, item.srcInFrame ?? 0, rateOf(item), (frame) => gainAt(item, frame));
  }
  return spans;
}

/** Real path of an uploaded source, including the export-reference junctions; null for anything else. */
export function resolveLocalSource(src: string): string | null {
  const name = uploadNameOfSource(src);
  if (name) return resolveUploadFile(name);
  const prefix = '/media/uploads/';
  let pathname: string;
  try {
    pathname = decodeURIComponent(src.split(/[?#]/, 1)[0] ?? '');
  } catch {
    return null;
  }
  if (!pathname.startsWith(prefix)) return null;
  for (const directory of uploadReadDirs()) {
    const path = resolve(join(directory, pathname.slice(prefix.length)));
    const inside = relative(directory, path);
    if (inside && !inside.startsWith('..') && !isAbsolute(inside) && existsSync(path)) return path;
  }
  return null;
}

function planEligible(plan: ExportPlan, resolveSource: ResolveSource): FastExportPlan {
  const { state } = plan;
  if (plan.format !== 'video' || !isMp4VideoCodec(plan.media.codec)) reject('only H.264, H.265 and AV1 video exports');
  if (!Number.isInteger(state.fps) || state.fps <= 0) reject('fractional timeline frame rate');
  if (state.transitions?.length) reject('timeline has transitions');
  if (captionTrackEntries(state).some(({ captions }) => captions?.enabled)) reject('captions are visible');
  if (state.watermark?.enabled) reject('watermark is enabled');

  const from = plan.frameRange?.[0] ?? 0;
  const to = from + plan.totalFrames;
  const rows = timelineTrackIds(state).filter((id) => trackKind(state, id) === 'video');
  const visual = state.items
    .filter((item) => isVisualItemKind(item.kind) && rows.includes(item.track) && !state.tracks?.[item.track]?.hidden)
    .sort((a, b) => a.track === b.track ? a.startFrame - b.startFrame : rows.indexOf(b.track) - rows.indexOf(a.track));
  const groups = continuousVideoAudioGroups(visual, state.transitions);

  const resolved = new Map<string, string | null>();
  const file = (src: string | undefined, item: TimelineItem): string => {
    if (!src) return reject(`${item.kind} clip ${item.id} has no source`);
    if (!resolved.has(src)) resolved.set(src, resolveSource(src));
    return resolved.get(src) ?? reject(`${item.kind} clip ${item.id} is not a local upload`);
  };
  const visuals = planVisuals(state, paintOrder(state, visual, groups), from, to, file);
  const targetFps = plan.retimeFps ?? state.fps;
  // Any other ratio drops or repeats graphic frames unevenly. A slower target leaves a remainder too.
  if (visuals.overlays.length && targetFps % state.fps !== 0) reject(`overlays need an integer FPS multiple, not a non-integer FPS retime from ${state.fps} to ${targetFps}`);
  return {
    eligible: true,
    fps: state.fps,
    targetFps,
    startFrame: from,
    endFrame: to,
    canvas: { width: state.width, height: state.height },
    output: exportOutputSize(state, plan.scale),
    scale: plan.scale,
    ...visuals,
    audio: planAudio(plan, visual, groups, from, to, file),
  };
}

/** Never throws: an unexpected document shape is one more reason to use Remotion. */
export function planFfmpegFastExport(plan: ExportPlan, resolveSource: ResolveSource = resolveLocalSource): FastExportDecision {
  try {
    return planEligible(plan, resolveSource);
  } catch (error) {
    return { eligible: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
