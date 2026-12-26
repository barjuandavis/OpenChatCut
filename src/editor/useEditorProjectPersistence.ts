import { useCallback, useEffect, useRef } from 'react';
import type { PlayerRef } from '@remotion/player';
import { enqueueVisualAnalysis } from '../agent/progress/visual-analysis-jobs';
import { hasUnsavedTake } from '../audio/unsavedTake';
import { useT } from '../i18n/locale';
import { pendingAutosaveAfterObservation, recoverFailedAutosave } from '../persist/autosaveRecovery';
import { acknowledgeIngestedGenerationResults, resumeOpenGenerationJobs } from '../persist/jobRegistryStore';
import { thumbKey } from '../components/dashboard/thumbKey';
import {
  flushProjectSaves,
  hasPendingProjectSaves,
  hasProjectSaveFailure,
  listProjects,
  saveProject,
  saveProjectThumb,
} from '../persist/projectStore';
import type { ProjectSaveResult } from '../persist/projectStoreCoordinators';
import { showAppToast } from '../ui/appToast';
import { registerStorageSaveBarrier } from '../persist/storageRelocation';
import { flushChatWritesChecked } from '../persist/chat-persist';
import type { EditorCommands } from './store';
import type { ProjectDoc, TimelineState } from './types';

type MutableRef<T> = { current: T };

interface EditorProjectPersistenceOptions {
  projectId: string;
  doc: ProjectDoc;
  commands: Pick<EditorCommands, 'addAsset'>;
  stateRef: MutableRef<TimelineState>;
  docRef: MutableRef<ProjectDoc>;
  playerRef: MutableRef<PlayerRef | null>;
  flushBeforeLeaveRef: MutableRef<() => Promise<boolean>>;
  onHome: () => void;
}

interface PendingSave {
  projectId: string;
  doc: ProjectDoc;
}

function usePendingSaveQueue(): {
  unsavedRef: MutableRef<PendingSave | null>;
  enqueuePendingSave: () => Promise<ProjectSaveResult> | null;
} {
  const t = useT();
  const unsavedRef = useRef<PendingSave | null>(null);
  const latestSaveAttemptRef = useRef(0);
  const saveFailureShownRef = useRef(false);
  const observeSave = useCallback((result: ProjectSaveResult): void => {
    if (result.status === 'failed') {
      if (!saveFailureShownRef.current) {
        showAppToast(t('Project save failed. Retry before closing or switching projects.'), { error: true });
        saveFailureShownRef.current = true;
      }
      return;
    }
    saveFailureShownRef.current = false;
  }, [t]);
  const enqueuePendingSave = useCallback((): Promise<ProjectSaveResult> | null => {
    const pending = unsavedRef.current;
    if (!pending) return null;
    unsavedRef.current = null;
    const attempt = ++latestSaveAttemptRef.current;
    const saving = saveProject(pending.projectId, pending.doc);
    void saving.then((result) => {
      if (result.status === 'failed') {
        unsavedRef.current = recoverFailedAutosave({
          currentUnsaved: unsavedRef.current,
          failedSnapshot: pending,
          failedAttempt: attempt,
          latestEnqueuedAttempt: latestSaveAttemptRef.current,
        });
      } else if (result.status === 'saved') {
        void acknowledgeIngestedGenerationResults(pending.projectId, pending.doc.assets ?? []);
      }
      observeSave(result);
    });
    return saving;
  }, [observeSave]);
  return { unsavedRef, enqueuePendingSave };
}

const POSTER_MAX_WIDTH = 640;

function isVisibleElement(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0;
}

function isFrameBlank(data: Uint8ClampedArray): boolean {
  const pixelCount = data.length / 4;
  if (pixelCount === 0) return true;
  const step = Math.max(1, Math.floor(pixelCount / 64));
  for (let i = 0; i < pixelCount; i += step) {
    const offset = i * 4;
    if (data[offset + 3] > 0 && (data[offset] > 4 || data[offset + 1] > 4 || data[offset + 2] > 4)) {
      return false;
    }
  }
  return true;
}

