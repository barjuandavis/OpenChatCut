export { SILENCE_TOOL_SCHEMAS, SILENCE_TOOL_NAMES } from './schemas/silence-tools';
// remove_silence - delete dead air (silent segment): native WebAudio + VAD analysis, no network connection.
// detect_silence - read-only silence detection from cached peak envelope (ungated, works in browser + offline MCP).
import type { AgentContext } from '../context';
import type { TimelineItem } from '../../editor/types';
import type { Action } from '../../editor/reduce';
import { analyzeClipSilence, detectSilentSpans, type SilenceParams, type SilenceSpan } from '../../audio/silence';
import { sourceRevisionOf } from '../../editor/mediaSourceRevision';
import { vadSilenceRemovalEnabled } from '../../audio/vadPreference';
import { planSilenceRemoval, silenceRemovalBlocker, spansToLocalCuts } from '../../editor/silenceRebuild';
import type { WaveformPayload } from './loudness-tools';

type Args = Record<string, unknown>;

type SilenceTargetItem = TimelineItem & { kind: 'video' | 'audio' };

export interface SilenceToolDeps {
  loadWaveform?: (src: string) => Promise<WaveformPayload>;
}

function targetItems(ctx: AgentContext, itemId: unknown): SilenceTargetItem[] | { error: string } {
  const q = typeof itemId === 'string' ? itemId.trim() : '';
  const clips = ctx.getState().items.filter(
    (item): item is SilenceTargetItem => item.kind === 'video' || item.kind === 'audio',
  );
  if (!q) return clips;
  const match = clips.find((it) => it.id === q || it.id.startsWith(q));
  return match ? [match] : { error: `no audio/video clip ${q}` };
}

export async function browserFetchWaveform(src: string): Promise<WaveformPayload> {
  const res = await fetch(`/api/waveform?src=${encodeURIComponent(src)}&waveform=2`);
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? `waveform HTTP ${res.status}`);
  }
  return res.json() as Promise<WaveformPayload>;
}

/** Detect silent spans from a cached peak envelope (50ms RMS-pooled windows -> detectSilentSpans). */
export function detectSilenceSpansFromWaveform(
  waveform: WaveformPayload,
  params: SilenceParams = {},
): SilenceSpan[] {
  if (!waveform.peaks.length || waveform.peaksPerSecond <= 0) return [];
  const windowMs = 50;
  const binsPerWindow = Math.max(1, Math.round((waveform.peaksPerSecond * windowMs) / 1000));
  const actualWindowMs = (binsPerWindow / waveform.peaksPerSecond) * 1000;
  const env = new Float32Array(Math.ceil(waveform.peaks.length / binsPerWindow));
  for (let w = 0; w < env.length; w++) {
    const start = w * binsPerWindow;
    const end = Math.min(start + binsPerWindow, waveform.peaks.length);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const v = waveform.peaks[i] ?? 0;
      sumSq += v * v;
    }
    env[w] = Math.sqrt(sumSq / Math.max(1, end - start));
  }
  return detectSilentSpans(env, actualWindowMs, params);
}

