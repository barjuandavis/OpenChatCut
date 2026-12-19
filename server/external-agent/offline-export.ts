import { join } from 'node:path';
import type { AgentContext } from '../../src/agent/context.js';
import { uploadNameOfSource } from '../media-dir.ts';
import type { ExportRequest } from '../plugins/export-plan.ts';
import type {
  GenerationJobSnapshot,
} from '../plugins/generation-jobs.ts';
import type {
  StartExportJobOptions,
} from '../plugins/export-job-submission.ts';

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 3600;
const POLL_INTERVAL_MS = 500;

type Args = Record<string, unknown>;

export interface OfflineExportDependencies {
  startExportJob: (body: ExportRequest | null, options: StartExportJobOptions) => Promise<string>;
  getGenerationJobSnapshot: (renderId: string) => GenerationJobSnapshot | null | undefined;
  /** Export jobs the server still remembers, any project. */
  listExportJobs: () => GenerationJobSnapshot[];
  /** Rename a remembered export job's label without re-rendering. */
  renameExportJob?: (renderId: string, name: string) => Promise<GenerationJobSnapshot | null>;
  promoteExportResult: <T extends { assetId: string; path: string; sizeBytes?: number }>(
    result: T,
    directory: string,
  ) => Promise<T>;
  uploadDir: () => string;
  sleep: (milliseconds: number) => Promise<void>;
  now: () => number;
}

// The render pipeline pulls Remotion, which the desktop server bundle has no
// other reason to carry until an external agent actually renders a video, so
// the real dependencies load lazily at first call (same policy as
// offline-executor.ts). Verifications inject stubs and never touch them.
async function serverDependencies(): Promise<OfflineExportDependencies> {
  const [submission, runtime, jobs, mediaDir, store, types] = await Promise.all([
    import('../plugins/export-job-submission.ts'),
    import('../plugins/export-runtime.ts'),
    import('../plugins/generation-jobs.ts'),
    import('../media-dir.ts'),
    import('../plugins/generation-job-store.ts'),
    import('../plugins/generation-job-types.ts'),
  ]);
  return {
    startExportJob: submission.startExportJob,
    getGenerationJobSnapshot: jobs.getGenerationJobSnapshot,
    listExportJobs: () => [...store.jobs.values()]
      .filter((job) => job.params.kind === 'export')
      .map(types.snapshotOf),
    renameExportJob: async (renderId, name) => {
      const job = store.jobs.get(renderId);
      if (!job || job.params.kind !== 'export') return null;
      job.params.name = name;
      if (job.result) job.result.name = name;
      if (job.results?.[0]) job.results[0].name = name;
      job.updatedAt = Date.now();
      job.timestamps.updatedAt = job.updatedAt;
      await store.persistJobs();
      return types.snapshotOf(job);
    },
    promoteExportResult: runtime.promoteExportResult,
    uploadDir: mediaDir.uploadDir,
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    now: () => Date.now(),
  };
}

function timeoutSecondsOf(args: Args): number {
  if (typeof args.timeoutSeconds !== 'number' || !Number.isFinite(args.timeoutSeconds)) {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(0, args.timeoutSeconds));
}

function renderIdOf(args: Args): string | undefined {
  return typeof args.renderId === 'string' && args.renderId.trim()
    ? args.renderId.trim()
    : undefined;
}

const ETA_MIN_RENDER_SECONDS = 5;

function queuePositionOf(snapshot: GenerationJobSnapshot, allExports: readonly GenerationJobSnapshot[]): number {
  const ahead = allExports.filter((other) => other.status === 'queued'
    && (other.createdAt < snapshot.createdAt
      || (other.createdAt === snapshot.createdAt && other.id <= snapshot.id)));
  return Math.max(1, ahead.length);
}

function estimateRemainingSeconds(
  snapshot: GenerationJobSnapshot,
  now: number,
  elapsedSeconds: number,
  processedFrames: number,
  totalFrames: number | undefined,
): number | undefined {
  if (processedFrames <= 0 || totalFrames === undefined || totalFrames <= processedFrames) return undefined;
  const remainingFrames = totalFrames - processedFrames;
  const firstFrameAt = snapshot.timestamps.firstFrameAt;
  if (firstFrameAt !== undefined) {
    const firstFrameCount = typeof snapshot.params.firstFrameCount === 'number' && Number.isFinite(snapshot.params.firstFrameCount)
      ? Math.max(0, Math.floor(snapshot.params.firstFrameCount))
      : 0;
    const measuredFrames = processedFrames - firstFrameCount;
    const renderSeconds = Math.max(0, (now - firstFrameAt) / 1000);
    if (measuredFrames <= 0 || renderSeconds <= 0) return undefined;
    if (renderSeconds < ETA_MIN_RENDER_SECONDS && processedFrames / totalFrames < 0.1) return undefined;
    return Math.round(renderSeconds * remainingFrames / measuredFrames * 10) / 10;
  }
  if (elapsedSeconds <= 0) return undefined;
  return Math.round(elapsedSeconds * remainingFrames / processedFrames * 10) / 10;
}

