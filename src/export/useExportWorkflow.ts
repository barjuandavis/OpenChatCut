import { useRef, useState, useSyncExternalStore } from 'react';
import { useT } from '../i18n/locale';
import { createArtifactExporters } from './artifactExportOperations';
import {
  type BackgroundExportJobSetters,
  type BackgroundExportJob,
  isTerminalExportJob,
  type ExportJobStore,
} from './backgroundExportStore';
import { createExportVerifier } from './exportQaOperation';
import { createExportRunner } from './exportRunOperation';
import {
  ensureExportDestinationWritable,
  exportDestinationErrorMessage,
  exportDestinationTargetPath,
  requireExportDestination,
} from './exportDestination';
import type { ExportDestination } from './exportDestination';
import { immutableExportSnapshot } from './exportMediaPlan';
import { exportMediaExtension } from './exportMediaExtension';
import { materializeBlobMedia } from './materializeBlobMedia';
import {
  createServerExporter,
  rebindAndResumePersistedServerExport,
  retirePersistedServerExport,
} from './serverExportOperation';
import { createVideoExporter, resaveBrowserExport } from './videoExportOperation';
import { useExportDestination } from './useExportDestination';
import type {
  BrowserAbortRef,
  ExportDelivery,
  ExportEngineInfo,
  ExportOperationResult,
  ExportEngineReason,
  ExportProgress,
  ExportQaUiState,
  RenderEngine,
  Translate,
  UseExportWorkflowOptions,
  WorkflowOperations,
} from './exportWorkflowTypes';

export type {
  ExportPhase,
  ExportProgress,
  ExportQaUiState,
  ExportTab,
  RenderEngine,
} from './exportWorkflowTypes';

const COMMITTED_EXPORT = Object.freeze({ targetCommitted: true }) satisfies ExportOperationResult;

export function effectiveIncludeMg(
  includeMg: boolean,
  mgItems: ReadonlyArray<unknown>,
): boolean {
  return includeMg && mgItems.length > 0;
}

function createWorkflowOperations(
  options: UseExportWorkflowOptions,
  browserAbortRef: BrowserAbortRef,
  destination: ExportDestination,
  setters: BackgroundExportJobSetters,
  targetPath: string,
  t: Translate,
): WorkflowOperations {
  const verifyCompletedExport = createExportVerifier({ fps: options.fps, state: options.state, t, ...setters });
  // Dialog exports never run automatic QA; agents run it on demand via export_qa.
  const exportServer = createServerExporter({
    autoQaEnabled: false,
    destination,
    options,
    targetPath,
    t,
    verifyCompletedExport,
    ...setters,
  });
  const artifacts = createArtifactExporters({ destination, options, t, ...setters });
  const exportVideo = createVideoExporter({
    autoQaEnabled: false,
    browserAbortRef,
    destination,
    exportServerVideo: (signal) => exportServer('video', signal),
    options,
    verifyCompletedExport,
    t,
    ...setters,
  });
  return {
    exportAudio: async (signal) => { await exportServer('audio', signal); return COMMITTED_EXPORT; },
    exportMg: async (signal) => { await artifacts.exportMg(signal); return COMMITTED_EXPORT; },
    exportSubtitles: async (signal) => { await artifacts.exportSubtitles(signal); return COMMITTED_EXPORT; },
    exportVideo: async (signal) => { await exportVideo(signal); return COMMITTED_EXPORT; },
    exportXml: async (signal) => { await artifacts.exportXml(signal); return COMMITTED_EXPORT; },
  };
}

export function suggestedExportFilename(options: UseExportWorkflowOptions): string | undefined {
  if (options.tab === 'video') return `${options.base}.${exportMediaExtension('video', options.codec)}`;
  if (options.tab === 'audio') return `${options.base}.mp3`;
  if (options.tab === 'subtitles') return `${options.base}.${options.subtitleFormat}`;
  if (options.tab === 'xml' && !effectiveIncludeMg(options.includeMg, options.mgItems)) {
    const suffix = options.nleFormat === 'fcp_xml_resolve' ? 'resolve' : 'premiere';
    return `${options.base}-${suffix}.fcpxml`;
  }
  return undefined;
}

