export { LOUDNESS_TOOL_SCHEMAS, LOUDNESS_TOOL_NAMES } from './schemas/loudness-tools';
import type { AgentContext } from '../context';
import type { TimelineItem } from '../../editor/types';
import { analyzeLoudnessBatch, gainForTarget } from '../../audio/loudness';
import { captureTimelineItemSource, validateTimelineItemSourceResult } from '../../editor/mediaSourceRevision';

// normalize_loudness - Normalize loudness (target default -14 LUFS, streaming platform standard).
// get_audio_waveform - Read-only cached peak envelope from /api/waveform (or direct server cache offline).
// measure_loudness   - Read-only BS.1770 / EBU R128 loudness via FFmpeg ebur128 (audio + video clips).

type Args = Record<string, unknown>;

const DEFAULT_TARGET_LUFS = -14;
const DEFAULT_MAX_BINS = 200;
const MIN_BINS = 10;
const MAX_BINS = 2000;

export interface WaveformPayload {
  peaks: number[];
  peaksPerSecond: number;
  durationMs: number;
}

export interface LoudnessMeasurementResult {
  hasAudio: boolean;
  durationMs: number;
  integratedLufs: number | null;
  thresholdLufs: number | null;
  lraLu: number | null;
  lraLowLufs: number | null;
  lraHighLufs: number | null;
  truePeakDbtp: number | null;
  momentaryMaxLufs: number | null;
  shortTermMaxLufs: number | null;
}

export interface LoudnessToolDeps {
  loadWaveform?: (src: string) => Promise<WaveformPayload>;
  measureLoudness?: (
    src: string,
    opts?: { startSec?: number; durationSec?: number },
  ) => Promise<LoudnessMeasurementResult>;
}

interface MediaTarget {
  src: string;
  itemId?: string;
  assetId?: string;
  kind?: string;
  defaultStartSec?: number;
  defaultDurationSec?: number;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Slice a peak array to [startSec, endSec] and max-pool down to <= maxBins. */
export function sliceWaveformWindow(
  waveform: WaveformPayload,
  opts: { startSec?: number; endSec?: number; maxBins?: number } = {},
) {
  const durationSec = Math.max(0, waveform.durationMs / 1000);
  const pps = waveform.peaksPerSecond > 0 ? waveform.peaksPerSecond : 100;
  const maxBins = Math.max(MIN_BINS, Math.min(MAX_BINS, Math.floor(opts.maxBins ?? DEFAULT_MAX_BINS)));
  const startSec = Math.max(0, Math.min(durationSec, opts.startSec ?? 0));
  const rawEnd = opts.endSec !== undefined ? opts.endSec : durationSec;
  const endSec = Math.max(startSec, Math.min(durationSec, rawEnd));

  if (!waveform.peaks.length || endSec <= startSec) {
    return {
      startSec: round3(startSec),
      endSec: round3(endSec),
      durationSec: round3(durationSec),
      peaksPerSecond: 0,
      totalBins: 0,
      peaks: [] as number[],
      peakMax: 0,
      peakDbfs: null as number | null,
    };
  }

  const startIdx = Math.max(0, Math.min(waveform.peaks.length - 1, Math.floor(startSec * pps)));
  const endIdx = Math.max(startIdx + 1, Math.min(waveform.peaks.length, Math.ceil(endSec * pps)));
  const sliced = waveform.peaks.slice(startIdx, endIdx);

  let peaks: number[];
  if (sliced.length <= maxBins) {
    peaks = sliced.map(round3);
  } else {
    peaks = [];
    const step = sliced.length / maxBins;
    for (let i = 0; i < maxBins; i++) {
      const from = Math.floor(i * step);
      const to = Math.max(from + 1, Math.floor((i + 1) * step));
      let peak = 0;
      for (let j = from; j < to && j < sliced.length; j++) {
        if (sliced[j]! > peak) peak = sliced[j]!;
      }
      peaks.push(round3(peak));
    }
  }

  let peakMax = 0;
  for (const p of peaks) if (p > peakMax) peakMax = p;
  const windowSec = Math.max(0.001, endSec - startSec);
  const peakDbfs = peakMax > 1e-6 ? round1(20 * Math.log10(peakMax)) : null;

  return {
    startSec: round3(startSec),
    endSec: round3(endSec),
    durationSec: round3(durationSec),
    peaksPerSecond: round3(peaks.length / windowSec),
    totalBins: peaks.length,
    peaks,
    peakMax: round3(peakMax),
    peakDbfs,
  };
}

function clipSourceWindow(item: TimelineItem, fps: number): { startSec?: number; durationSec?: number } {
  const safeFps = fps > 0 ? fps : 30;
  const startSec = typeof item.srcInFrame === 'number' && item.srcInFrame > 0
    ? item.srcInFrame / safeFps
    : 0;
  const rate = typeof item.playbackRate === 'number' && item.playbackRate > 0 ? item.playbackRate : 1;
  const durationSec = item.durationInFrames > 0
    ? (item.durationInFrames / safeFps) * rate
    : undefined;
  return { startSec, durationSec };
}

function resolveSingleMediaTarget(ctx: AgentContext, args: Args): MediaTarget | { error: string } {
  const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : '';
  const assetId = typeof args.assetId === 'string' ? args.assetId.trim() : '';
  const srcArg = typeof args.src === 'string' ? args.src.trim() : '';

  if (itemId) {
    const state = ctx.getState();
    const item = state.items.find(
      (it) => (it.kind === 'audio' || it.kind === 'video') && (it.id === itemId || it.id.startsWith(itemId)),
    );
    if (!item) return { error: `no audio/video clip ${itemId}` };
    if (!item.src) return { error: `clip ${item.id} has no media src` };
    const win = clipSourceWindow(item, state.fps);
    return {
      src: item.src,
      itemId: item.id,
      kind: item.kind,
      defaultStartSec: win.startSec,
      defaultDurationSec: win.durationSec,
    };
  }
  if (assetId) {
    const assets = ctx.getDoc().assets ?? [];
    const asset = assets.find((a) => a.id === assetId || a.id.startsWith(assetId));
    if (!asset) return { error: `no asset ${assetId}` };
    if (!asset.src) return { error: `asset ${asset.id} has no media src` };
    return { src: asset.src, assetId: asset.id, kind: asset.kind };
  }
  if (srcArg) {
    return { src: srcArg };
  }
  return { error: 'Provide itemId, assetId, or src.' };
}

function resolveMeasureTargets(ctx: AgentContext, args: Args): MediaTarget[] | { error: string } {
  if (args.itemId || args.assetId || args.src) {
    const one = resolveSingleMediaTarget(ctx, args);
    return 'error' in one ? one : [one];
  }
  const state = ctx.getState();
  const clips = state.items.filter((it) => (it.kind === 'audio' || it.kind === 'video') && !!it.src);
  return clips.map((item) => {
    const win = clipSourceWindow(item, state.fps);
    return {
      src: item.src!,
      itemId: item.id,
      kind: item.kind,
      defaultStartSec: win.startSec,
      defaultDurationSec: win.durationSec,
    };
  });
}

async function browserFetchWaveform(src: string): Promise<WaveformPayload> {
  const res = await fetch(`/api/waveform?src=${encodeURIComponent(src)}&waveform=2`);
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? `waveform HTTP ${res.status}`);
  }
  return res.json() as Promise<WaveformPayload>;
}

