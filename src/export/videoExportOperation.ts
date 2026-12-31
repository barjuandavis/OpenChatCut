import { timelineDuration } from '../editor/types';
import { resolveTimelineRenderPlan, sequenceGraphError } from '../editor/sequenceGraph';
import { recordExport } from '../persist/exportHistoryStore';
import { recordRendererMilestone, startRendererSpan } from '../perf/renderer-profiler';
import {
  browserFallbackReason,
  browserScaledExportDimensions,
  isAbortError,
  renderTimelineInBrowser,
  type BrowserExportAttempt,
  type BrowserExportOptions,
} from './browserExport';
import { removeStagedBrowserExport, stageBrowserExport } from './browserExportStage';
import {
  savedExport,
  writeBlobToDestination,
  type ExportDestination,
} from './exportDestination';
import { planVideoExportRoute, recordExportPerformance, type ExportRoutePlan } from './exportRoutePlanner';
import { isServerRenderError, type ServerRenderError } from './serverExportOperation';
import { createSequenceGraphExportFailure, ExportFailureError } from './exportFailure';
import { exportMediaExtension } from './exportMediaExtension';
import type {
  BrowserAbortRef,
  ExportDelivery,
  ExportEngineInfo,
  ExportJobResult,
  ExportProgress,
  ExportQaUiState,
  RenderEngine,
  RetainedExport,
  StateSetter,
  Translate,
  UseExportWorkflowOptions,
} from './exportWorkflowTypes';

export interface VideoExportContext {
  autoQaEnabled: boolean;
  browserAbortRef: BrowserAbortRef;
  destination: ExportDestination;
  exportServerVideo: (signal?: AbortSignal) => Promise<ExportJobResult>;
  beginTargetCommit(): void;
  endTargetCommit(): void;
  markTargetCommitted(): void;
  options: UseExportWorkflowOptions;
  setBusy: StateSetter<string | null>;
  setDelivery: StateSetter<ExportDelivery | null>;
  setEngineInfo: StateSetter<ExportEngineInfo | null>;
  setEngineReason: StateSetter<string | null>;
  setProgress: StateSetter<ExportProgress | null>;
  setQa: StateSetter<ExportQaUiState | null>;
  setRenderEngine: StateSetter<RenderEngine>;
  t: Translate;
  verifyCompletedExport: (completed: ExportJobResult, signal?: AbortSignal) => Promise<void>;
  /** Seams for verifies; production plans and renders with the real browser modules. */
  planRoute?: (options: BrowserExportOptions & { encoderPreference?: UseExportWorkflowOptions['encoderPreference'] }) => Promise<ExportRoutePlan>;
  renderInBrowser?: (options: BrowserExportOptions) => Promise<BrowserExportAttempt>;
}

export function validateVideoExportSequenceGraph(options: Pick<UseExportWorkflowOptions, 'project'>): void {
  if (!options.project) return;
  const error = sequenceGraphError(options.project);
  if (error) throw new ExportFailureError(createSequenceGraphExportFailure(error), { cause: error });
}

function exportDuration(options: UseExportWorkflowOptions): number {
  return options.project && options.timelineId
    ? resolveTimelineRenderPlan(options.project, options.timelineId).durationInFrames
    : timelineDuration(options.state);
}

function browserProgress(context: VideoExportContext): NonNullable<BrowserExportOptions['onProgress']> {
  return (snapshot) => {
    context.setRenderEngine('browser');
    const percent = Math.min(98, Math.max(1, Math.round(snapshot.progress * 98)));
    context.setBusy(context.t('Rendering in browser…'));
    context.setProgress((current) => current ? {
      ...current,
      phase: 'rendering',
      percent: Math.max(current.percent, percent),
      processedFrames: snapshot.encodedFrames,
      totalFrames: Math.max(1, exportDuration(context.options)),
      detail: context.t('WebCodecs browser acceleration'),
    } : current);
  };
}

function browserOptions(context: VideoExportContext, signal: AbortSignal): BrowserExportOptions {
  const { state, project, timelineId, codec, resolution, fps, requestedVideoBitrate } = context.options;
  return {
    state,
    project,
    timelineId,
    codec,
    resolution,
    fps,
    videoBitrate: requestedVideoBitrate,
    signal,
    onProgress: browserProgress(context),
  };
}

function setPlannedRoute(context: VideoExportContext, plan: ExportRoutePlan): void {
  context.setRenderEngine(plan.route === 'browser' ? 'browser' : 'server');
  context.setEngineInfo(plan.engine);
  context.setEngineReason(plan.reason);
  context.setProgress((current) => current ? { ...current, detail: context.t(plan.reason) } : current);
}

function switchToServer(context: VideoExportContext, engine: ExportEngineInfo, reason: string): void {
  context.setRenderEngine('server');
  context.setEngineInfo(engine);
  context.setEngineReason(reason);
  context.setBusy(context.t('Switching to compatibility renderer…'));
  context.setProgress((current) => current ? {
    ...current,
    phase: 'preparing',
    percent: 0,
    processedFrames: undefined,
    totalFrames: undefined,
    detail: context.t('Browser fast export unavailable: {reason}. Switched to compatibility rendering.', { reason: context.t(reason) }),
  } : current);
}