function snapshotWorkflowOptions(options: UseExportWorkflowOptions): UseExportWorkflowOptions {
  return Object.freeze({
    ...options,
    includeMg: effectiveIncludeMg(options.includeMg, options.mgItems),
    state: immutableExportSnapshot(options.state),
    ...(options.project ? { project: immutableExportSnapshot(options.project) } : {}),
    subtitleCaptions: immutableExportSnapshot(options.subtitleCaptions),
    mgItems: immutableExportSnapshot(options.mgItems),
  });
}

const EMPTY_WORKFLOW = {
  busy: null,
  clock: 0,
  delivery: null,
  engineInfo: null,
  engineReason: null,
  error: null,
  failure: null,
  progress: null,
  qa: null,
  renderEngine: 'idle',
} satisfies {
  busy: string | null;
  clock: number;
  delivery: ExportDelivery | null;
  engineInfo: ExportEngineInfo | null;
  engineReason: ExportEngineReason;
  error: string | null;
  failure: null;
  progress: ExportProgress | null;
  qa: ExportQaUiState | null;
  renderEngine: RenderEngine;
};
const RECOVERED_SERVER_EXPORT_PREFIX = 'server-export-';

export function initialExportDialogJobId(jobs: readonly BackgroundExportJob[]): string | null {
  // Reopening a finished export should offer a new export, while a render still
  // in progress must retain its progress/cancel controls. Keep failure feedback.
  const active = jobs.findLast((job) => !['completed', 'failed', 'cancelled'].includes(job.progress.phase));
  if (active) return active.id;
  const latest = jobs.at(-1);
  return latest?.progress.phase === 'completed' ? null : latest?.id ?? null;
}

function recoveredServerRenderId(jobId: string | null): string | null {
  return jobId?.startsWith(RECOVERED_SERVER_EXPORT_PREFIX)
    ? jobId.slice(RECOVERED_SERVER_EXPORT_PREFIX.length)
    : null;
}

/** A failed or cancelled job whose finished render can still be saved: "retry" must not render again. */
export function canResaveExport(job: Pick<BackgroundExportJob, 'delivery' | 'progress'> | undefined): boolean {
  return !!job?.delivery?.retained && (job.progress.phase === 'failed' || job.progress.phase === 'cancelled');
}

