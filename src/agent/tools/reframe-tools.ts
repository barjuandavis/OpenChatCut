export { REFRAME_TOOL_SCHEMAS, REFRAME_TOOL_NAMES } from './schemas/reframe-tools';
import type { AgentContext } from '../context';
import type { TimelineItem, TimelineState } from '../../editor/types';
import {
  DEFAULT_REFRAME_SMOOTH,
  detectFocalPoints,
  magnificationForAspect,
} from '../../reframe/detect';
import { focalFramesFromGeometry } from '../../reframe/geometry-focus';
import { analyzeAssetGeometry } from '../../geometry/visual-geometry';

// auto_reframe — Custom tool.
// reframe originally only had the "write/render" infrastructure (builtin:zoom + reserved
// __openchatcutReframeCurve = ReframeCurveV1), there is no "sample video → detect subject → automatically generate key frames"
// Agent tool. This tool connects the heuristic detection of src/reframe/detect.ts to EditorCore:
// Sampling target video → detect focus every intervalFrames → write frame by frame setReframeKeyframe,
// Let a cropping window like 16:9→9:16 follow the subject. Pixel sampling can only be run in the browser (headless and graceful error reporting).

type Args = Record<string, unknown>;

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

export async function execReframeTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  if (name !== 'auto_reframe') return { error: `unknown tool ${name}` };

  // —— Boundary verification: environment (pixel sampling requires a browser) ——
  if (typeof document === 'undefined' || typeof HTMLVideoElement === 'undefined') {
    return { error: 'auto_reframe requires a browser DOM to sample video pixels.' };
  }

  const state: TimelineState = ctx.getState();
  const videos = state.items.filter((it) => it.kind === 'video');
  const item = findItem(videos, args.itemId);
  if (!item) {
    return { error: `Video clip not found: ${args.itemId ?? '(missing itemId)'}`, available: videos.map((v) => ({ itemId: v.id, name: v.name })) };
  }
  if (!item.src) return { error: `Clip ${item.id} has no video source to sample (missing src)` };

  // ——Parameter cleaning——
  const intervalFrames = Number.isFinite(Number(args.intervalFrames)) ? Math.max(1, Math.floor(Number(args.intervalFrames))) : undefined;
  const sensitivity = Number.isFinite(Number(args.sensitivity)) ? Math.max(0, Math.min(1, Number(args.sensitivity))) : undefined;
  const smooth = Number.isFinite(Number(args.smooth)) ? Math.max(0, Math.min(1, Number(args.smooth))) : undefined;
  const maxSamples = Number.isFinite(Number(args.maxSamples)) ? Math.max(4, Math.floor(Number(args.maxSamples))) : undefined;
  const dstAspect = state.height > 0 ? state.width / state.height : 16 / 9;

  // Same aspect as source → reframe is a no-op (magnification ≈ 1); still write center keyframes so UI shows a curve.
  try {
    const video = await loadVideo(item.src);
    const srcWidth = video.videoWidth || item.width || undefined;
    const srcHeight = video.videoHeight || item.height || undefined;

    // Geometry-first: when the visual-geometry cache (person/face segments) is
    // available, focal points come from subject centers — no pixel sampling,
    // robust on complex backgrounds. Falls back to the energy-grid heuristic.
    const asset = item.src ? ctx.getDoc().assets.find((candidate) => candidate.src === item.src) : undefined;
    const geometryResult = asset
      ? await analyzeAssetGeometry(asset, undefined, { maxSamples })
      : undefined;
    const geometry = geometryResult?.geometry;
    const usedGeometry = Boolean(geometry && geometry.segments.some((segment) => segment.zone.subject || segment.zone.face));
    const magnification = magnificationForAspect(srcWidth ?? 0, srcHeight ?? 0, dstAspect);

    const keyframes = usedGeometry
      ? focalFramesFromGeometry(geometry!, item.durationInFrames, state.fps, {
        srcInFrame: item.srcInFrame ?? 0,
        playbackRate: item.playbackRate,
        intervalFrames,
        maxSamples,
        smooth,
        magnification,
      })
      : await detectFocalPoints(video, {
        durationInFrames: item.durationInFrames,
        fps: state.fps,
        dstAspect,
        srcInFrame: item.srcInFrame ?? 0,
        playbackRate: item.playbackRate,
        intervalFrames,
        sensitivity,
        smooth,
        maxSamples,
        srcWidth,
        srcHeight,
      });

    if (!keyframes.length) {
      return { error: `auto_reframe: could not sample frames from clip ${item.id}. The video may be unreadable.`, keyframes: 0 };
    }

    clearReframe(ctx, item);
    for (const k of keyframes) ctx.commands.setReframeKeyframe(item.id, k.frame, k.focalPointX, k.focalPointY, k.magnification);

    return {
      ok: true,
      itemId: item.id,
      keyframes: keyframes.length,
      magnification,
      dstAspect: Number(dstAspect.toFixed(4)),
      smooth: smooth ?? DEFAULT_REFRAME_SMOOTH,
      source: usedGeometry ? 'geometry' : 'energy-grid',
      note: usedGeometry
        ? 'Generated focus points from person and face geometry without sampling pixels.'
        : magnification <= 1.05
          ? 'Canvas and source aspect ratios are similar, so the crop factor is near 1. Keyframes are saved and will be more visible on a portrait canvas.'
          : 'Reframe keyframes saved. Use view_timeline_frames to check that the crop follows the subject.',
    };
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : 'auto_reframe failed' };
  }
}