function switchToBrowser(context: VideoExportContext, engine: ExportEngineInfo, reason: string): void {
  context.setRenderEngine('browser');
  context.setEngineInfo(engine);
  context.setEngineReason(reason);
  context.setBusy(context.t('Switching to WebCodecs…'));
  context.setProgress((current) => current ? {
    ...current,
    phase: 'preparing',
    percent: 0,
    processedFrames: undefined,
    totalFrames: undefined,
    detail: context.t('Local rendering failed: {reason}. Switched to WebCodecs.', { reason }),
  } : current);
}

function browserResult(context: VideoExportContext, path: string, sizeBytes: number, engine: ExportEngineInfo) {
  const { state, resolution, fps } = context.options;
  const dimensions = browserScaledExportDimensions(state, resolution);
  return {
    path,
    sizeBytes,
    durationSeconds: exportDuration(context.options) / state.fps,
    width: dimensions.width,
    height: dimensions.height,
    fps,
    sourceStartSeconds: 0,
    encoder: engine,
  } satisfies ExportJobResult;
}

/** Runs after delivery, so neither a QA failure nor a cancel may change the export's outcome. */
async function verifyBrowserResult(
  context: VideoExportContext,
  blob: Blob,
  filename: string,
  engine: ExportEngineInfo,
  signal?: AbortSignal,
): Promise<void> {
  if (!context.autoQaEnabled || signal?.aborted) return;
  let path: string | null = null;
  try {
    const staged = await stageBrowserExport(blob, filename, signal);
    path = staged.path;
    await context.verifyCompletedExport(
      browserResult(context, path, staged.sizeBytes, engine),
      signal,
    );
  } catch (error) {
    if (!signal?.aborted) context.setQa({ status: 'error', attempts: 0, message: error instanceof Error ? error.message : String(error) });
  } finally {
    if (path) await removeStagedBrowserExport(path).catch(() => undefined);
  }
}

type BrowserDeliveryContext = Pick<VideoExportContext,
  'destination' | 'beginTargetCommit' | 'endTargetCommit' | 'markTargetCommitted' | 'setBusy' | 'setDelivery' | 'setProgress' | 't'>;

/** Write a browser-rendered file, holding on to it until the write is confirmed. */
async function deliverBrowserBlob(
  context: BrowserDeliveryContext,
  filename: string,
  { blob, codec }: Extract<RetainedExport, { blob: Blob }>,
  signal?: AbortSignal,
): Promise<void> {
  context.setDelivery({ retained: { blob, codec } });
  signal?.throwIfAborted();
  context.setBusy(context.t('Saving…'));
  context.setProgress((current) => current ? {
    ...current,
    phase: 'downloading',
    percent: 99,
    outputSize: blob.size,
    detail: context.t('Writing to the selected destination'),
  } : current);
  signal?.throwIfAborted();
  context.beginTargetCommit();
  let written: string;
  try {
    written = await writeBlobToDestination(context.destination, filename, blob, signal);
    context.markTargetCommitted();
  } catch (error) {
    context.endTargetCommit();
    throw error;
  }
  const saved = savedExport(context.destination, written);
  if (saved) context.setDelivery({ saved });
  void recordExport({
    name: written,
    ...saved,
    format: 'video',
    codec,
    sizeBytes: blob.size,
    createdAt: Date.now(),
  });
}

/** Save a retained browser render again; failures and cancels surface through the job store. */
export async function resaveBrowserExport(
  context: BrowserDeliveryContext,
  filename: string,
  retained: Extract<RetainedExport, { blob: Blob }>,
  signal?: AbortSignal,
): Promise<void> {
  await deliverBrowserBlob(context, filename, retained, signal);
  context.setBusy(null);
  context.setProgress((current) => current ? {
    ...current, phase: 'completed', percent: 100, finishedAt: Date.now(),
  } : current);
}

export async function saveBrowserResult(
  context: VideoExportContext,
  attempt: Extract<BrowserExportAttempt, { status: 'rendered' }>,
  engine: ExportEngineInfo,
  startedAt: number,
  signal?: AbortSignal,
): Promise<void> {
  const { base, codec, state, resolution } = context.options;
  const filename = `${base}.${exportMediaExtension('video', codec)}`;
  await deliverBrowserBlob(context, filename, { blob: attempt.blob, codec }, signal);
  const dimensions = browserScaledExportDimensions(state, resolution);
  recordExportPerformance(engine, {
    width: dimensions.width,
    height: dimensions.height,
    frames: Math.max(1, Math.round(timelineDuration(state) * context.options.fps / state.fps)),
    elapsedMs: performance.now() - startedAt,
  });
  await verifyBrowserResult(context, attempt.blob, filename, engine, signal);
}

