import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Runnable with: `npx tsx server/external-agent/offline-export.verify.ts`.
// Never touches real projects: stubs replace the export pipeline entirely, and
// the media-dir module reads its profile home lazily (not at import time).

const { EXPORT_VIDEO_TOOL_SCHEMA } = await import('../../src/agent/tools/schemas/external-export-tools.js');
const { assertValidAgentToolSchemas, policyForTool } = await import('../../src/agent/execution-policy.ts');
const { offlineExternalToolSchemas } = await import('./offline-tools.ts');
const { isExternalServerDirectTool } = await import('../../src/agent/external-tool-policy.ts');
const { assertOfflineToolAllowed } = await import('./offline-tool-authorization.ts');
const {
  executeOfflineExportVideo,
  exportRequestFromDraft,
} = await import('./offline-export.ts');
const { projectDoc } = await import('./offline-runtime.verify-fixtures.ts');
const { planExport } = await import('../plugins/export-plan.ts');

const catalog = offlineExternalToolSchemas();
const tool = catalog.find((schema) => schema.name === 'export_video');
assert.ok(tool, 'export_video is in the offline catalog');
assert.match(tool.description ?? '', /absolute path/);
assert.equal(tool.input_schema.properties?.timeoutSeconds?.maximum, 3600);
assert.equal(isExternalServerDirectTool('export_video'), true);
assert.equal(policyForTool('export_video').effect, 'persistent_local');
assertValidAgentToolSchemas([EXPORT_VIDEO_TOOL_SCHEMA]);

// Authorization gate: allowed, exactly like the other server-direct tools.
assert.doesNotThrow(() => assertOfflineToolAllowed('export_video', {}, 'http://localhost'));

// Request building from a draft: state/project active timeline.
const request = exportRequestFromDraft({ getDoc: () => projectDoc() } as never);
assert.equal(request.state?.id, 'timeline-1');
assert.equal(request.timelineId, 'timeline-1');

const uploadDirPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'media', 'uploads');
type Result = Record<string, unknown>;

// A completed job result is promoted to a managed name; filePath joins the
// uploads dir with the safe upload name.
const completed = await executeOfflineExportVideo('export_video', { timeoutSeconds: 3 }, { getDoc: () => projectDoc() } as never, {
  startExportJob: async () => 'render-1',
  getGenerationJobSnapshot: (id) => id !== 'render-1' ? null : {
    id,
    operationId: id,
    status: 'succeeded',
    progress: 100,
    retryClass: 'none',
    timestamps: { createdAt: 0, submittedAt: 0, updatedAt: 0 },
    createdAt: 0,
    updatedAt: 0,
    params: {},
    retentionMs: 60_000,
    result: {
      assetId: 'asset-1',
      kind: 'video',
      name: 'timeline-1.mp4',
      path: '/media/uploads/openchatcut-export-job-asset-1.mp4',
      durationSeconds: 6,
      sizeBytes: 1024,
      codec: 'h264',
      width: 1920,
      height: 1080,
      fps: 30,
    },
  },
  promoteExportResult: async (result) => ({
    ...result,
    path: '/media/uploads/openchatcut-derived-asset-1.mp4',
    sizeBytes: 1024,
  }),
  uploadDir: () => uploadDirPath,
  sleep: () => Promise.resolve(),
  now: () => Date.now(),
}) as Result;
assert.equal(completed.status, 'completed');
assert.equal(completed.renderId, 'render-1');
assert.equal(completed.path, '/media/uploads/openchatcut-derived-asset-1.mp4');
assert.equal(completed.filePath, join(uploadDirPath, 'openchatcut-derived-asset-1.mp4'));
assert.equal(completed.codec, 'h264');
assert.equal(completed.durationSeconds, 6);

