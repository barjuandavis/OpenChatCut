import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import {
  clearNormalizedAudioSelection,
  detectNormalizedSplitIds,
  pendingNormalizeItems,
  runNormalizeAudioQueue,
  summarizeNormalizeAudioSelection,
  type NormalizeAudioQueueEntry,
} from '../audio/normalizeAudioQueue';
import { isNormalizeAudioOn } from '../audio/normalizeAudio';
import type { NormalizeAudioControlProps } from '../components/inspector/InspectorTypes';
import type { t as translate } from '../i18n/locale';
import { showAppToast } from '../ui/appToast';
import type { EditorCommands } from './store';
import type { ProjectDoc, TimelineItem, TimelineState } from './types';

type Translate = typeof translate;

interface UseEditorNormalizeAudioOptions {
  state: TimelineState;
  stateRef: MutableRefObject<TimelineState>;
  docRef: MutableRefObject<ProjectDoc>;
  commands: EditorCommands;
  projectId: string;
  timelineId: string;
  selectionKey: string;
  t: Translate;
}

interface ActiveQueueState {
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  currentItemId: string | null;
  currentItemName: string | null;
  cancelling: boolean;
}

interface ActiveRun {
  id: number;
  cancelled: boolean;
}

export function useEditorNormalizeAudio({
  state,
  stateRef,
  docRef,
  commands,
  projectId,
  timelineId,
  selectionKey,
  t,
}: UseEditorNormalizeAudioOptions): NormalizeAudioControlProps {
  const [queue, setQueue] = useState<ActiveQueueState | null>(null);
  const [errorState, setErrorState] = useState<{ selectionKey: string; message: string } | null>(null);
  const activeRunRef = useRef<ActiveRun | null>(null);
  const pendingQueueRef = useRef<NormalizeAudioQueueEntry[]>([]);
  // Last version of each pending clip that was queued: a failed one waits for its next edit, not every render.
  const attemptedRef = useRef<ReadonlyMap<string, TimelineItem>>(new Map());
  const prevSnapshotRef = useRef<{ projectId: string; timelineId: string; items: readonly TimelineItem[] }>({
    projectId,
    timelineId,
    items: state.items,
  });
  const runIdRef = useRef(0);
  const selectionKeyRef = useRef(selectionKey);
  const scopeRef = useRef({ projectId, timelineId });

  useEffect(() => {
    selectionKeyRef.current = selectionKey;
  }, [selectionKey]);

  useEffect(() => {
    scopeRef.current = { projectId, timelineId };
  }, [projectId, timelineId]);

  const error = errorState?.selectionKey === selectionKey ? errorState.message : null;

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      if (activeRunRef.current) activeRunRef.current.cancelled = true;
      activeRunRef.current = null;
      pendingQueueRef.current = [];
      attemptedRef.current = new Map();
      setQueue(null);
      setErrorState(null);
    };
  }, [projectId, timelineId]);

  const onCancel = useCallback(() => {
    if (!activeRunRef.current) return;
    activeRunRef.current.cancelled = true;
    pendingQueueRef.current = [];
    setQueue((current) => (current ? { ...current, cancelling: true } : current));
  }, []);

  const enqueueNormalize = useCallback(async (entries: readonly NormalizeAudioQueueEntry[]) => {
    if (!entries.length) return;
    if (activeRunRef.current && !activeRunRef.current.cancelled) {
      for (const entry of entries) {
        const existing = pendingQueueRef.current.find((item) => item.id === entry.id);
        if (existing) {
          if (entry.force) existing.force = true;
        } else {
          pendingQueueRef.current.push({ ...entry });
        }
      }
      return;
    }

    const originSelectionKey = selectionKeyRef.current;
    const expectedProjectId = scopeRef.current.projectId;
    const expectedTimelineId = docRef.current.activeTimelineId;
    setErrorState(null);

    const run: ActiveRun = { id: ++runIdRef.current, cancelled: false };
    activeRunRef.current = run;
    setQueue({
      total: entries.length,
      completed: 0,
      failed: 0,
      skipped: 0,
      currentItemId: null,
      currentItemName: null,
      cancelling: false,
    });

    try {
      const result = await runNormalizeAudioQueue({
        targetIds: entries,
        takePending: () => pendingQueueRef.current.splice(0, pendingQueueRef.current.length),
        getLiveState: () => stateRef.current,
        commitItem: (id, src, startFrame) => {
          const live = stateRef.current.items.find((item) => item.id === id);
          const refresh = live !== undefined && isNormalizeAudioOn(live);
          commands.batch([{ type: 'setNormalizedAudio', id, src, startFrame, refresh }], 'Normalize audio');
        },
        errorMessage: (reason) => reason === 'rejected'
          ? t('Clip is locked or cannot be updated.')
          : t('Clip changed. Try again.'),
        normalizeFailureMessage: t('Could not normalize audio. Check the clip and try again.'),
        isCancelled: () => run.cancelled || runIdRef.current !== run.id,
        isScopeValid: () => scopeRef.current.projectId === expectedProjectId
          && docRef.current.activeTimelineId === expectedTimelineId,
        onProgress: (progress) => {
          if (runIdRef.current !== run.id) return;
          setQueue((current) => ({
            ...progress,
            cancelling: current?.cancelling ?? run.cancelled,
          }));
        },
      });
      if (runIdRef.current !== run.id) return;
      setQueue(null);
      if (result.cancelled) {
        if (result.total > 1) {
          showAppToast(t('Audio normalization cancelled ({done} of {total} completed)', {
            done: result.completed,
            total: result.total,
          }));
        }
      } else if (result.failed > 0) {
        if (result.total === 1) {
          setErrorState({
            selectionKey: originSelectionKey,
            message: result.lastError ?? t('Could not normalize audio. Check the clip and try again.'),
          });
        } else {
          const msg = t('Normalized {done} of {total} clips ({failed} failed)', {
            done: result.completed,
            total: result.total,
            failed: result.failed,
          });
          setErrorState({ selectionKey: originSelectionKey, message: msg });
          showAppToast(msg, { error: true });
        }
      } else if (result.completed > 1) {
        showAppToast(t('Normalized audio for {n} clips', { n: result.completed }));
      }
    } finally {
      if (activeRunRef.current === run) activeRunRef.current = null;
      if (runIdRef.current === run.id) setQueue(null);
    }
  }, [commands, docRef, stateRef, t]);

  useEffect(() => {
    const prev = prevSnapshotRef.current;
    prevSnapshotRef.current = { projectId, timelineId, items: state.items };
    const sameTimeline = prev.projectId === projectId && prev.timelineId === timelineId;
    const splitIds = sameTimeline ? detectNormalizedSplitIds(prev.items, state.items) : [];
    // Pending clips come from the document, so opening a project or an undo picks them up too.
    const attempted = attemptedRef.current;
    const pending = pendingNormalizeItems({ items: state.items, tracks: state.tracks });
    attemptedRef.current = new Map(pending.map((item) => [item.id, item]));
    void enqueueNormalize([
      ...splitIds.map((id) => ({ id, force: true })),
      ...pending.filter((item) => attempted.get(item.id) !== item).map(({ id }) => ({ id })),
    ]);
  }, [enqueueNormalize, projectId, state.items, state.tracks, timelineId]);

  const onToggle = useCallback(async (items: readonly TimelineItem[], enabled: boolean) => {
    if (activeRunRef.current) return;
    const originSelectionKey = selectionKeyRef.current;
    setErrorState(null);

    if (!enabled) {
      const result = clearNormalizedAudioSelection({
        targetIds: items.map((item) => item.id),
        liveState: stateRef.current,
        commitBatch: (actions) => commands.batch(actions, 'Normalize audio'),
      });
      if (result.locked > 0 && result.cleared === 0) {
        setErrorState({ selectionKey: originSelectionKey, message: t('Clip is locked or cannot be updated.') });
      } else if (result.locked > 0) {
        showAppToast(
          t('Cleared audio normalization for {cleared} clips ({locked} locked)', {
            cleared: result.cleared,
            locked: result.locked,
          }),
          { error: true },
        );
      }
      return;
    }

    const summary = summarizeNormalizeAudioSelection(items);
    const targetIds = summary.unnormalized.map((item) => ({ id: item.id, force: false }));
    if (targetIds.length === 0) return;
    await enqueueNormalize(targetIds);
  }, [commands, enqueueNormalize, stateRef, t]);

  return useMemo(() => ({
    busy: queue !== null,
    total: queue?.total ?? 0,
    completed: queue?.completed ?? 0,
    failed: queue?.failed ?? 0,
    skipped: queue?.skipped ?? 0,
    cancelling: queue?.cancelling ?? false,
    error,
    onToggle,
    onCancel,
  }), [error, onCancel, onToggle, queue]);
}
