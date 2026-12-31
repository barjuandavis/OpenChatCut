import {
  isTerminalExportJob,
  type BackgroundExportJob,
  type BackgroundExportJobSetters,
  type ExportJobStore,
} from './backgroundExportStore';
import { isAbortError } from './browserExport';
import { recordExport } from '../persist/exportHistoryStore';
import {
  ensureExportDestinationWritable,
  ExportDestinationError,
  exportDestinationErrorMessage,
  savedExport,
  writeUrlToDestination,
  type ExportDestination,
} from './exportDestination';
import { recordExportPerformance } from './exportRoutePlanner';
import { exportMediaExtension } from './exportMediaExtension';
import {
  createExportFailure,
  exportFailureFrom,
} from './exportFailure';
import { createExportVerifier } from './exportQaOperation';
import {
  checkServerExportDelivery,
  claimServerExportDelivery,
  hasServerExportDestinationAuthority,
  listServerExportJobs,
  markServerExportDeliveryAmbiguous,
  markServerExportOutputReady,
  markServerExportTargetCommitted,
  rebindServerExportJob,
  releaseServerExportDelivery,
  renewServerExportDelivery,
  type PersistedServerExportJob,
  type ServerExportDeliveryClaim,
} from './serverExportRecovery';
import {
  isServerRenderError,
  pollExport,
  renderCompleted,
  retireAndDeleteExportJob,
  ServerRenderError,
  type ExportCodec,
  type ExportFormat,
  type ServerExportContext,
} from './serverExportRenderOperation';
import type {
  ExportJobResult,
  Translate,
  UseExportWorkflowOptions,
} from './exportWorkflowTypes';
export { isServerRenderError, ServerRenderError };

function updateActualEngine(context: ServerExportContext, completed: ExportJobResult): void {
  if (!completed.encoder) return;
  context.setEngineInfo(completed.encoder);
  if (completed.encoderFallbackReason) context.setEngineReason(completed.encoderFallbackReason);
}