// codec and encoder reach the shared export planner, which accepts matching pairs only.
const submitCodec = (args: Record<string, unknown>) => {
  let planned: string | undefined;
  return executeOfflineExportVideo('export_video', args, { getDoc: () => projectDoc() } as never, {
    startExportJob: async (body) => {
      const plan = planExport(body);
      planned = `${plan.media.codec}/${plan.media.ext}/${plan.encoder ?? 'auto'}`;
      return 'missing';
    },
    getGenerationJobSnapshot: () => null,
    promoteExportResult: async (result) => result,
    uploadDir: () => uploadDirPath,
  }).then((result) => planned ?? (result as Result).error);
};
assert.equal(await submitCodec({}), 'h264/mp4/auto');
assert.equal(await submitCodec({ codec: 'h265', encoder: 'hevc_amf' }), 'h265/mp4/hevc_amf');
assert.equal(await submitCodec({ codec: 'av1', encoder: 'av1_amf' }), 'av1/mp4/av1_amf');
assert.match(String(await submitCodec({ codec: 'av1', encoder: 'h264_amf' })), /supported AV1 encoder/);
assert.match(String(await submitCodec({ codec: 'vp9' })), /codec must be h264, h265, av1/);
const exportProperties = EXPORT_VIDEO_TOOL_SCHEMA.input_schema.properties as Record<string, { enum?: string[] }>;
for (const codec of ['h264', 'h265', 'av1']) assert.ok(exportProperties.codec!.enum!.includes(codec));
for (const encoder of ['av1_amf', 'hevc_amf', 'libaom-av1', 'libx265']) assert.ok(exportProperties.encoder!.enum!.includes(encoder));

// Resume-by-renderId: no new render is started.
let started = 0;
const resumed = await executeOfflineExportVideo('export_video', { renderId: 'render-1' }, { getDoc: () => projectDoc() } as never, {
  startExportJob: async () => { started += 1; return 'render-2'; },
  getGenerationJobSnapshot: () => null,
  promoteExportResult: async (result) => result,
  uploadDir: () => uploadDirPath,
  sleep: () => Promise.resolve(),
  now: () => Date.now(),
}) as Result;
assert.equal(started, 0);
assert.match(String(resumed.error), /not found/);

// Non-terminal job with a bounded wait returns a background hint.
let clock = 0;
const waiting = await executeOfflineExportVideo('export_video', { renderId: 'render-3', timeoutSeconds: 1 }, { getDoc: () => projectDoc() } as never, {
  startExportJob: async () => 'render-3',
  getGenerationJobSnapshot: (id) => id !== 'render-3' ? null : {
    id,
    operationId: id,
    status: 'running',
    progress: 40,
    phase: 'rendering',
    processedFrames: 72,
    totalFrames: 180,
    retryClass: 'none',
    timestamps: { createdAt: 0, submittedAt: 0, updatedAt: 0 },
    createdAt: 0,
    updatedAt: 0,
    params: {},
    retentionMs: 60_000,
  },
  promoteExportResult: async (result) => result,
  uploadDir: () => uploadDirPath,
  sleep: async () => { clock += 2_000; },
  now: () => clock,
}) as Result;
assert.equal(waiting.status, 'running');
assert.equal(waiting.waitExpired, true);
assert.equal(waiting.background, true);
assert.equal(waiting.elapsedSeconds, 2);
assert.equal(waiting.estimatedRemainingSeconds, 3);

// Failed jobs surface the job error instead of throwing.
const failed = await executeOfflineExportVideo('export_video', {}, { getDoc: () => projectDoc() } as never, {
  startExportJob: async () => 'render-4',
  getGenerationJobSnapshot: (id) => id !== 'render-4' ? null : {
    id,
    operationId: id,
    status: 'failed',
    progress: 100,
    phase: 'failed',
    error: 'encode failed',
    code: 'export_output_unreadable',
    retryable: true,
    retryClass: 'provider-terminal',
    timestamps: { createdAt: 0, submittedAt: 0, updatedAt: 0 },
    createdAt: 0,
    updatedAt: 0,
    params: {},
    retentionMs: 60_000,
  },
  promoteExportResult: async (result) => result,
  uploadDir: () => uploadDirPath,
  sleep: () => Promise.resolve(),
  now: () => Date.now(),
}) as Result;
assert.equal(failed.status, 'failed');
assert.equal(failed.code, 'export_output_unreadable');
assert.equal(failed.error, 'encode failed');

