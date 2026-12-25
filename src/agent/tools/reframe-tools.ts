export { REFRAME_TOOL_SCHEMAS, REFRAME_TOOL_NAMES } from './schemas/reframe-tools';
import type { AgentContext } from '../context';
import type { TimelineItem, TimelineState } from '../../editor/types';
import { sourceFrameAt } from '../../editor/sourceLimit';
import {
  DEFAULT_REFRAME_SMOOTH,
  detectFocalPoints,
  type DetectedKeyframe,
  type DetectOptions,
  type ImageDataLike,
  magnificationForAspect,
} from '../../reframe/detect';

// auto_reframe — Custom tool.
// reframe originally only had the "write/render" infrastructure (builtin:zoom + reserved
// __openchatcutReframeCurve = ReframeCurveV1), there is no "sample video → detect subject → automatically generate key frames"
// Agent tool. This tool connects the heuristic detection of src/reframe/detect.ts to EditorCore:
// Sampling target video → detect focus every intervalFrames → write frame by frame setReframeKeyframe,
// Let a cropping window like 16:9→9:16 follow the subject. The browser samples a <video> (person/face geometry
// first); offline MCP sessions inject FFmpeg frames through ReframeToolDeps and use the energy-grid heuristic.

type Args = Record<string, unknown>;

type ReframeSettings = Pick<DetectOptions, 'intervalFrames' | 'sensitivity' | 'smooth' | 'maxSamples'>;

interface FocalResult {
  keyframes: DetectedKeyframe[];
  srcWidth: number;
  srcHeight: number;
  source: 'geometry' | 'energy-grid';
}

/** Decoded frames of one media file, addressed by source time. */
export interface ReframeFrames {
  width: number;
  height: number;
  sampleAt(timeSec: number): Promise<ImageDataLike | null>;
}

export interface ReframeToolDeps {
  openFrames?: (src: string) => Promise<ReframeFrames>;
}

/** Prefix matching parsing target clip (same semantics as findItem of tools.ts/effect-tools.ts) */
function findItem(items: TimelineItem[], id: unknown): TimelineItem | null {
  const q = String(id ?? '');
  if (!q) return null;
  return items.find((it) => it.id === q || it.id.startsWith(q)) ?? null;
}

/** Use media src to create an off-screen <video>, wait for the metadata to be ready (get videoWidth/Height), and time out */
function loadVideo(src: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.crossOrigin = 'anonymous'; // Same source /media/uploads has no impact; avoid contaminating read pixels when crossing sources
    video.preload = 'auto';
    const cleanup = (): void => {
      video.removeEventListener('loadedmetadata', onOk);
      video.removeEventListener('error', onErr);
    };
    const onOk = (): void => {
      cleanup();
      resolve(video);
    };
    const onErr = (): void => {
      cleanup();
      reject(new Error(`auto_reframe: video failed to load (${src})`));
    };
    video.addEventListener('loadedmetadata', onOk, { once: true });
    video.addEventListener('error', onErr, { once: true });
    video.src = src;
    setTimeout(() => {
      if (video.readyState >= 1) onOk();
      else onErr();
    }, 8000);
  });
}

/** Clear all existing reframe keyframes for this clip (automatic reframe = full replacement, not superposition)*/
function clearReframe(ctx: AgentContext, item: TimelineItem): void {
  const kfs = item.zoom?.reframeCurve?.keyframes ?? [];
  for (const k of kfs) ctx.commands.removeReframeKeyframe(item.id, k.frame);
}

function detectOptions(item: TimelineItem, state: TimelineState, settings: ReframeSettings, srcWidth: number, srcHeight: number): DetectOptions {
  return {
    ...settings,
    durationInFrames: item.durationInFrames,
    fps: state.fps,
    dstAspect: state.width / state.height,
    srcInFrame: item.srcInFrame ?? 0,
    playbackRate: item.playbackRate,
    srcWidth,
    srcHeight,
  };
}

async function detectInBrowser(item: TimelineItem, ctx: AgentContext, settings: ReframeSettings): Promise<FocalResult> {
  const state = ctx.getState();
  const video = await loadVideo(item.src!);
  const size = { srcWidth: video.videoWidth || item.width || 0, srcHeight: video.videoHeight || item.height || 0 };
  const options = detectOptions(item, state, settings, size.srcWidth, size.srcHeight);

  // Geometry-first: when the visual-geometry cache (person/face segments) is
  // available, focal points come from subject centers — no pixel sampling,
  // robust on complex backgrounds. Falls back to the energy-grid heuristic.
  // Imported here so MediaPipe stays out of the server-side path.
  const [{ analyzeAssetGeometry }, { focalFramesFromGeometry }] = await Promise.all([
    import('../../geometry/visual-geometry'),
    import('../../reframe/geometry-focus'),
  ]);
  const asset = ctx.getDoc().assets.find((candidate) => candidate.src === item.src);
  const geometry = asset
    ? (await analyzeAssetGeometry(asset, undefined, { maxSamples: settings.maxSamples })).geometry
    : null;
  if (geometry?.segments.some((segment) => segment.zone.subject || segment.zone.face)) {
    return {
      keyframes: focalFramesFromGeometry(geometry, item.durationInFrames, state.fps, {
        ...options,
        magnification: magnificationForAspect(size.srcWidth, size.srcHeight, options.dstAspect),
      }),
      ...size,
      source: 'geometry',
    };
  }
  return { keyframes: await detectFocalPoints(video, options), ...size, source: 'energy-grid' };
}