function capturePlayerPoster(player: PlayerRef | null): string | null {
  try {
    const container = player?.getContainerNode?.();
    if (!container) return null;
    let best: { el: HTMLCanvasElement | HTMLVideoElement; srcW: number; srcH: number; area: number; isCanvas: boolean } | null = null;
    for (const node of container.querySelectorAll('canvas, video')) {
      if (!isVisibleElement(node)) continue;
      const rect = node.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (node instanceof HTMLVideoElement) {
        if (node.readyState < 2 || node.videoWidth <= 0 || node.videoHeight <= 0) continue;
        if (!best || area > best.area) {
          best = { el: node, srcW: node.videoWidth, srcH: node.videoHeight, area, isCanvas: false };
        }
      } else if (node instanceof HTMLCanvasElement) {
        if (node.width <= 0 || node.height <= 0) continue;
        if (!best || area > best.area || (area === best.area && !best.isCanvas)) {
          best = { el: node, srcW: node.width, srcH: node.height, area, isCanvas: true };
        }
      }
    }
    if (!best) return null;
    const width = Math.min(POSTER_MAX_WIDTH, best.srcW);
    const height = Math.max(2, Math.round((best.srcH / best.srcW) * width) & ~1);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(best.el, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    if (isFrameBlank(pixels)) return null;
    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    return dataUrl.startsWith('data:image/jpeg;base64,') && dataUrl.length > 100 ? dataUrl : null;
  } catch {
    return null;
  }
}

function useEditorAutosave(
  projectId: string,
  doc: ProjectDoc,
  playerRef: MutableRef<PlayerRef | null>,
): () => Promise<boolean> {
  const t = useT();
  const { unsavedRef, enqueuePendingSave } = usePendingSaveQueue();
  const previousDocumentRef = useRef<PendingSave | null>(null);
  useEffect(() => {
    const next = { projectId, doc };
    const pending = pendingAutosaveAfterObservation(previousDocumentRef.current, next);
    previousDocumentRef.current = next;
    unsavedRef.current = pending;
    if (pending === null) return undefined;
    const timer = setTimeout(() => { enqueuePendingSave(); }, 500);
    return () => clearTimeout(timer);
  }, [doc, enqueuePendingSave, projectId, unsavedRef]);
  const flushBeforeLeave = useCallback(async (): Promise<boolean> => {
    if (hasUnsavedTake()) {
      showAppToast(t('Your voiceover take is not saved yet. Save or discard it before leaving this project.'), { error: true });
      return false;
    }
    enqueuePendingSave();
    const result = await flushProjectSaves(projectId);
    if (!result.ok) {
      showAppToast(t('The project is still unsaved, so navigation was blocked. Keep editing to retry.'), { error: true });
      return false;
    }
    const posterDataUrl = capturePlayerPoster(playerRef.current);
    if (posterDataUrl) {
      void listProjects({ includeDeleted: true }).then((projects) => {
        const meta = projects.find((entry) => entry.id === projectId);
        if (meta) return saveProjectThumb(projectId, thumbKey(meta.updatedAt), posterDataUrl);
        return undefined;
      }).catch(() => undefined);
    }
    return true;
  }, [enqueuePendingSave, playerRef, projectId, t]);
  useBrowserSaveGuards(projectId, enqueuePendingSave);
  return flushBeforeLeave;
}

function useBrowserSaveGuards(projectId: string, enqueuePendingSave: () => unknown): void {
  useEffect(() => {
    const flushWithoutWaiting = (): void => {
      enqueuePendingSave();
      void flushProjectSaves(projectId);
    };
    const blockUnfinishedSave = (event: BeforeUnloadEvent): void => {
      enqueuePendingSave();
      if (!hasUnsavedTake() && !hasPendingProjectSaves(projectId) && !hasProjectSaveFailure(projectId)) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', blockUnfinishedSave);
    window.addEventListener('pagehide', flushWithoutWaiting);
    return () => {
      window.removeEventListener('beforeunload', blockUnfinishedSave);
      window.removeEventListener('pagehide', flushWithoutWaiting);
      flushWithoutWaiting();
    };
  }, [enqueuePendingSave, projectId]);
}

function useGenerationJobResume(
  projectId: string,
  commands: Pick<EditorCommands, 'addAsset'>,
  stateRef: MutableRef<TimelineState>,
  docRef: MutableRef<ProjectDoc>,
): void {
  useEffect(() => {
    let alive = true;
    void (async () => {
      await acknowledgeIngestedGenerationResults(projectId, docRef.current.assets ?? []).catch(() => undefined);
      if (!alive) return;
      await resumeOpenGenerationJobs(projectId, {
        getState: () => stateRef.current,
        onAsset: (asset) => {
          if (!alive) return;
          if ((docRef.current.assets ?? []).some((candidate) => candidate.id === asset.id || candidate.src === asset.src)) return;
          commands.addAsset(asset);
          if (asset.kind !== 'audio') enqueueVisualAnalysis(asset);
        },
        timeoutSeconds: 180,
      });
    })();
    return () => { alive = false; };
  }, [projectId, commands, stateRef, docRef]);
}

function useActiveTimelineSeek(activeTimelineId: string, playerRef: MutableRef<PlayerRef | null>): void {
  const firstTimelineRef = useRef(true);
  useEffect(() => {
    if (firstTimelineRef.current) {
      firstTimelineRef.current = false;
      return;
    }
    playerRef.current?.seekTo(0);
  }, [activeTimelineId, playerRef]);
}

export function useEditorProjectPersistence({
  projectId,
  doc,
  commands,
  stateRef,
  docRef,
  playerRef,
  flushBeforeLeaveRef,
  onHome,
}: EditorProjectPersistenceOptions): { handleHome: () => Promise<void> } {
  const flushBeforeLeave = useEditorAutosave(projectId, doc, playerRef);
  useEffect(() => registerStorageSaveBarrier(async () => {
    if (!await flushBeforeLeave()) return false;
    await flushChatWritesChecked(projectId);
    return true;
  }), [flushBeforeLeave, projectId]);
  flushBeforeLeaveRef.current = flushBeforeLeave;
  useGenerationJobResume(projectId, commands, stateRef, docRef);
  useActiveTimelineSeek(doc.activeTimelineId, playerRef);

  const handleHome = useCallback(async (): Promise<void> => {
    if (await flushBeforeLeave()) onHome();
  }, [flushBeforeLeave, onHome]);

  return { handleHome };
}