async function browserFetchLoudness(
  src: string,
  opts?: { startSec?: number; durationSec?: number },
): Promise<LoudnessMeasurementResult> {
  const qs = new URLSearchParams({ src });
  if (opts?.startSec !== undefined && opts.startSec > 0) qs.set('startSec', String(opts.startSec));
  if (opts?.durationSec !== undefined && opts.durationSec > 0) qs.set('durationSec', String(opts.durationSec));
  const res = await fetch(`/api/loudness?${qs.toString()}`);
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? `loudness HTTP ${res.status}`);
  }
  return res.json() as Promise<LoudnessMeasurementResult>;
}

/** Target audio clip collection: given the itemId, only find that one (prefix matching), otherwise all audio clips on the timeline. */
function findAudioItems(ctx: AgentContext, itemId: unknown) {
  const audioItems = ctx.getState().items.filter((it) => it.kind === 'audio');
  const q = itemId === undefined || itemId === null ? '' : String(itemId);
  if (!q) return audioItems;
  const match = audioItems.find((it) => it.id === q || it.id.startsWith(q));
  return match ? [match] : [];
}

async function execGetAudioWaveform(args: Args, ctx: AgentContext, deps: LoudnessToolDeps): Promise<unknown> {
  const target = resolveSingleMediaTarget(ctx, args);
  if ('error' in target) return target;

  const loader = deps.loadWaveform ?? browserFetchWaveform;
  try {
    const raw = await loader(target.src);
    const startSec = typeof args.startSec === 'number' && Number.isFinite(args.startSec)
      ? args.startSec
      : target.defaultStartSec;
    const defaultEndSec = target.defaultStartSec !== undefined && target.defaultDurationSec !== undefined
      ? target.defaultStartSec + target.defaultDurationSec
      : undefined;
    const endSec = typeof args.endSec === 'number' && Number.isFinite(args.endSec)
      ? args.endSec
      : defaultEndSec;
    const maxBins = typeof args.maxBins === 'number' && Number.isFinite(args.maxBins)
      ? args.maxBins
      : DEFAULT_MAX_BINS;
    const sliced = sliceWaveformWindow(raw, { startSec, endSec, maxBins });
    return {
      ok: true,
      ...(target.itemId ? { itemId: target.itemId } : {}),
      ...(target.assetId ? { assetId: target.assetId } : {}),
      ...(target.kind ? { kind: target.kind } : {}),
      src: target.src,
      ...sliced,
    };
  } catch (e) {
    return { error: `Waveform extraction failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function execMeasureLoudness(args: Args, ctx: AgentContext, deps: LoudnessToolDeps): Promise<unknown> {
  const targets = resolveMeasureTargets(ctx, args);
  if ('error' in targets) return targets;
  if (targets.length === 0) {
    return { ok: true, measurements: [], note: 'No audio or video clips on the timeline' };
  }

  const measurer = deps.measureLoudness ?? browserFetchLoudness;
  const overrideStart = typeof args.startSec === 'number' && Number.isFinite(args.startSec) ? args.startSec : undefined;
  const overrideDur = typeof args.durationSec === 'number' && Number.isFinite(args.durationSec) ? args.durationSec : undefined;

  const measurements: Array<Record<string, unknown>> = [];
  const skipped: Array<{ itemId?: string; assetId?: string; src: string; note: string }> = [];

  for (const target of targets) {
    try {
      const startSec = overrideStart ?? target.defaultStartSec;
      const durationSec = overrideDur ?? target.defaultDurationSec;
      const measured = await measurer(target.src, { startSec, durationSec });
      measurements.push({
        ...(target.itemId ? { itemId: target.itemId } : {}),
        ...(target.assetId ? { assetId: target.assetId } : {}),
        ...(target.kind ? { kind: target.kind } : {}),
        src: target.src,
        ...measured,
      });
    } catch (e) {
      skipped.push({
        ...(target.itemId ? { itemId: target.itemId } : {}),
        ...(target.assetId ? { assetId: target.assetId } : {}),
        src: target.src,
        note: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return {
    ok: true,
    measurements,
    ...(skipped.length > 0 ? { skipped } : {}),
  };
}

export async function execLoudnessTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  return execLoudnessToolWithDeps(name, args, ctx, {});
}

export async function execLoudnessToolWithDeps(
  name: string,
  args: Args,
  ctx: AgentContext,
  deps: LoudnessToolDeps = {},
): Promise<unknown> {
  if (name === 'get_audio_waveform') return execGetAudioWaveform(args, ctx, deps);
  if (name === 'measure_loudness') return execMeasureLoudness(args, ctx, deps);
  if (name !== 'normalize_loudness') return { error: `unknown tool ${name}` };

  const target = typeof args.target === 'number' && Number.isFinite(args.target) ? args.target : DEFAULT_TARGET_LUFS;
  const items = findAudioItems(ctx, args.itemId);
  if (items.length === 0) {
    return args.itemId
      ? { error: `no audio clip ${args.itemId}` }
      : { ok: true, normalized: [], target, note: 'No audio clips on the timeline' };
  }

  const normalized: { itemId: string; measuredLufs: number; gain: number }[] = [];
  const skipped: { itemId: string; note: string }[] = [];
  const doc = ctx.getDoc();
  const snapshots = items.map((item) => captureTimelineItemSource(item, doc.assets));
  const analyses = await analyzeLoudnessBatch(snapshots.map((snapshot) => snapshot.src).filter(Boolean));
  for (const snapshot of snapshots) {
    if (!snapshot.src) {
      skipped.push({ itemId: snapshot.itemId, note: 'no src' });
      continue;
    }
    try {
      const analysis = analyses.get(snapshot.src)!;
      if (analysis.status === 'rejected') throw analysis.reason;
      const current = ctx.getState().items.find((item) => item.id === snapshot.itemId);
      if (ctx.getDoc().activeTimelineId !== doc.activeTimelineId || validateTimelineItemSourceResult(snapshot, current, ctx.getDoc().assets, snapshot.sourceRevision).status === 'stale') {
        skipped.push({ itemId: snapshot.itemId, note: 'Source changed. Try again.' });
        continue;
      }
      const measuredLufs = analysis.value;
      const gain = gainForTarget(measuredLufs, target);
      ctx.commands.setItemVolume(snapshot.itemId, gain);
      normalized.push({ itemId: snapshot.itemId, measuredLufs, gain });
    } catch (e) {
      skipped.push({ itemId: snapshot.itemId, note: `Decoding failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  return { ok: true, normalized, target, ...(skipped.length > 0 ? { skipped } : {}) };
}
