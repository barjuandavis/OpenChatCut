import { audibleTranscriptSegments } from '../editor/audioTranscriptGuard';
import { reduce } from '../editor/reduce';
import { itemEditOpts, itemWindow, keptSegments } from '../transcript/edit';
import { isWordDriven } from '../transcript/types';
import { sourceFrameAt } from '../editor/sourceLimit';
import type { TimelineItem, TimelineState } from '../editor/types';
import { deleteImportedServerMedia } from '../persist/mediaBlobStore';

export interface AudioRenderReceipt {
  src: string;
  startFrame?: number;
  rollbackToken?: string;
  created?: boolean;
}

/** Source-clock frame where `item.normalizedAudioSrc` starts (0 for legacy full-length WAVs). */
export function normalizedAudioOffsetFrame(
  item: Pick<TimelineItem, 'normalizedAudioSrc' | 'normalizedAudioStartFrame'>,
): number {
  if (!item.normalizedAudioSrc || !Number.isFinite(item.normalizedAudioStartFrame)) return 0;
  return Math.max(0, item.normalizedAudioStartFrame!);
}

/** The user's Normalize audio setting: stays on while an edited clip waits for its new render. */
export function isNormalizeAudioOn(item: Pick<TimelineItem, 'normalizedAudioSrc' | 'normalizeAudioPending'>): boolean {
  return Boolean(item.normalizedAudioSrc || item.normalizeAudioPending);
}

export type AudioRenderActionType = 'setProcessedAudio' | 'setNormalizedAudio';

export interface AudioRenderCommitDecision {
  ok: boolean;
  reason?: 'deleted' | 'stale' | 'rejected';
  rollback: boolean;
}

export function canRollbackAudioRender(
  receipt: AudioRenderReceipt | undefined,
): receipt is { src: string; rollbackToken: string; created: true } {
  return Boolean(
    receipt
    && receipt.created === true
    && typeof receipt.rollbackToken === 'string'
    && receipt.rollbackToken.length > 0
    && receipt.src.startsWith('/media/uploads/'),
  );
}

/** Decide whether a rendered audio receipt can commit to `liveState` or must be rolled back. */
export function evaluateAudioRenderCommit(
  type: AudioRenderActionType,
  before: TimelineItem,
  liveState: TimelineState,
  receipt: AudioRenderReceipt | undefined,
): AudioRenderCommitDecision {
  const live = liveState.items.find((candidate) => candidate.id === before.id);
  const rollback = canRollbackAudioRender(receipt);
  if (!live) return { ok: false, reason: 'deleted', rollback };
  const stale = live.src !== before.src
    || live.processedAudioSrc !== before.processedAudioSrc
    // Effects render from the source and replace normalization, so its background refresh must not void them.
    || (live.normalizedAudioSrc !== before.normalizedAudioSrc
      && !(type === 'setProcessedAudio' && isNormalizeAudioOn(before)))
    || live.denoisedSrc !== before.denoisedSrc
    || live.denoiseStrength !== before.denoiseStrength
    || (type === 'setNormalizedAudio' && normalizationStale(before, live));
  if (stale) return { ok: false, reason: 'stale', rollback };
  const next = reduce(liveState, { type, id: before.id, src: receipt?.src, startFrame: receipt?.startFrame });
  if (next === liveState) return { ok: false, reason: 'rejected', rollback };
  return { ok: true, rollback: false };
}

export async function rollbackAudioRenderReceipt(
  receipt: AudioRenderReceipt | undefined,
  rollbackMedia: (created: { src: string; rollbackToken: string }) => Promise<void> = deleteImportedServerMedia,
  onRollbackError: (error: unknown) => void = (error) => { console.warn('[audio-render] rollback failed', error); },
): Promise<boolean> {
  if (!canRollbackAudioRender(receipt)) return false;
  try {
    await rollbackMedia({ src: receipt.src, rollbackToken: receipt.rollbackToken });
    return true;
  } catch (error) {
    onRollbackError(error);
    return false;
  }
}