async function writeCompletedWithLease(
  context: ServerExportContext,
  filename: string,
  path: string,
  renderId: string,
  claim: ServerExportDeliveryClaim,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let renewing = false;
  const heartbeat = setInterval(() => {
    if (renewing || controller.signal.aborted) return;
    renewing = true;
    void renewServerExportDelivery(renderId, claim)
      .then((active) => {
        if (!active) controller.abort(new Error('This window lost control of export recovery.'));
      })
      .catch((error: unknown) => controller.abort(error))
      .finally(() => { renewing = false; });
  }, 40_000);
  try {
    return await writeUrlToDestination(context.destination, filename, path, controller.signal);
  } finally {
    clearInterval(heartbeat);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function saveCompleted(
  context: ServerExportContext,
  format: ExportFormat,
  codec: ExportCodec,
  completed: ExportJobResult,
  renderId: string,
  claim: ServerExportDeliveryClaim,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  context.setBusy(context.t('Saving…'));
  context.setProgress((current) => current ? {
    ...current,
    phase: 'downloading',
    percent: 99,
    detail: context.t('Writing to the selected destination'),
  } : current);
  const renewed = await renewServerExportDelivery(renderId, claim);
  if (!renewed || !await checkServerExportDelivery(renderId, renewed)) {
    throw new ExportDestinationError('This window lost control of export recovery. Please try again.');
  }
  signal?.throwIfAborted();
  const ext = exportMediaExtension(format, codec);
  const filename = completed.name ?? `${context.options.base}.${ext}`;
  const ambiguousDownload = context.destination.type === 'downloads';
  context.beginTargetCommit();
  let targetCommitted = false;
  let written: string;
  try {
    if (ambiguousDownload) await markServerExportDeliveryAmbiguous(renderId, renewed);
    if (!await checkServerExportDelivery(renderId, renewed)) {
      throw new ExportDestinationError('This window lost control of export recovery. Please try again.');
    }
    written = await writeCompletedWithLease(
      context,
      filename,
      completed.path!,
      renderId,
      renewed,
      signal,
    );
    // A browser download cannot be confirmed, so its recovery record stays ambiguous and the
    // server copy is kept, but the file has left this app: the job can no longer be cancelled.
    if (!ambiguousDownload) {
      await markServerExportTargetCommitted(renderId, renewed);
      targetCommitted = true;
    }
    context.markTargetCommitted();
  } catch (error) {
    if (!targetCommitted) context.endTargetCommit();
    throw error;
  }
  context.setProgress((current) => current ? { ...current, outputSize: completed.sizeBytes } : current);
  const saved = savedExport(context.destination, written);
  // An unconfirmed download stays retained: the user may have cancelled the browser's Save dialog.
  if (saved) context.setDelivery({ saved });
  void recordExport({
    name: written,
    ...saved,
    format,
    codec,
    sizeBytes: completed.sizeBytes,
    createdAt: Date.now(),
  });
  return targetCommitted;
}

/**
 * The user cancelled this save, so reopening the project must offer the render instead of writing it.
 * Best effort: without the mark, the render is still kept.
 */
async function requireChoiceAfterCancel(renderId: string, held: ServerExportDeliveryClaim | null): Promise<void> {
  const claim = held ?? await claimServerExportDelivery(renderId);
  if (!claim) return;
  try {
    await markServerExportDeliveryAmbiguous(renderId, claim);
  } finally {
    if (!held) await releaseServerExportDelivery(renderId, claim);
  }
}

function recordServerPerformance(context: ServerExportContext, completed: ExportJobResult, startedAt: number): void {
  if (!completed.encoder || !completed.width || !completed.height) return;
  recordExportPerformance(completed.encoder, {
    width: completed.width,
    height: completed.height,
    frames: Math.max(1, Math.round((completed.durationSeconds ?? 0) * (completed.fps ?? context.options.fps))),
    elapsedMs: performance.now() - startedAt,
  });
}

/** The file is already delivered, so neither a QA failure nor a cancel may change the export's outcome. */
async function verifyDelivered(
  context: ServerExportContext,
  completed: ExportJobResult,
  signal?: AbortSignal,
): Promise<void> {
  if (!context.autoQaEnabled || signal?.aborted) return;
  await context.verifyCompletedExport(completed, signal).catch(() => undefined);
}

async function exportMedia(
  context: ServerExportContext,
  format: ExportFormat,
  signal?: AbortSignal,
): Promise<ExportJobResult> {
  if (format === 'video') context.setRenderEngine('server');
  const codec = format === 'audio' ? 'mp3' : context.options.codec;
  const startedAt = performance.now();
  const { renderId, completed } = await renderCompleted(context, format, codec, signal);
  context.setDelivery({ retained: { renderId } });
  let targetCommitted = false;
  let claim: ServerExportDeliveryClaim | null = null;
  try {
    if (format === 'video') updateActualEngine(context, completed);
    signal?.throwIfAborted();
    claim = await claimServerExportDelivery(renderId);
    if (!claim) throw new ExportDestinationError('This export is being recovered in another window. Please try again shortly.');
    targetCommitted = await saveCompleted(context, format, codec, completed, renderId, claim, signal);
    await releaseServerExportDelivery(renderId, claim).catch(() => undefined);
    claim = null;
    if (format === 'video') {
      recordServerPerformance(context, completed, startedAt);
      await verifyDelivered(context, completed, signal);
    }
    return completed;
  } catch (error) {
    if (signal?.aborted && !targetCommitted) await requireChoiceAfterCancel(renderId, claim).catch(() => undefined);
    throw error;
  } finally {
    if (claim) await releaseServerExportDelivery(renderId, claim).catch(() => undefined);
    if (targetCommitted) {
      await retireAndDeleteExportJob(renderId).catch(() => false);
    }
  }
}

export function createServerExporter(context: ServerExportContext) {
  return (format: ExportFormat, signal?: AbortSignal) => exportMedia(context, format, signal);
}

const RECOVERED_SERVER_EXPORT_PREFIX = 'server-export-';

interface ResumePersistedServerExportsOptions {
  exportJobs: ExportJobStore;
  projectId: string;
  t: Translate;
}

const UNCONFIRMED_SAVE = 'This export finished rendering, but the save was not confirmed.';
const RESELECT_RECOVERY_DESTINATION = 'Access to the export destination has expired. Select the export location again and retry.';

function recoveredContext(
  record: PersistedServerExportJob,
  destination: ExportDestination,
  setters: BackgroundExportJobSetters,
  t: Translate,
): ServerExportContext {
  const options: UseExportWorkflowOptions = {
    state: record.state,
    projectName: 'Recovered export',
    projectId: record.projectId,
    base: record.base,
    tab: record.format,
    codec: record.codec === 'mp3' ? 'h264' : record.codec,
    resolution: '1080p',
    fps: record.fps,
    subtitleFormat: 'srt',
    subtitleCaptions: null,
    nleFormat: 'fcp_xml',
    includeMg: false,
    mgItems: [],
    onClose: () => undefined,
  };
  return {
    autoQaEnabled: record.autoQaEnabled,
    destination,
    options,
    targetPath: record.targetPath,
    t,
    verifyCompletedExport: createExportVerifier({
      fps: record.fps,
      state: record.state,
      t,
      ...setters,
    }),
    ...setters,
  };
}

async function runRecoveredServerExport(
  record: PersistedServerExportJob,
  setters: BackgroundExportJobSetters,
  signal: AbortSignal,
  t: Translate,
  initialClaim: ServerExportDeliveryClaim | null = null,
): Promise<void> {
  let claim = initialClaim;
  let targetCommitted = record.stage === 'target-committed';
  let rendered = record.stage !== 'polling';
  setters.setBusy(t('Resuming export…'));
  setters.setRenderEngine(record.format === 'video' ? 'server' : 'idle');
  try {
    if (targetCommitted) {
      setters.markTargetCommitted();
    } else {
      setters.setDelivery({ retained: { renderId: record.renderId } });
      if (record.stage === 'delivery-ambiguous') {
        throw new ExportDestinationError(UNCONFIRMED_SAVE);
      }
      if (!hasServerExportDestinationAuthority(record.destination)) {
        throw new ExportDestinationError(RESELECT_RECOVERY_DESTINATION);
      }
      const context = recoveredContext(record, record.destination, setters, t);
      const startedAt = performance.now();
      signal.throwIfAborted();
      await ensureExportDestinationWritable(record.destination).catch((error: unknown) => {
        if (record.destination.type === 'browser-directory' || record.destination.type === 'browser-file') {
          throw new ExportDestinationError(RESELECT_RECOVERY_DESTINATION);
        }
        throw error;
      });
      const completed = await pollExport(context, record.renderId, signal);
      rendered = true;
      if (record.stage === 'polling') await markServerExportOutputReady(record.renderId, claim ?? undefined);
      if (record.format === 'video') updateActualEngine(context, completed);
      signal.throwIfAborted();
      claim ??= await claimServerExportDelivery(record.renderId);
      if (!claim) throw new ExportDestinationError('This export is being recovered in another window. Please try again shortly.');
      targetCommitted = await saveCompleted(
        context,
        record.format,
        record.codec,
        completed,
        record.renderId,
        claim,
        signal,
      );
      await releaseServerExportDelivery(record.renderId, claim).catch(() => undefined);
      claim = null;
      if (record.format === 'video') {
        recordServerPerformance(context, completed, startedAt);
        await verifyDelivered(context, completed, signal);
      }
    }
    setters.setProgress((current) => current ? {
      ...current,
      phase: 'completed',
      percent: 100,
      finishedAt: Date.now(),
    } : current);
  } catch (reason) {
    if (isServerRenderError(reason)) setters.setDelivery(null);
    if (signal.aborted && !targetCommitted) {
      if (rendered) {
        await requireChoiceAfterCancel(record.renderId, claim).catch(() => undefined);
      } else {
        // Nothing finished to keep: stop the render. A live claim would block retiring it.
        setters.setDelivery(null);
        if (claim) await releaseServerExportDelivery(record.renderId, claim).catch(() => undefined);
        claim = null;
        await retireAndDeleteExportJob(record.renderId).catch(() => false);
      }
    }
    const cancelled = isAbortError(reason);
    const existing = exportFailureFrom(reason);
    const message = exportDestinationErrorMessage(reason, t);
    const failure = existing ?? createExportFailure({
      stage: cancelled ? 'cancel' : reason instanceof ExportDestinationError ? 'destination' : 'render',
      code: cancelled ? 'export_cancelled'
        : reason instanceof ExportDestinationError ? 'export_destination_failed' : 'export_failed',
      retryable: !cancelled,
      targetPath: record.targetPath,
      message: cancelled ? t('Export cancelled') : message,
    });
    setters.setFailure(failure);
    setters.setError(failure.message);
    setters.setProgress((current) => current ? {
      ...current,
      phase: cancelled ? 'cancelled' : 'failed',
      finishedAt: Date.now(),
    } : current);
  } finally {
    if (claim) await releaseServerExportDelivery(record.renderId, claim).catch(() => undefined);
    if (targetCommitted) {
      await retireAndDeleteExportJob(record.renderId).catch(() => false);
    }
    setters.setBusy(null);
  }
}

/** Reattach this editor to durable server renders accepted before a browser refresh. */
export async function resumePersistedServerExports({
  exportJobs,
  projectId,
  t,
}: ResumePersistedServerExportsOptions): Promise<void> {
  const records = await listServerExportJobs(projectId);
  for (const record of records) {
    exportJobs.recover({
      id: `${RECOVERED_SERVER_EXPORT_PREFIX}${record.renderId}`,
      label: record.label,
      targetPath: record.targetPath,
      createdAt: record.createdAt,
      sourceSignature: record.sourceSignature,
      execute: ({ signal, setters }) => runRecoveredServerExport(record, setters, signal, t),
    });
  }
}

interface RebindPersistedServerExportOptions {
  destination: ExportDestination;
  exportJobs: ExportJobStore;
  renderId: string;
  t: Translate;
  targetPath: string;
}

export async function rebindAndResumePersistedServerExport({
  destination,
  exportJobs,
  renderId,
  t,
  targetPath,
}: RebindPersistedServerExportOptions): Promise<string> {
  const claim = await claimServerExportDelivery(renderId);
  if (!claim) throw new ExportDestinationError('This export is being recovered in another window. Please try again shortly.');
  let rebound: PersistedServerExportJob;
  try {
    rebound = await rebindServerExportJob(renderId, destination, targetPath, claim);
  } catch (error) {
    await releaseServerExportDelivery(renderId, claim).catch(() => undefined);
    throw error;
  }
  return exportJobs.start({
    label: rebound.label,
    // No target path here: the store would hand back a running export with the same target instead of
    // starting this delivery, and the destination write already refuses a target that is in use.
    targetPath: null,
    sourceSignature: rebound.sourceSignature,
    execute: ({ signal, setters }) => runRecoveredServerExport(rebound, setters, signal, t, claim),
  });
}

export async function retirePersistedServerExport(renderId: string): Promise<boolean> {
  return retireAndDeleteExportJob(renderId);
}

/** The server render a finished job still holds on to, if any. */
export function unresolvedServerRenderId(job: BackgroundExportJob | undefined): string | null {
  const retained = job?.delivery?.retained;
  if (retained) return 'renderId' in retained ? retained.renderId : null;
  return job && job.progress.phase !== 'completed' && job.id.startsWith(RECOVERED_SERVER_EXPORT_PREFIX)
    ? job.id.slice(RECOVERED_SERVER_EXPORT_PREFIX.length)
    : null;
}

/** Remove a finished job along with its server render, so it cannot come back when the project reopens. */
export async function dismissExportJob(exportJobs: ExportJobStore, jobId: string): Promise<boolean> {
  const job = exportJobs.getSnapshot().jobs.find((entry) => entry.id === jobId);
  if (!job || !isTerminalExportJob(job)) return false;
  const renderId = unresolvedServerRenderId(job);
  if (renderId && !await retirePersistedServerExport(renderId)) {
    throw new ExportDestinationError('This export is being recovered in another window. Please try again shortly.');
  }
  return exportJobs.dismiss(jobId);
}
