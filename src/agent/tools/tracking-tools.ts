export { TRACKING_TOOL_SCHEMAS, TRACKING_TOOL_NAMES } from './schemas/tracking-tools';
import type { AgentContext } from '../context';
import type { TimelineItem } from '../../editor/types';
import { analyzeMotion } from '../../tracking/analyzeMotion';
import { buildTrackingKeyframeActions, type TrackingApplyMode } from '../../tracking/keyframeActions';
import type { TrackingRegion, TrackingRequest, TrackingResult } from '../../tracking/types';

type Args = Record<string, unknown>;

export interface TrackingToolDeps {
  analyze?: (request: TrackingRequest) => Promise<TrackingResult>;
}

function findItem(items: TimelineItem[], id: unknown): TimelineItem | null {
  const q = typeof id === 'string' ? id.trim() : '';
  if (!q) return null;
  const exact = items.find((it) => it.id === q);
  if (exact) return exact;
  const matches = items.filter((it) => it.id.startsWith(q));
  return matches.length === 1 ? matches[0]! : null;
}

function parseRegion(raw: unknown): TrackingRegion | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'region must be an object {x, y, width, height} in normalized 0..1 coordinates' };
  }
  const obj = raw as Record<string, unknown>;
  const x = typeof obj.x === 'number' && Number.isFinite(obj.x) ? obj.x : NaN;
  const y = typeof obj.y === 'number' && Number.isFinite(obj.y) ? obj.y : NaN;
  const width = typeof obj.width === 'number' && Number.isFinite(obj.width) ? obj.width : NaN;
  const height = typeof obj.height === 'number' && Number.isFinite(obj.height) ? obj.height : NaN;
  if (!(x >= 0 && x < 1 && y >= 0 && y < 1 && width > 0 && height > 0 && x + width <= 1.001 && y + height <= 1.001)) {
    return { error: 'region {x, y, width, height} must lie within 0..1 normalized bounds with positive width and height' };
  }
  return {
    x,
    y,
    width: Math.min(width, 1 - x),
    height: Math.min(height, 1 - y),
  };
}

export async function execTrackingTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  return execTrackingToolWithDeps(name, args, ctx, {});
}

export async function execTrackingToolWithDeps(
  name: string,
  args: Args,
  ctx: AgentContext,
  deps: TrackingToolDeps = {},
): Promise<unknown> {
  if (name !== 'track_subject') return { error: `unknown tool ${name}` };

  const state = ctx.getState();
  const source = findItem(state.items, args.itemId);
  if (!source) return { error: `Clip ${String(args.itemId ?? '')} not found` };
  if (source.kind !== 'video' || !source.src) {
    return { error: `track_subject requires a video clip with media src (got ${source.kind})` };
  }

  const region = parseRegion(args.region);
  if ('error' in region) return region;

  const mode: TrackingApplyMode = args.mode === 'stabilize' ? 'stabilize' : 'follow';
  const minConfidence = typeof args.minConfidence === 'number' && Number.isFinite(args.minConfidence)
    ? Math.max(0.1, Math.min(0.99, args.minConfidence))
    : undefined;

  let target: TimelineItem | null = null;
  if (args.targetItemId !== undefined && String(args.targetItemId).trim() !== '') {
    target = findItem(state.items, args.targetItemId);
    if (!target) return { error: `Target clip ${String(args.targetItemId)} not found` };
    if (target.kind === 'audio') return { error: 'Cannot apply visual tracking keyframes to an audio clip' };
  } else if (mode === 'stabilize') {
    target = source;
  }
  if (target && state.tracks?.[target.track]?.locked) {
    return { error: `Target track ${target.track} is locked` };
  }

  const runner = deps.analyze ?? analyzeMotion;
  let result: TrackingResult;
  try {
    result = await runner({
      src: source.src,
      fps: state.fps || 30,
      srcInFrame: source.srcInFrame ?? 0,
      durationInFrames: source.durationInFrames,
      playbackRate: source.playbackRate ?? 1,
      region,
      minConfidence,
    });
  } catch (e) {
    return { error: `Subject tracking failed: ${e instanceof Error ? e.message : String(e)}` };
  }

  let keyframesApplied = 0;
  if (target) {
    const actions = buildTrackingKeyframeActions({
      state,
      source,
      target,
      result,
      mode,
    });
    if (actions.length > 0) {
      ctx.commands.batch(actions, mode === 'stabilize' ? 'Stabilize subject' : 'Track subject');
      keyframesApplied = actions.filter((a) => a.type === 'setKeyframe').length;
    }
  }

  const step = Math.max(1, Math.ceil(result.points.length / 25));
  const pointsSample = result.points
    .filter((_, idx) => idx % step === 0 || idx === result.points.length - 1)
    .map((p) => ({
      frame: p.frame,
      x: Math.round(p.x * 1000) / 1000,
      y: Math.round(p.y * 1000) / 1000,
      confidence: Math.round(p.confidence * 1000) / 1000,
    }));

  return {
    ok: true,
    itemId: source.id,
    ...(target ? { targetItemId: target.id } : {}),
    mode,
    processedFrames: result.processedFrames,
    totalFrames: result.totalFrames,
    trackedPoints: result.points.length,
    averageConfidence: Math.round(result.averageConfidence * 1000) / 1000,
    stoppedBecauseLost: result.stoppedBecauseLost,
    keyframesApplied,
    pointsSample,
  };
}