async function detectFromFrames(item: TimelineItem, state: TimelineState, settings: ReframeSettings, frames: ReframeFrames): Promise<FocalResult> {
  const options = detectOptions(item, state, settings, frames.width, frames.height);
  return {
    keyframes: await detectFocalPoints((frame) => frames.sampleAt(sourceFrameAt(item, frame) / Math.max(1, state.fps)), options),
    srcWidth: frames.width,
    srcHeight: frames.height,
    source: 'energy-grid',
  };
}

export async function execReframeTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  return execReframeToolWithDeps(name, args, ctx);
}

export async function execReframeToolWithDeps(
  name: string,
  args: Args,
  ctx: AgentContext,
  deps: ReframeToolDeps = {},
): Promise<unknown> {
  if (name !== 'auto_reframe') return { error: `unknown tool ${name}` };

  // —— Boundary verification: without injected frames, pixel sampling requires a browser ——
  if (!deps.openFrames && (typeof document === 'undefined' || typeof HTMLVideoElement === 'undefined')) {
    return { error: 'auto_reframe requires a browser DOM to sample video pixels.' };
  }

  const state: TimelineState = ctx.getState();
  const videos = state.items.filter((it) => it.kind === 'video');
  const item = findItem(videos, args.itemId);
  if (!item) {
    return { error: `Video clip not found: ${args.itemId ?? '(missing itemId)'}`, available: videos.map((v) => ({ itemId: v.id, name: v.name })) };
  }
  if (!item.src) return { error: `Clip ${item.id} has no video source to sample (missing src)` };
  if (state.tracks?.[item.track]?.locked) return { error: `Track ${item.track} is locked` };

  // ——Parameter cleaning——
  const settings: ReframeSettings = {
    intervalFrames: Number.isFinite(Number(args.intervalFrames)) ? Math.max(1, Math.floor(Number(args.intervalFrames))) : undefined,
    sensitivity: Number.isFinite(Number(args.sensitivity)) ? Math.max(0, Math.min(1, Number(args.sensitivity))) : undefined,
    smooth: Number.isFinite(Number(args.smooth)) ? Math.max(0, Math.min(1, Number(args.smooth))) : undefined,
    maxSamples: Number.isFinite(Number(args.maxSamples)) ? Math.max(4, Math.floor(Number(args.maxSamples))) : undefined,
  };

  // Same aspect as source → reframe is a no-op (magnification ≈ 1); still write center keyframes so UI shows a curve.
  try {
    const { keyframes, srcWidth, srcHeight, source } = deps.openFrames
      ? await detectFromFrames(item, state, settings, await deps.openFrames(item.src))
      : await detectInBrowser(item, ctx, settings);

    if (!keyframes.length) {
      return { error: `auto_reframe: could not sample frames from clip ${item.id}. The video may be unreadable.`, keyframes: 0 };
    }

    const dstAspect = state.width / state.height;
    const magnification = magnificationForAspect(srcWidth, srcHeight, dstAspect);
    // The magnification fills the canvas from a contained frame: on a covered clip it would zoom twice.
    if ((item.transform?.fit ?? state.fit) === 'cover') ctx.commands.setItemTransform(item.id, { fit: 'contain' });
    // Only the overflowing axis can pan; moving off-center on the letterboxed one slides its bars into view.
    const wide = srcWidth / srcHeight >= dstAspect;
    // The focal point renders as a transform-origin: convert the subject position to the origin that centers it.
    const pan = (subject: number): number => (
      magnification > 1 ? Math.max(0, Math.min(1, (subject * magnification - 0.5) / (magnification - 1))) : subject
    );
    clearReframe(ctx, item);
    for (const k of keyframes) {
      ctx.commands.setReframeKeyframe(item.id, k.frame, wide ? pan(k.focalPointX) : 0.5, wide ? 0.5 : pan(k.focalPointY), k.magnification);
    }

    return {
      ok: true,
      itemId: item.id,
      keyframes: keyframes.length,
      magnification,
      dstAspect: Number(dstAspect.toFixed(4)),
      smooth: settings.smooth ?? DEFAULT_REFRAME_SMOOTH,
      source,
      note: source === 'geometry'
        ? 'Generated focus points from person and face geometry without sampling pixels.'
        : magnification <= 1.05
          ? 'Canvas and source aspect ratios are similar, so the crop factor is near 1. Keyframes are saved and will be more visible on a portrait canvas.'
          : 'Reframe keyframes saved. Use view_timeline_frames to check that the crop follows the subject.',
    };
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : 'auto_reframe failed' };
  }
}