function renderProgress(
  snapshot: GenerationJobSnapshot,
  now: number,
  allExports: readonly GenerationJobSnapshot[] = [],
) {
  const totalFrames = snapshot.totalFrames ?? (typeof snapshot.params.totalFrames === 'number' ? snapshot.params.totalFrames : undefined);
  const project = typeof snapshot.params.projectId === 'string' ? { projectId: snapshot.params.projectId } : {};
  if (snapshot.status === 'queued') {
    const queuedSeconds = Math.max(0, Math.round((now - snapshot.createdAt) / 100) / 10);
    return {
      progress: snapshot.progress,
      elapsedSeconds: 0,
      queuedSeconds,
      queuePosition: queuePositionOf(snapshot, allExports),
      ...project,
      ...(snapshot.phase ? { phase: snapshot.phase } : {}),
      ...(totalFrames !== undefined ? { totalFrames } : {}),
    };
  }
  const elapsedSeconds = Math.max(0, Math.round((now - (snapshot.timestamps.startedAt ?? snapshot.createdAt)) / 100) / 10);
  const processedFrames = snapshot.processedFrames ?? 0;
  const estimatedRemainingSeconds = estimateRemainingSeconds(
    snapshot,
    now,
    elapsedSeconds,
    processedFrames,
    totalFrames,
  );
  return {
    progress: snapshot.progress,
    elapsedSeconds,
    ...project,
    ...(estimatedRemainingSeconds !== undefined ? { estimatedRemainingSeconds } : {}),
    ...(snapshot.phase ? { phase: snapshot.phase } : {}),
    ...(snapshot.processedFrames !== undefined ? { processedFrames: snapshot.processedFrames } : {}),
    ...(totalFrames !== undefined ? { totalFrames } : {}),
  };
}

function waitingResult(
  snapshot: GenerationJobSnapshot,
  now: number,
  allExports: readonly GenerationJobSnapshot[],
): Record<string, unknown> {
  return {
    ok: true,
    renderId: snapshot.id,
    status: snapshot.status,
    ...renderProgress(snapshot, now, allExports),
    waitExpired: true,
    background: true,
    next: snapshot.status === 'queued'
      ? 'The export is queued behind an active render. Call export_video again with this renderId to wait for it.'
      : 'The render continues in the background. Call export_video again with this renderId to wait for the output; do not start another render for the same timeline.',
  };
}

async function completedResult(
  snapshot: GenerationJobSnapshot,
  deps: OfflineExportDependencies,
): Promise<Record<string, unknown>> {
  if (!snapshot.result) throw new Error(`export job ${snapshot.id} completed without a result`);
  const promoted = await deps.promoteExportResult(snapshot.result, deps.uploadDir());
  const fileName = uploadNameOfSource(promoted.path);
  if (fileName === null) throw new Error(`export job ${snapshot.id} returned an invalid managed path`);
  return {
    ok: true,
    renderId: snapshot.id,
    status: 'completed',
    path: promoted.path,
    filePath: join(deps.uploadDir(), fileName),
    name: promoted.name,
    format: promoted.kind,
    codec: promoted.codec,
    ...(promoted.encoder?.id ? { encoder: promoted.encoder.id } : {}),
    sizeBytes: promoted.sizeBytes,
    durationSeconds: promoted.durationSeconds,
    ...(promoted.width !== undefined ? { width: promoted.width } : {}),
    ...(promoted.height !== undefined ? { height: promoted.height } : {}),
    ...(promoted.fps !== undefined ? { fps: promoted.fps } : {}),
    ...(promoted.sourceStartSeconds !== undefined ? { sourceStartSeconds: promoted.sourceStartSeconds } : {}),
  };
}

async function waitForExport(
  renderId: string,
  timeoutSeconds: number,
  deps: OfflineExportDependencies,
): Promise<Record<string, unknown>> {
  const deadline = timeoutSeconds === 0 ? Infinity : deps.now() + timeoutSeconds * 1000;
  for (;;) {
    const snapshot = deps.getGenerationJobSnapshot(renderId);
    if (!snapshot) return { error: `export job ${renderId} not found` };
    if (snapshot.status === 'succeeded') return completedResult(snapshot, deps);
    if (snapshot.status === 'failed') {
      return {
        error: snapshot.error ?? `export job ${renderId} failed`,
        renderId,
        status: snapshot.status,
        ...(snapshot.code ? { code: snapshot.code } : {}),
        ...(snapshot.retryable !== undefined ? { retryable: snapshot.retryable } : {}),
      };
    }
    const now = deps.now();
    if (now >= deadline) return waitingResult(snapshot, now, deps.listExportJobs());
    await deps.sleep(POLL_INTERVAL_MS);
  }
}

