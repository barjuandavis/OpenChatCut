import type { TimelineItem, TimelineState } from '../editor/types';
import {
  commitAudioRenderOrRollback,
  evaluateAudioRenderCommit,
  isNormalizeAudioOn,
  normalizationStale,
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
    if (isNormalizeAudioOn(item)) normalized.push(item);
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
    if ((item.kind !== 'audio' && item.kind !== 'video') || !isNormalizeAudioOn(item)) continue;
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

export interface NormalizeAudioQueueEntry {
  id: string;
  /** When true, re-normalize even if the clip already carries `normalizedAudioSrc` (e.g. after splitting). */
  force?: boolean;
}

/** Clips whose setting is on but whose render an edit outdated. A locked track cannot take the result yet. */
export function pendingNormalizeItems(state: Pick<TimelineState, 'items' | 'tracks'>): TimelineItem[] {
  return state.items.filter((item) => item.normalizeAudioPending
    && isNormalizeAudioEligible(item) && !state.tracks?.[item.track]?.locked);
}

const sameAudioSource = (a: TimelineItem, b: TimelineItem): boolean =>
  a.src === b.src && a.processedAudioSrc === b.processedAudioSrc
  && a.denoisedSrc === b.denoisedSrc && a.denoiseStrength === b.denoiseStrength;

/** The clip was edited while it rendered: is the result still wanted, and does it need another pass? */
function supersededRender(before: TimelineItem, liveState: TimelineState, receipt: AudioRenderReceipt): 'skip' | 'retry' | null {
  const live = liveState.items.find((candidate) => candidate.id === before.id);
  // Deleted, or the setting was turned off (undo, voice isolation) meanwhile.
  if (!live || (isNormalizeAudioOn(before) && !isNormalizeAudioOn(live))) return 'skip';
  if (evaluateAudioRenderCommit('setNormalizedAudio', before, liveState, receipt).reason !== 'stale') return null;
  if (live.normalizedAudioSrc) return 'skip'; // undo brought back a render that fits the clip
  return live.normalizeAudioPending || sameAudioSource(before, live) ? 'retry' : null;
}

/**
 * Detect clips produced by splitting a normalized audio/video clip.
 * Returns both halves (`[left.id, right.id]`) in timeline order so each half can
 * be freshly normalized for its own loudness window while keeping the parent audio
 * playing until the new render commits.
 */
export function detectNormalizedSplitIds(
  prevItems: readonly TimelineItem[],
  nextItems: readonly TimelineItem[],
): string[] {
  if (!prevItems.length || !nextItems.length) return [];
  const prevById = new Map(prevItems.map((item) => [item.id, item]));
  const shortenedByNorm = new Map<string, TimelineItem[]>();
  for (const item of nextItems) {
    const prev = prevById.get(item.id);
    if (!prev || !item.normalizedAudioSrc || !isNormalizeAudioEligible(item)) continue;
    if (prev.normalizedAudioSrc !== item.normalizedAudioSrc) continue;
    if (item.durationInFrames >= prev.durationInFrames) continue;
    const list = shortenedByNorm.get(item.normalizedAudioSrc) ?? [];
    list.push(item);
    shortenedByNorm.set(item.normalizedAudioSrc, list);
  }
  if (!shortenedByNorm.size) return [];
  const result = new Set<string>();
  for (const item of nextItems) {
    if (prevById.has(item.id) || !item.normalizedAudioSrc || !isNormalizeAudioEligible(item)) continue;
    const parents = shortenedByNorm.get(item.normalizedAudioSrc);
    const parent = parents?.find((candidate) => candidate.track === item.track && candidate.src === item.src);
    if (!parent) continue;
    result.add(parent.id);
    result.add(item.id);
  }
  return [...result];
}

export async function runNormalizeAudioQueue(options: {
  targetIds: readonly (string | NormalizeAudioQueueEntry)[];
  /** Optional dynamic pull callback so newly queued items (e.g. rapid splits) drain in the same run. */
  takePending?: () => NormalizeAudioQueueEntry[];
  getLiveState: () => TimelineState;
  commitItem: (id: string, src: string | undefined, startFrame?: number) => void;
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
    takePending,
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
  const queue: NormalizeAudioQueueEntry[] = targetIds.map((entry) =>
    typeof entry === 'string' ? { id: entry, force: false } : entry);
  let total = queue.length;
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  let cancelled = false;
  let lastError: string | null = null;

  const drainPending = (currentIndex: number) => {
    const extra = takePending?.();
    if (!extra?.length) return;
    for (const entry of extra) {
      let existing: NormalizeAudioQueueEntry | undefined;
      for (let i = currentIndex + 1; i < queue.length; i += 1) {
        if (queue[i]!.id === entry.id) {
          existing = queue[i];
          break;
        }
      }
      if (existing) {
        if (entry.force) existing.force = true;
      } else {
        queue.push({ ...entry });
        total += 1;
      }
    }
  };

  const stopped = () => isCancelled() || !isScopeValid();
  const emit = (currentItemId: string | null, currentItemName: string | null) => {
    onProgress?.({ total, completed, failed, skipped, currentItemId, currentItemName });
  };

  for (let index = 0; index < queue.length; index += 1) {
    drainPending(index - 1);
    if (stopped()) {
      cancelled = true;
      break;
    }
    const { id, force } = queue[index]!;
    const startState = getLiveState();
    const before = startState.items.find((candidate) => candidate.id === id);
    if (!before || !isNormalizeAudioEligible(before) || (!force && before.normalizedAudioSrc)) {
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
      drainPending(index);
      emit(null, null);
      continue;
    }

    if (stopped()) {
      await rollbackAudioRenderReceipt(receipt, rollbackMedia, onRollbackError);
      cancelled = true;
      break;
    }

    if (receipt?.src && before.normalizedAudioSrc === receipt.src) {
      const live = getLiveState().items.find((candidate) => candidate.id === before.id);
      if (live && live.normalizedAudioSrc === receipt.src && !normalizationStale(before, live)) {
        completed += 1;
        drainPending(index);
        emit(null, null);
        continue;
      }
    }

    const superseded = supersededRender(before, getLiveState(), receipt);
    if (superseded) {
      await rollbackAudioRenderReceipt(receipt, rollbackMedia, onRollbackError);
      drainPending(index);
      if (superseded === 'skip') skipped += 1;
      else if (queue.some((entry, i) => i > index && entry.id === id)) total -= 1; // that edit already queued it
      else queue.push({ id });
      emit(null, null);
      continue;
    }

    try {
      await commitAudioRenderOrRollback({
        type: 'setNormalizedAudio',
        before,
        liveState: getLiveState(),
        receipt,
        commit: (src, startFrame) => commitItem(before.id, src, startFrame),
        errorMessage,
        rollbackMedia,
        onRollbackError,
      });
      completed += 1;
      // Edits made while it rendered (volume, a move) queued the clip again, but this result fits them too.
      drainPending(index);
      for (let i = queue.length - 1; i > index; i -= 1) {
        if (queue[i]!.id !== id || queue[i]!.force) continue;
        queue.splice(i, 1);
        total -= 1;
      }
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error && error.message ? error.message : errorMessage('rejected');
    }
    drainPending(index);
    emit(null, null);
  }

  return { total, completed, failed, skipped, cancelled, lastError };
}