function parseSilenceParams(args: Args): SilenceParams {
  return {
    thresholdDb: typeof args.thresholdDb === 'number' ? args.thresholdDb : undefined,
    minSilenceMs: typeof args.minSilenceMs === 'number' ? args.minSilenceMs : undefined,
    padMs: typeof args.padMs === 'number' ? args.padMs : undefined,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

async function execDetectSilence(args: Args, ctx: AgentContext, deps: SilenceToolDeps): Promise<unknown> {
  const params = parseSilenceParams(args);
  const loader = deps.loadWaveform ?? browserFetchWaveform;
  const assetId = typeof args.assetId === 'string' ? args.assetId.trim() : '';
  const srcArg = typeof args.src === 'string' ? args.src.trim() : '';

  if (assetId || srcArg) {
    let src = srcArg;
    let resolvedAssetId: string | undefined;
    if (assetId) {
      const asset = (ctx.getDoc().assets ?? []).find((a) => a.id === assetId || a.id.startsWith(assetId));
      if (!asset) return { error: `no asset ${assetId}` };
      if (!asset.src) return { error: `asset ${asset.id} has no media src` };
      src = asset.src;
      resolvedAssetId = asset.id;
    }
    try {
      const waveform = await loader(src);
      const spans = detectSilenceSpansFromWaveform(waveform, params);
      const formatted = spans.map((s) => ({
        startSec: round2(s.startMs / 1000),
        endSec: round2(s.endMs / 1000),
        durationSec: round2((s.endMs - s.startMs) / 1000),
      }));
      const totalSilenceSec = round2(spans.reduce((acc, s) => acc + (s.endMs - s.startMs) / 1000, 0));
      return {
        ok: true,
        results: [{
          ...(resolvedAssetId ? { assetId: resolvedAssetId } : {}),
          src,
          spans: formatted,
          totalSilenceSec,
        }],
      };
    } catch (e) {
      return { error: `Silence detection failed: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  const targets = targetItems(ctx, args.itemId);
  if ('error' in targets) return targets;
  const fps = ctx.getState().fps;
  const waveformCache = new Map<string, Promise<WaveformPayload>>();
  const results: Array<{
    itemId: string;
    kind: 'audio' | 'video';
    src: string;
    spans: Array<{ startSec: number; endSec: number; durationSec: number }>;
    totalSilenceSec: number;
  }> = [];
  const skipped: Array<{ itemId: string; note: string }> = [];

  for (const item of targets) {
    if (!item.src) {
      skipped.push({ itemId: item.id, note: 'no src' });
      continue;
    }
    try {
      if (!waveformCache.has(item.src)) waveformCache.set(item.src, loader(item.src));
      const waveform = await waveformCache.get(item.src)!;
      const sourceSpans = detectSilenceSpansFromWaveform(waveform, params);
      const localCuts = spansToLocalCuts(item, sourceSpans, fps);
      const spans = localCuts.map((c) => {
        const startSec = round2((item.startFrame + c.fromFrame) / fps);
        const endSec = round2((item.startFrame + c.toFrame) / fps);
        return { startSec, endSec, durationSec: round2(endSec - startSec) };
      });
      const totalSilenceSec = round2(spans.reduce((acc, s) => acc + s.durationSec, 0));
      results.push({ itemId: item.id, kind: item.kind, src: item.src, spans, totalSilenceSec });
    } catch (e) {
      skipped.push({ itemId: item.id, note: `Analysis failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  return {
    ok: true,
    results,
    ...(skipped.length ? { skipped } : {}),
  };
}

export async function execSilenceTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  return execSilenceToolWithDeps(name, args, ctx, {});
}

export async function execSilenceToolWithDeps(
  name: string,
  args: Args,
  ctx: AgentContext,
  deps: SilenceToolDeps = {},
): Promise<unknown> {
  if (name === 'detect_silence') return execDetectSilence(args, ctx, deps);
  if (name !== 'remove_silence') return { error: `unknown tool ${name}` };

  const dryRun = args.dryRun === true;
  const vadEnabled = vadSilenceRemovalEnabled();
  if (!vadEnabled && !dryRun) {
    return {
      ok: true,
      edited: [],
      note: 'VAD silence removal is disabled. To protect music, noise, and quiet speech, nothing was removed. Ask the user to enable Settings → Local models → Local transcription → Remove silence (local VAD) and retry, or use dryRun:true / detect_silence for read-only inspection.',
    };
  }
  const params = parseSilenceParams(args);
  const targets = targetItems(ctx, args.itemId);
  if ('error' in targets) return targets;
  const state = ctx.getState();
  const fps = state.fps;

  const skipped: Array<{ itemId: string; note: string }> = [];
  const edited: Array<{ itemId: string; removedSec: number; cuts: Array<{ fromSec: number; toSec: number }> }> = [];
  const allActions: Action[] = [];
  const spanCache = new Map<string, Promise<SilenceSpan[]>>();
  const waveformCache = new Map<string, Promise<WaveformPayload>>();
  const loader = deps.loadWaveform ?? browserFetchWaveform;
  const assetsBySrc = new Map((ctx.getDoc().assets ?? [])
    .filter((asset) => !!asset.src)
    .map((asset) => [asset.src, asset]));
  /** The number of frames deleted from the previous clip on the same track → Shift left by this amount before planning subsequent clips.*/
  const trackShift = new Map<string, number>();

  const ordered = [...targets].sort((a, b) => a.track === b.track ? a.startFrame - b.startFrame : String(a.track).localeCompare(String(b.track)));
  for (const item of ordered) {
    const blocker = silenceRemovalBlocker(item);
    if (blocker) {
      skipped.push({ itemId: item.id, note: blocker });
      continue;
    }
    try {
      let spans: SilenceSpan[];
      if (vadEnabled) {
        const asset = assetsBySrc.get(item.src!);
        const sourceRevision = sourceRevisionOf(asset ?? {
          src: item.src!,
          name: item.name,
          kind: item.kind,
          sourceRevision: item.sourceRevision,
          durationInFrames: item.durationInFrames,
        });
        const cacheKey = `${item.src!}:${sourceRevision}`;
        if (!spanCache.has(cacheKey)) {
          spanCache.set(cacheKey, analyzeClipSilence(item.src!, params, {
            assetId: asset?.id ?? item.id,
            sourceRevision,
            featureEnabled: true,
          }));
        }
        spans = await spanCache.get(cacheKey)!;
      } else {
        if (!waveformCache.has(item.src!)) waveformCache.set(item.src!, loader(item.src!));
        const waveform = await waveformCache.get(item.src!)!;
        spans = detectSilenceSpansFromWaveform(waveform, params);
      }
      const cuts = spansToLocalCuts(item, spans, fps);
      if (!cuts.length) continue;
      const shifted = { ...item, startFrame: item.startFrame - (trackShift.get(item.track) ?? 0) };
      const plan = planSilenceRemoval(shifted, cuts, () => crypto.randomUUID());
      if (!plan.actions.length) continue;
      allActions.push(...plan.actions);
      trackShift.set(item.track, (trackShift.get(item.track) ?? 0) + plan.removedFrames);
      edited.push({
        itemId: item.id,
        removedSec: round2(plan.removedFrames / fps),
        cuts: plan.cuts.map((c) => ({
          fromSec: round2(c.fromFrame / fps),
          toSec: round2(c.toFrame / fps),
        })),
      });
    } catch (e) {
      skipped.push({ itemId: item.id, note: `Analysis failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: vadEnabled ? 'vad' : 'waveform_envelope',
      wouldEdit: edited,
      ...(skipped.length ? { skipped } : {}),
    };
  }
  if (allActions.length) ctx.commands.batch(allActions, 'Remove silence');
  return {
    ok: true,
    edited,
    ...(skipped.length ? { skipped } : {}),
    ...(edited.length ? {} : { note: 'No silent intervals met the minimum duration.' }),
  };
}