/** Recent export jobs, newest first, so a client that lost its renderId (or the
 * whole response) can find the output without rendering again. Finished jobs
 * are collected here too, which gives them their durable managed path. */
async function listExports(deps: OfflineExportDependencies): Promise<Record<string, unknown>> {
  const snapshots = deps.listExportJobs().sort((a, b) => b.createdAt - a.createdAt);
  const now = deps.now();
  const activeCount = snapshots.filter(({ status }) => status === 'queued' || status === 'running').length;
  const exports = await Promise.all(snapshots.map(async (snapshot) => {
    const entry = {
      renderId: snapshot.id,
      name: snapshot.params.name,
      status: snapshot.status === 'succeeded' ? 'completed' : snapshot.status,
      createdAt: new Date(snapshot.createdAt).toISOString(),
    };
    if (snapshot.status === 'failed') return { ...entry, error: snapshot.error ?? 'export failed' };
    if (snapshot.status !== 'succeeded') return { ...entry, ...renderProgress(snapshot, now, snapshots) };
    try {
      const { filePath, path, sizeBytes } = await completedResult(snapshot, deps);
      return { ...entry, filePath, path, sizeBytes };
    } catch (error) {
      return { ...entry, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  return { ok: true, busy: activeCount > 0, activeCount, exports };
}

/** Build the export request from the draft the session would review. */
export function exportRequestFromDraft(ctx: AgentContext): ExportRequest {
  const project = ctx.getDoc();
  const timelineId = project.activeTimelineId;
  const state = project.timelines.find((timeline) => timeline.id === timelineId);
  if (!state) throw new Error(`active timeline ${timelineId} not found`);
  return { state, project, timelineId };
}

/** Overlay injected overrides; when the core four are all provided they are
 * used directly so a verification never loads the Remotion pipeline. */
function mergedDependencies(
  injected: Partial<OfflineExportDependencies> | undefined,
): OfflineExportDependencies | Promise<OfflineExportDependencies> {
  if (!injected) return serverDependencies();
  const { startExportJob, getGenerationJobSnapshot, listExportJobs, renameExportJob, promoteExportResult, uploadDir, sleep, now } = injected;
  if (startExportJob && getGenerationJobSnapshot && promoteExportResult && uploadDir) {
    return {
      startExportJob,
      getGenerationJobSnapshot,
      listExportJobs: listExportJobs ?? (() => []),
      renameExportJob,
      promoteExportResult,
      uploadDir,
      sleep: sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))),
      now: now ?? (() => Date.now()),
    };
  }
  return serverDependencies().then((deps) => ({ ...deps, ...injected }));
}

/** Execute export_video in a headless MCP edit session. */
export async function executeOfflineExportVideo(
  name: string,
  args: Args,
  ctx: AgentContext,
  injected?: Partial<OfflineExportDependencies>,
): Promise<unknown> {
  if (name !== 'export_video') return { error: `unknown tool ${name}` };
  try {
    const deps = await mergedDependencies(injected);
    if (args.list === true) return listExports(deps);
    const requested = renderIdOf(args);
    const requestedName = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined;
    if (requested && requestedName) {
      if (!deps.renameExportJob) return { error: 'export rename is not available' };
      const renamed = await deps.renameExportJob(requested, requestedName);
      if (!renamed) return { error: `export job ${requested} not found` };
      if (args.timeoutSeconds === undefined) {
        if (renamed.status === 'succeeded') {
          return { ...(await completedResult(renamed, deps)), renamed: true };
        }
        return {
          ok: true,
          renderId: renamed.id,
          name: requestedName,
          renamed: true,
          status: renamed.status,
          ...(renamed.status === 'failed'
            ? { error: renamed.error ?? 'export failed' }
            : renderProgress(renamed, deps.now(), deps.listExportJobs())),
        };
      }
    }
    let renderId: string;
    if (requested) {
      renderId = requested;
    } else {
      const body: ExportRequest = { ...exportRequestFromDraft(ctx) };
      for (const key of [
        'format', 'codec', 'encoder', 'name', 'startFrame', 'endFrameExclusive',
        'startSeconds', 'endSeconds', 'resolution', 'fps', 'videoBitrate',
      ] as const) {
        if (args[key] !== undefined) (body as Record<string, unknown>)[key] = args[key];
      }
      const controller = new AbortController();
      renderId = await deps.startExportJob(body, {
        controller,
        projectId: ctx.getProjectId?.(),
        onRenderFailure: (failure) => console.error(`[export_video] ${failure.message}`),
      });
      // Collect the output even if this caller never comes back for it (lost
      // response, dropped connection): an uncollected job file is swept after
      // EXPORT_JOB_RETENTION_MS, a collected one is ordinary managed media.
      // ponytail: in-process waiter, lost on server restart; `list` collects then.
      void waitForExport(renderId, MAX_TIMEOUT_SECONDS, deps).catch(() => undefined);
    }
    return waitForExport(renderId, timeoutSecondsOf(args), deps);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}