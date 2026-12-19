export { SPEECH_QA_TOOL_SCHEMAS, SPEECH_QA_TOOL_NAMES } from './schemas/speech-qa-tools';
import type { AgentContext } from '../context';
import type { TimelineItem } from '../../editor/types';
import { detectSilenceSpansFromWaveform, type SilenceToolDeps } from './silence-tools';

type Args = Record<string, unknown>;

const EDGE_MARGIN_MS = 100;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function diffWords(expected: string, actual: string): { missingWords: string[]; extraWords: string[] } {
  const exp = tokenizeWords(expected);
  const act = tokenizeWords(actual);
  const actCounts = new Map<string, number>();
  for (const w of act) actCounts.set(w, (actCounts.get(w) ?? 0) + 1);
  const missingWords: string[] = [];
  for (const w of exp) {
    const left = actCounts.get(w) ?? 0;
    if (left > 0) actCounts.set(w, left - 1);
    else missingWords.push(w);
  }
  const expCounts = new Map<string, number>();
  for (const w of exp) expCounts.set(w, (expCounts.get(w) ?? 0) + 1);
  const extraWords: string[] = [];
  for (const w of act) {
    const left = expCounts.get(w) ?? 0;
    if (left > 0) expCounts.set(w, left - 1);
    else extraWords.push(w);
  }
  return { missingWords, extraWords };
}

function resolveTarget(args: Args, ctx: AgentContext): {
  src: string;
  assetId?: string;
  itemId?: string;
  transcriptText?: string;
} | { error: string } {
  const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : '';
  if (itemId) {
    const item = ctx.getState().items.find(
      (it): it is TimelineItem & { kind: 'audio' | 'video' } =>
        (it.kind === 'audio' || it.kind === 'video') && (it.id === itemId || it.id.startsWith(itemId)),
    );
    if (!item) return { error: `no audio/video clip ${itemId}` };
    if (!item.src) return { error: `clip ${item.id} has no media src` };
    const transcriptText = item.transcript?.length
      ? item.transcript.map((w) => w.text).join(' ').trim()
      : undefined;
    return { src: item.src, itemId: item.id, transcriptText };
  }
  const assetId = typeof args.assetId === 'string' ? args.assetId.trim() : '';
  if (assetId) {
    const asset = (ctx.getDoc().assets ?? []).find((a) => a.id === assetId || a.id.startsWith(assetId));
    if (!asset) return { error: `no asset ${assetId}` };
    if (!asset.src) return { error: `asset ${asset.id} has no media src` };
    return { src: asset.src, assetId: asset.id };
  }
  const src = typeof args.src === 'string' ? args.src.trim() : '';
  if (src) return { src };
  return { error: 'inspect_speech_take requires assetId, itemId, or src' };
}

export async function execSpeechQaToolWithDeps(
  name: string,
  args: Args,
  ctx: AgentContext,
  deps: SilenceToolDeps,
): Promise<unknown> {
  if (name !== 'inspect_speech_take') return { error: `unknown tool ${name}` };
  const target = resolveTarget(args, ctx);
  if ('error' in target) return target;
  if (!deps.loadWaveform) return { error: 'waveform loader unavailable' };

  const maxPauseSeconds = typeof args.maxPauseSeconds === 'number' && Number.isFinite(args.maxPauseSeconds)
    ? Math.min(10, Math.max(0.2, args.maxPauseSeconds))
    : 1.0;
  const thresholdDb = typeof args.thresholdDb === 'number' && Number.isFinite(args.thresholdDb)
    ? Math.min(-5, Math.max(-80, args.thresholdDb))
    : -35;
  const expectedText = typeof args.expectedText === 'string' && args.expectedText.trim()
    ? args.expectedText.trim()
    : undefined;

  try {
    const waveform = await deps.loadWaveform(target.src);
    const durationMs = waveform.durationMs;
    const durationSec = round2(durationMs / 1000);
    const allSpans = detectSilenceSpansFromWaveform(waveform, {
      thresholdDb,
      minSilenceMs: Math.round(maxPauseSeconds * 1000),
      padMs: 0,
    });
    const internalSpans = allSpans.filter(
      (span) => span.startMs > EDGE_MARGIN_MS && span.endMs < durationMs - EDGE_MARGIN_MS,
    );
    const longPauses = internalSpans.map((span) => ({
      startSec: round2(span.startMs / 1000),
      endSec: round2(span.endMs / 1000),
      durationSec: round2((span.endMs - span.startMs) / 1000),
    }));
    const maxInternalPauseSec = longPauses.reduce((max, p) => Math.max(max, p.durationSec), 0);

    // Estimate active speaking span (excluding leading/trailing silence).
    const edgeSpans = detectSilenceSpansFromWaveform(waveform, {
      thresholdDb,
      minSilenceMs: 150,
      padMs: 0,
    });
    const leadingMs = edgeSpans.find((s) => s.startMs <= EDGE_MARGIN_MS)?.endMs ?? 0;
    const trailing = [...edgeSpans].reverse().find((s) => s.endMs >= durationMs - EDGE_MARGIN_MS);
    const trailingMs = trailing ? Math.max(0, durationMs - trailing.startMs) : 0;
    const activeDurationSec = Math.max(0.1, (durationMs - leadingMs - trailingMs) / 1000);

    const rateSource = target.transcriptText ?? expectedText;
    const words = rateSource ? tokenizeWords(rateSource) : [];
    const wordsPerMinute = words.length > 0 ? Math.round((words.length / activeDurationSec) * 60) : undefined;
    const diff = expectedText && target.transcriptText
      ? diffWords(expectedText, target.transcriptText)
      : undefined;

    return {
      ok: true,
      ...(target.assetId ? { assetId: target.assetId } : {}),
      ...(target.itemId ? { itemId: target.itemId } : {}),
      src: target.src,
      durationSec,
      activeDurationSec: round2(activeDurationSec),
      maxPauseSeconds,
      hasLongPause: longPauses.length > 0,
      longPauseCount: longPauses.length,
      maxInternalPauseSec: round2(maxInternalPauseSec),
      longPauses,
      ...(words.length > 0 ? { wordCount: words.length, wordsPerMinute } : {}),
      ...(target.transcriptText ? { transcriptText: target.transcriptText } : {}),
      ...(diff ? { transcriptDiff: diff } : {}),
    };
  } catch (error) {
    return { error: `Speech take inspection failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