async function runBrowserRoute(
  context: VideoExportContext,
  controller: AbortController,
  engine: ExportEngineInfo,
): Promise<BrowserExportAttempt> {
  const render = context.renderInBrowser ?? renderTimelineInBrowser;
  const { codec, fps, state } = context.options;
  const frames = exportDuration(context.options);
  const meta = {
    renderId: globalThis.crypto?.randomUUID?.() ?? `browser-${Date.now()}`,
    route: 'browser', codec, encoder: engine.id, frames, fps, mediaSec: frames / state.fps,
  };
  recordRendererMilestone('export_start', meta);
  const endSpan = startRendererSpan('export', 'export.job', meta);
  let attempt: BrowserExportAttempt;
  try {
    attempt = await render(browserOptions(context, controller.signal));
  } catch (error) {
    endSpan(false, { failure: isAbortError(error) ? 'export_cancelled' : 'export_render_failed' });
    throw error;
  }
  if (attempt.status === 'unsupported') endSpan(false, { failure: 'browser_unsupported' });
  else {
    endSpan(true, { outputBytes: attempt.blob.size });
    context.setRenderEngine('browser');
    context.setEngineInfo(engine);
  }
  return attempt;
}

async function runBrowserThenServer(
  context: VideoExportContext,
  controller: AbortController,
  plan: ExportRoutePlan,
): Promise<void> {
  const startedAt = performance.now();
  let attempt: BrowserExportAttempt;
  try {
    attempt = await runBrowserRoute(context, controller, plan.browserEngine);
  } catch (error) {
    if (isAbortError(error)) throw error;
    // The local renderer is taking over, so this is a route change, not the
    // export's outcome: show a neutral notice and keep WebCodecs' own words
    // for diagnostics.
    console.warn('[export] browser fast export stopped; continuing with the local renderer', error);
    switchToServer(context, plan.serverEngine, browserFallbackReason(error));
    await context.exportServerVideo(controller.signal);
    return;
  }
  if (attempt.status === 'rendered') {
    await saveBrowserResult(context, attempt, plan.browserEngine, startedAt, controller.signal);
    return;
  }
  switchToServer(context, plan.serverEngine, attempt.reason);
  await context.exportServerVideo(controller.signal);
}

/**
 * The browser is only a rescue once the local render has failed: if it cannot
 * finish either, the local renderer's error is the export's outcome. Surfacing
 * the rescue's WebCodecs error instead would blame the wrong engine, long
 * after the local render the user was watching.
 */
function localFailureAfterRescue(
  context: VideoExportContext,
  plan: ExportRoutePlan,
  localFailure: ServerRenderError,
  rescueFailure: unknown,
): ServerRenderError {
  console.warn('[export] browser rescue after the local render failed did not finish either', rescueFailure);
  context.setRenderEngine('server');
  context.setEngineInfo(plan.serverEngine);
  return localFailure;
}

async function runServerThenBrowser(
  context: VideoExportContext,
  controller: AbortController,
  plan: ExportRoutePlan,
): Promise<void> {
  let localFailure: ServerRenderError;
  try {
    await context.exportServerVideo(controller.signal);
    return;
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (!isServerRenderError(error) || plan.browser.status !== 'supported') throw error;
    localFailure = error;
    switchToBrowser(context, plan.browserEngine, error.message || 'Local rendering failed');
  }
  const startedAt = performance.now();
  let attempt: BrowserExportAttempt;
  try {
    attempt = await runBrowserRoute(context, controller, plan.browserEngine);
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw localFailureAfterRescue(context, plan, localFailure, error);
  }
  if (attempt.status !== 'rendered') throw localFailureAfterRescue(context, plan, localFailure, attempt.reason);
  await saveBrowserResult(context, attempt, plan.browserEngine, startedAt, controller.signal);
}

async function exportVideo(context: VideoExportContext, ownerSignal?: AbortSignal): Promise<void> {
  validateVideoExportSequenceGraph(context.options);
  const controller = new AbortController();
  const abortFromOwner = () => controller.abort(ownerSignal?.reason);
  if (ownerSignal?.aborted) abortFromOwner();
  else ownerSignal?.addEventListener('abort', abortFromOwner, { once: true });
  context.browserAbortRef.current = controller;
  context.setRenderEngine('checking');
  context.setEngineInfo(null);
  context.setEngineReason(null);
  try {
    const options = browserOptions(context, controller.signal);
    const plan = await (context.planRoute ?? planVideoExportRoute)({
      ...options,
      ...(context.options.encoderPreference ? { encoderPreference: context.options.encoderPreference } : {}),
    });
    controller.signal.throwIfAborted();
    setPlannedRoute(context, plan);
    if (plan.route === 'browser') await runBrowserThenServer(context, controller, plan);
    else await runServerThenBrowser(context, controller, plan);
  } finally {
    ownerSignal?.removeEventListener('abort', abortFromOwner);
    if (context.browserAbortRef.current === controller) context.browserAbortRef.current = null;
  }
}

export function createVideoExporter(context: VideoExportContext) {
  return (signal?: AbortSignal) => exportVideo(context, signal);
}