export function useExportWorkflow(options: UseExportWorkflowOptions, exportJobs: ExportJobStore) {
  const t = useT();
  const initialJobs = exportJobs.getSnapshot().jobs;
  const [viewedJobId, setViewedJobId] = useState<string | null>(() => initialExportDialogJobId(initialJobs));
  const [setupError, setSetupError] = useState<string | null>(null);
  const browserAbortRef = useRef<AbortController | null>(null);
  const jobSnapshot = useSyncExternalStore(exportJobs.subscribe, exportJobs.getSnapshot, exportJobs.getSnapshot);
  const viewedJob = viewedJobId ? jobSnapshot.jobs.find((job) => job.id === viewedJobId) : undefined;
  const state = viewedJob ?? EMPTY_WORKFLOW;
  const retained = viewedJob && isTerminalExportJob(viewedJob) ? viewedJob.delivery?.retained : undefined;
  // While a finished render waits to be saved, the destination is chosen for that file.
  const destinationState = useExportDestination(retained ? viewedJob?.label : suggestedExportFilename(options));

  const saveRetained = async (selected: ExportDestination) => {
    if (!viewedJob || !retained) return;
    setSetupError(null);
    try {
      const destination = await requireExportDestination(selected);
      const jobId = 'blob' in retained
        ? exportJobs.start({
          label: viewedJob.label,
          targetPath: null,
          execute: ({ signal, setters }) => resaveBrowserExport(
            { destination, t, ...setters }, viewedJob.label, retained, signal,
          ),
        })
        : await rebindAndResumePersistedServerExport({
          destination,
          exportJobs,
          renderId: retained.renderId,
          t,
          targetPath: exportDestinationTargetPath(destination, viewedJob.label),
        });
      // The new job owns the render now; the old row could only fail.
      exportJobs.dismiss(viewedJob.id);
      setViewedJobId(jobId);
    } catch (reason) {
      setSetupError(exportDestinationErrorMessage(reason, t));
    }
  };

  const run = async () => {
    if (state.busy) return;
    if (state.progress?.phase === 'completed') {
      options.onClose();
      return;
    }
    const suggestedFilename = suggestedExportFilename(options);
    const filename = suggestedFilename ?? `${options.base}-${options.tab}`;
    let targetPath: string;
    let capturedDestination: ExportDestination;
    try {
      capturedDestination = await requireExportDestination(destinationState.destinationFor(suggestedFilename));
      targetPath = exportDestinationTargetPath(capturedDestination, filename);
    } catch (error) {
      setSetupError(exportDestinationErrorMessage(error, t));
      return;
    }
    setSetupError(null);
    let capturedOptions = snapshotWorkflowOptions(options);
    const mediaPlanSnapshot = capturedOptions.project
      ? {
          ...capturedOptions.project,
          activeTimelineId: capturedOptions.timelineId ?? capturedOptions.project.activeTimelineId,
        }
      : capturedOptions.state;
    // The shared materialization preflight returns only a fully renderable
    // selected-timeline closure; any failed reachable blob rejects before a job.
    try {
      capturedOptions = await materializeBlobMedia(capturedOptions, { mediaPlanSnapshot });
    } catch (error) {
      setSetupError(exportDestinationErrorMessage(error, t));
      return;
    }
    // Last step before starting, so nothing that can still fail costs the user a finished render.
    const replacedRenderId = retained && 'renderId' in retained
      ? retained.renderId
      : recoveredServerRenderId(viewedJobId);
    if (replacedRenderId) {
      try {
        if (!await retirePersistedServerExport(replacedRenderId)) {
          setSetupError(t('This export is being recovered in another window. Please try again shortly.'));
          return;
        }
      } catch (error) {
        setSetupError(exportDestinationErrorMessage(error, t));
        return;
      }
    }
    if (viewedJob && retained) exportJobs.dismiss(viewedJob.id);
    const jobId = exportJobs.start({
      label: filename,
      targetPath,
      async execute({ signal, setters }) {
        const operations = createWorkflowOperations(
          capturedOptions,
          browserAbortRef,
          capturedDestination,
          setters,
          targetPath,
          t,
        );
        const execute = createExportRunner({
          busy: null,
          operations,
          options: capturedOptions,
          prepareDestination: () => ensureExportDestinationWritable(capturedDestination),
          progress: null,
          signal,
          targetPath,
          t,
          ...setters,
        });
        await execute();
      },
    });
    setViewedJobId(jobId);
  };
  const chooseDestination = async () => {
    setSetupError(null);
    try {
      const selected = await destinationState.chooseDestination();
      if (selected && canResaveExport(viewedJob)) await saveRetained(selected);
    } catch (reason) {
      setSetupError(exportDestinationErrorMessage(reason, t));
    }
  };

  return {
    autoQaEnabled: false, // Still required by ExportWorkflowModel, as is toggleAutoQa.
    busy: state.busy,
    canResave: canResaveExport(viewedJob),
    chooseDestination,
    choosingDestination: destinationState.choosingDestination,
    delivery: state.delivery,
    destination: destinationState.destination,
    engineInfo: state.engineInfo,
    engineReason: state.engineReason,
    cancelExport: () => {
      if (viewedJobId) exportJobs.cancel(viewedJobId);
      browserAbortRef.current?.abort();
    },
    cancelJob: (jobId: string) => { exportJobs.cancel(jobId); },
    clock: state.clock || Date.now(),
    // The latest action's own error wins over the job's earlier failure.
    error: setupError ?? state.error,
    failure: setupError ? null : state.failure,
    jobs: jobSnapshot.jobs,
    progress: state.progress,
    qa: state.qa,
    renderEngine: state.renderEngine,
    resetFeedback: () => {
      setSetupError(null);
      setViewedJobId(null);
    },
    resave: () => saveRetained(destinationState.destination),
    revealSaved: async () => {
      const saved = state.delivery?.saved;
      if (!saved?.destinationId) return;
      setSetupError(null);
      try {
        await window.openChatCutDesktop?.revealExport(saved.destinationId, saved.name);
      } catch {
        setSetupError(t("This export's folder is no longer available."));
      }
    },
    run,
    selectedJobId: viewedJob?.id ?? null,
    dismissJob: (jobId: string) => {
      if (exportJobs.dismiss(jobId) && viewedJobId === jobId) {
        setSetupError(null);
        setViewedJobId(null);
      }
    },
    clearFinishedJobs: () => {
      exportJobs.clearTerminal();
      if (viewedJobId && !exportJobs.getSnapshot().jobs.some((job) => job.id === viewedJobId)) {
        setSetupError(null);
        setViewedJobId(null);
      }
    },
    toggleAutoQa: () => undefined,
    viewJob: (jobId: string | null) => {
      setSetupError(null);
      setViewedJobId(jobId);
    },
  };
}