// A caller that gives up after a bounded wait (or loses the response) never
// collects the output itself: the render must still be promoted when it ends,
// and list:true must find it by name without starting another render.
{
  let status: 'running' | 'succeeded' = 'running';
  let promoted = 0;
  let renders = 0;
  let tick = 0;
  const snapshot = () => ({
    id: 'render-5',
    operationId: 'render-5',
    status,
    progress: status === 'running' ? 10 : 100,
    processedFrames: 18,
    totalFrames: 180,
    retryClass: 'none' as const,
    timestamps: { createdAt: 0, submittedAt: 0, updatedAt: 0 },
    createdAt: 5,
    updatedAt: 5,
    params: { kind: 'export', projectId: 'other', name: 'LH-BC01.mp4' },
    retentionMs: 60_000,
    ...(status === 'succeeded' ? { result: {
      assetId: 'asset-5', kind: 'video', name: 'LH-BC01.mp4',
      path: '/media/uploads/openchatcut-export-job-asset-5.mp4',
      durationSeconds: 6, sizeBytes: 1024, codec: 'h264',
    } } : {}),
  });
  const deps = {
    startExportJob: async () => { renders += 1; return 'render-5'; },
    getGenerationJobSnapshot: (id: string) => id === 'render-5' ? snapshot() : null,
    listExportJobs: () => [snapshot()],
    promoteExportResult: async <T extends { path: string }>(result: T) => {
      promoted += 1;
      return { ...result, path: '/media/uploads/openchatcut-derived-asset-5.mp4' };
    },
    uploadDir: () => uploadDirPath,
    // The render finishes only after the caller's 1s wait has expired.
    sleep: async () => { tick += 600; if (tick >= 3_000) status = 'succeeded'; },
    now: () => tick,
  };
  const active = await executeOfflineExportVideo('export_video', { list: true }, {} as never, {
    ...deps,
    now: () => 2_005,
    listExportJobs: () => [snapshot(), {
      ...snapshot(), id: 'queued', status: 'queued', progress: 0, processedFrames: 0,
      params: { projectId: 'another' },
    }],
  } as never) as Result & { exports: Result[] };
  assert.equal(active.busy, true);
  assert.equal(active.activeCount, 2);
  const [running, queued] = active.exports;
  assert.equal(running.renderId, 'render-5');
  assert.equal(running.projectId, 'other');
  assert.equal(running.elapsedSeconds, 2);
  assert.equal(running.progress, 10);
  assert.equal(running.processedFrames, 18);
  assert.equal(running.totalFrames, 180);
  assert.equal(queued.projectId, 'another');
  assert.equal(queued.queuePosition, 1);
  assert.equal(queued.queuedSeconds, 2);
  assert.equal(queued.elapsedSeconds, 0);
  assert.equal(queued.estimatedRemainingSeconds, undefined);

  const abandoned = await executeOfflineExportVideo('export_video', { name: 'LH-BC01', timeoutSeconds: 1 }, { getDoc: () => projectDoc() } as never, deps as never) as Result;
  assert.equal(abandoned.waitExpired, true);
  for (let i = 0; i < 20 && promoted === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(promoted, 1, 'an uncollected export is still promoted when it finishes');

  const listed = await executeOfflineExportVideo('export_video', { list: true }, { getDoc: () => projectDoc() } as never, deps as never) as Result & { exports: Result[] };
  assert.equal(listed.busy, false);
  assert.equal(listed.activeCount, 0);
  assert.equal(renders, 1, 'list starts no render');
  assert.equal(listed.exports.length, 1);
  assert.equal(listed.exports[0].renderId, 'render-5');
  assert.equal(listed.exports[0].name, 'LH-BC01.mp4');
  assert.equal(listed.exports[0].status, 'completed');
  assert.equal(listed.exports[0].filePath, join(uploadDirPath, 'openchatcut-derived-asset-5.mp4'));
}

// Steady-state ETA excludes startup overhead before firstFrameAt and waits
// until measured frame rendering is underway.
{
  let nowMs = 31_000;
  let processed = 50;
  const coldStartSnapshot = () => ({
    id: 'render-eta',
    operationId: 'render-eta',
    status: 'running' as const,
    progress: 10,
    phase: 'rendering',
    processedFrames: processed,
    totalFrames: 5400,
    retryClass: 'none' as const,
    timestamps: { createdAt: 0, submittedAt: 0, startedAt: 0, firstFrameAt: 30_000, updatedAt: nowMs },
    createdAt: 0,
    updatedAt: nowMs,
    params: { kind: 'export', name: 'film.mp4', firstFrameCount: 50 },
    retentionMs: 60_000,
  });
  const etaDeps = {
    startExportJob: async () => 'render-eta',
    getGenerationJobSnapshot: () => coldStartSnapshot(),
    listExportJobs: () => [coldStartSnapshot()],
    promoteExportResult: async <T extends { path: string }>(r: T) => r,
    uploadDir: () => uploadDirPath,
    sleep: async () => undefined,
    now: () => nowMs,
  };
  const early = await executeOfflineExportVideo('export_video', { list: true }, {} as never, etaDeps as never) as Result & { exports: Result[] };
  assert.equal(early.exports[0].elapsedSeconds, 31);
  assert.equal(early.exports[0].estimatedRemainingSeconds, undefined, 'no bogus ETA before frames advance past firstFrameCount');

  nowMs = 45_000;
  processed = 500;
  const steady = await executeOfflineExportVideo('export_video', { list: true }, {} as never, etaDeps as never) as Result & { exports: Result[] };
  assert.equal(steady.exports[0].elapsedSeconds, 45);
  // 450 frames in 15s = 30 fps -> 4900 remaining frames = 163.3s (not 45 * 4900 / 500 = 441s).
  assert.equal(steady.exports[0].estimatedRemainingSeconds, 163.3);
}

// Rename an export label in place without starting a new render.
{
  let label = 'draft.mp4';
  const renamed = await executeOfflineExportVideo('export_video', { renderId: 'render-rename', name: 'bc01-1-5-final' }, {} as never, {
    startExportJob: async () => { throw new Error('must not start render'); },
    getGenerationJobSnapshot: () => null,
    renameExportJob: async (id, name) => {
      label = name;
      return {
        id,
        operationId: id,
        status: 'succeeded',
        progress: 100,
        retryClass: 'none',
        timestamps: { createdAt: 0, submittedAt: 0, updatedAt: 0 },
        createdAt: 0,
        updatedAt: 0,
        params: { kind: 'export', name: label },
        retentionMs: 60_000,
        result: {
          assetId: 'asset-r',
          kind: 'video',
          name: label,
          path: '/media/uploads/openchatcut-export-job-asset-r.mp4',
          durationSeconds: 10,
          sizeBytes: 2048,
          codec: 'h264',
        },
      };
    },
    promoteExportResult: async (r) => ({ ...r, path: '/media/uploads/openchatcut-derived-asset-r.mp4' }),
    uploadDir: () => uploadDirPath,
    sleep: async () => undefined,
    now: () => 0,
  }) as Result;
  assert.equal(renamed.ok, true);
  assert.equal(renamed.renamed, true);
  assert.equal(renamed.name, 'bc01-1-5-final');
  assert.equal(label, 'bc01-1-5-final');
}

console.log('offline-export.verify: ok');