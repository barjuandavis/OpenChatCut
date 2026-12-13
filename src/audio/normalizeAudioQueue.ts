import type { TimelineItem, TimelineState } from '../editor/types';
import {
  commitAudioRenderOrRollback,
  normalizeClipAudio,
  rollbackAudioRenderReceipt,
  type AudioRenderReceipt,
} from './normalizeAudio';

export interface NormalizeAudioSelectionSummary {
  eligible: TimelineItem[];
  normalized: TimelineItem[];
  unnormalized: TimelineItem[];
  total: number;
  normalizedCount: number;
  allNormalized: boolean;
  mixed: boolean;
  nextEnabled: boolean;
}

export interface NormalizeAudioQueueProgress {
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  currentItemId: string | null;
  currentItemName: string | null;
}

export interface NormalizeAudioQueueResult {
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  cancelled: boolean;
  lastError: string | null;
}

export interface ClearNormalizedAudioResult {
  total: number;
  cleared: number;
  locked: number;
}

export function isNormalizeAudioEligible(item: TimelineItem): boolean {
  return (item.kind === 'audio' || item.kind === 'video') && Boolean(item.src);
}

export function summarizeNormalizeAudioSelection(
  items: readonly TimelineItem[],
): NormalizeAudioSelectionSummary {
  const eligible = items.filter(isNormalizeAudioEligible);
  const normalized: TimelineItem[] = [];
  const unnormalized: TimelineItem[] = [];
  for (const item of eligible) {
    if (item.normalizedAudioSrc) normalized.push(item);
    else unnormalized.push(item);
  }
  const total = eligible.length;
  const normalizedCount = normalized.length;
  const allNormalized = total > 0 && normalizedCount === total;
  const mixed = normalizedCount > 0 && normalizedCount < total;
  return {
    eligible,
    normalized,
    unnormalized,
    total,
    normalizedCount,
    allNormalized,
    mixed,
    nextEnabled: !allNormalized,
  };
}

export function clearNormalizedAudioSelection(options: {
  targetIds: readonly string[];
  liveState: TimelineState;
  commitBatch: (actions: Array<{ type: 'setNormalizedAudio'; id: string; src: undefined }>) => void;
}): ClearNormalizedAudioResult {
  const wanted = new Set(options.targetIds);
  const actions: Array<{ type: 'setNormalizedAudio'; id: string; src: undefined }> = [];
  let total = 0;
  let locked = 0;
  for (const item of options.liveState.items) {
    if (!wanted.has(item.id)) continue;
    if ((item.kind !== 'audio' && item.kind !== 'video') || !item.normalizedAudioSrc) continue;
    total += 1;
    if (options.liveState.tracks?.[item.track]?.locked) {
      locked += 1;
      continue;
    }
    actions.push({ type: 'setNormalizedAudio', id: item.id, src: undefined });
  }
  if (actions.length > 0) options.commitBatch(actions);
  return { total, cleared: actions.length, locked };
}

export async function runNormalizeAudioQueue(options: {
  targetIds: readonly string[];
  getLiveState: () => TimelineState;
  commitItem: (id: string, src: string | undefined) => void;
  errorMessage: (reason: 'deleted' | 'stale' | 'rejected') => string;
  normalizeFailureMessage?: string;
  isCancelled: () => boolean;
  isScopeValid?: () => boolean;
  onProgress?: (progress: NormalizeAudioQueueProgress) => void;
  normalizeClip?: (
    item: TimelineItem,
    fps: number,
    sourceDurationInFrames?: number,
  ) => Promise<AudioRenderReceipt>;
  rollbackMedia?: (created: { src: string; rollbackToken: string }) => Promise<void>;
  onRollbackError?: (error: unknown) => void;
}): Promise<NormalizeAudioQueueResult> {
  const {
    targetIds,
    getLiveState,
    commitItem,
    errorMessage,
    normalizeFailureMessage = 'Could not normalize audio. Check the clip and try again.',
    isCancelled,
    isScopeValid = () => true,
    onProgress,
    normalizeClip = normalizeClipAudio,
    rollbackMedia,
    onRollbackError,
  } = options;
  const total = targetIds.length;
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let cancelled = false;
  let lastError: string | null = null;

  const stopped = () => isCancelled() || !isScopeValid();
  const emit = (currentItemId: string | null, currentItemName: string | null) => {
    onProgress?.({ total, completed, failed, skipped, currentItemId, currentItemName });
  };

  for (const id of targetIds) {
    if (stopped()) {
      cancelled = true;
      break;
    }
    const startState = getLiveState();
    const before = startState.items.find((candidate) => candidate.id === id);
    if (!before || !isNormalizeAudioEligible(before) || before.normalizedAudioSrc) {
      skipped += 1;
      emit(null, null);
      continue;
    }
    if (startState.tracks?.[before.track]?.locked) {
      failed += 1;
      lastError = errorMessage('rejected');
      emit(null, null);
      continue;
    }

    emit(before.id, before.name);
    const sourceDurationInFrames = startState.assets?.find((asset) => asset.src === before.src)?.durationInFrames;

    // Allow the single in-flight render request to finish so we keep its rollbackToken
    // and can cleanly delete the server-side file if cancelled or if scope changed.
    let receipt: AudioRenderReceipt | undefined;
    try {
      receipt = await normalizeClip(before, startState.fps, sourceDurationInFrames);
    } catch {
      if (stopped()) {
        cancelled = true;
        break;
      }
      failed += 1;
      lastError = normalizeFailureMessage;
      emit(null, null);
      continue;
    }

    if (stopped()) {
      await rollbackAudioRenderReceipt(receipt, rollbackMedia, onRollbackError);
      cancelled = true;
      break;
    }

    try {
      await commitAudioRenderOrRollback({
        type: 'setNormalizedAudio',
        before,
        liveState: getLiveState(),
        receipt,
        commit: (src) => commitItem(before.id, src),
        errorMessage,
        rollbackMedia,
        onRollbackError,
      });
      completed += 1;
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error && error.message ? error.message : errorMessage('rejected');
    }
    emit(null, null);
  }

  return { total, completed, failed, skipped, cancelled, lastError };
}