export async function commitAudioRenderOrRollback(options: {
  type: AudioRenderActionType;
  before: TimelineItem;
  liveState: TimelineState;
  receipt: AudioRenderReceipt | undefined;
  commit: (src: string | undefined, startFrame?: number) => void;
  errorMessage: (reason: 'deleted' | 'stale' | 'rejected') => string;
  rollbackMedia?: (created: { src: string; rollbackToken: string }) => Promise<void>;
  onRollbackError?: (error: unknown) => void;
}): Promise<void> {
  const decision = evaluateAudioRenderCommit(options.type, options.before, options.liveState, options.receipt);
  if (decision.ok) {
    try {
      options.commit(options.receipt?.src, options.receipt?.startFrame);
      return;
    } catch (error) {
      await rollbackAudioRenderReceipt(options.receipt, options.rollbackMedia, options.onRollbackError);
      throw error;
    }
  }
  if (decision.rollback) {
    await rollbackAudioRenderReceipt(options.receipt, options.rollbackMedia, options.onRollbackError);
  }
  throw new Error(options.errorMessage(decision.reason ?? 'rejected'));
}

/** Cutting a sped-up clip leaves its unmoved end a rounding error past the old one. */
const FRAME_EPSILON = 1e-6;

/** True when `after` can play audio that a normalization measured on `before` never saw. */
export function normalizationStale(before: TimelineItem, after: TimelineItem): boolean {
  return (before.playbackRate ?? 1) !== (after.playbackRate ?? 1)
    || sourceFrameAt(after, 0) < sourceFrameAt(before, 0) - FRAME_EPSILON
    || sourceFrameAt(after, after.durationInFrames) > sourceFrameAt(before, before.durationInFrames) + FRAME_EPSILON
    || before.transcript !== after.transcript || before.deletedWordIdx !== after.deletedWordIdx
    || before.silenceFrames !== after.silenceFrames || before.gapCapsMs !== after.gapCapsMs
    || before.transcriptPlayOrder !== after.transcriptPlayOrder || before.cutPadFrames !== after.cutPadFrames;
}

export async function normalizeClipAudio(
  item: TimelineItem,
  fps: number,
  sourceDurationInFrames?: number,
): Promise<AudioRenderReceipt> {
  const segments = isWordDriven(item)
    ? audibleTranscriptSegments(keptSegments(item.transcript, new Set(item.deletedWordIdx), fps, item.startFrame, {
      ...itemEditOpts(item), window: itemWindow(item),
    }), { durationInFrames: item.durationInFrames, deletedWordCount: item.deletedWordIdx?.length ?? 0, sourceDurationInFrames })
    : null;
  const baseStartFrame = sourceFrameAt(item, 0);
  const baseEndFrame = sourceFrameAt(item, item.durationInFrames);
  const startFrame = segments?.length
    ? Math.min(baseStartFrame, ...segments.map(({ srcStartFrame }) => srcStartFrame))
    : baseStartFrame;
  const endFrame = segments?.length
    ? Math.max(baseEndFrame, ...segments.map(({ srcEndFrame }) => srcEndFrame))
    : baseEndFrame;
  const response = await fetch('/api/normalize-audio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      src: item.processedAudioSrc ?? item.src,
      wet: item.processedAudioSrc ? undefined : item.denoisedSrc,
      strength: item.denoiseStrength,
      ranges: segments?.map(({ srcStartFrame, srcEndFrame }) => [srcStartFrame / fps, srcEndFrame / fps]),
      start: startFrame / fps,
      end: endFrame / fps,
    }),
  });
  if (!response.ok) throw new Error('Audio normalization failed');
  const body = await response.json() as { path?: unknown; rollbackToken?: unknown };
  if (typeof body.path !== 'string' || !body.path.startsWith('/media/uploads/')) throw new Error('Missing audio file');
  const rollbackToken = typeof body.rollbackToken === 'string' && body.rollbackToken ? body.rollbackToken : undefined;
  return { src: body.path, startFrame, ...(rollbackToken ? { rollbackToken } : {}), created: true };
}
