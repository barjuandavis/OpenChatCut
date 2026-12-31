import assert from 'node:assert/strict';
import { clearExportHistory, listExportHistory } from '../persist/exportHistoryStore';
import { createExportJobStore } from './backgroundExportStore';
import type { ExportDestination } from './exportDestination';
import { ExportFailureError } from './exportFailure';
import { createExportRunner } from './exportRunOperation';
import {
  createServerExporter,
  dismissExportJob,
  isServerRenderError,
  rebindAndResumePersistedServerExport,
  resumePersistedServerExports,
} from './serverExportOperation';
import { pollExport, type ServerExportContext } from './serverExportRenderOperation';
import { listServerExportJobs, resetServerExportRecoveryMemory } from './serverExportRecovery';
import type { ExportJobResult, ExportProgress, UseExportWorkflowOptions, WorkflowOperations } from './exportWorkflowTypes';
import { deferred, exporter, noop, type Deferred } from './serverExportOperation.verify-support';

async function verifyRenderFailureIsTypedAndDeleted(): Promise<void> {
  const requests: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/export/job') {
      const body = JSON.parse(String(init?.body)) as { operationId?: string };
      assert.equal(body.operationId, 'render-failed');
      assert.ok(
        (await listServerExportJobs('project-lifecycle'))
          .some((record) => record.renderId === body.operationId),
        'recovery must be durable before the server accepts the render job',
      );
      return Response.json({ renderId: 'render-failed' });
    }
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({
      status: 'failed',
      progress: 100,
      error: 'renderer failed',
      failure: {
        stage: 'render',
        code: 'export_render_failed',
        retryable: true,
        cleanupStatus: 'succeeded',
        targetPath: '/media/uploads/render-failed.mp4',
        message: 'renderer failed',
      },
    });
  }) as typeof fetch;
  await assert.rejects(
    exporter()('video'),
    (error) => isServerRenderError(error)
      && error.message === 'renderer failed'
      && error.failure?.stage === 'render'
      && error.failure.cleanupStatus === 'succeeded',
  );
  assert.deepEqual(requests, [
    'POST /export/job',
    'GET /export/job/render-failed',
    'DELETE /export/job/render-failed',
  ]);
}

async function verifyDeliveryFailureDoesNotTriggerRenderFallback(): Promise<void> {
  resetServerExportRecoveryMemory();
  const requests: string[] = [];
  const browserDestination: ExportDestination = {
    type: 'browser-directory',
    label: 'Exports',
    handle: {
      kind: 'directory',
      name: 'Exports',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFileHandle: async () => ({
        createWritable: async () => ({
          write: async () => { throw new Error('disk full'); },
          close: async () => undefined,
        }),
      }),
    },
  };
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/export/job') return Response.json({ renderId: 'render-succeeded' });
    if (url === '/export/job/render-succeeded' && init?.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    if (url === '/export/job/render-succeeded') {
      return Response.json({
        status: 'succeeded',
        progress: 1,
        result: { path: '/media/output.mp4', name: 'output.mp4', sizeBytes: 5 },
      });
    }
    if (url.endsWith('/media/output.mp4')) return new Response('video');
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;
  await assert.rejects(
    exporter(browserDestination)('video'),
    (error) => error instanceof ExportFailureError
      && error.failure.stage === 'destination'
      && error.failure.code === 'export_destination_write_failed'
      && error.failure.targetPath === 'Exports/output.mp4',
  );
  assert.equal(requests.some((request) => request === 'DELETE /export/job/render-succeeded'), false,
    'a write failure after completed polling must retain the server output');
  const retained = await listServerExportJobs('project-lifecycle');
  assert.equal(retained.length, 1);
  assert.equal(retained[0]?.renderId, 'render-succeeded');
  assert.equal(retained[0]?.stage, 'output-ready');
  resetServerExportRecoveryMemory();
}

async function verifyPollFailureDoesNotTriggerRenderFallback(): Promise<void> {
  const requests: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/export/job') return Response.json({ renderId: 'render-active' });
    if (init?.method === 'DELETE') return Response.json({ error: 'still running' }, { status: 409 });
    return Response.json({ error: 'temporary poll failure' }, { status: 503 });
  }) as typeof fetch;
  await assert.rejects(
    exporter()('video'),
    (error) => error instanceof Error
      && error.name !== 'ServerRenderError'
      && error.message === 'temporary poll failure',
  );
  assert.equal(requests.at(-1), 'DELETE /export/job/render-active');
}

async function verifyCancellationDeletesActiveJob(): Promise<void> {
  const requests: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/export/job') return Response.json({ renderId: 'render-cancelled' });
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ status: 'running', progress: 20, phase: 'rendering' });
  }) as typeof fetch;
  const controller = new AbortController();
  const operation = exporter()('video', controller.signal);
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(operation, (error) => error instanceof DOMException && error.name === 'AbortError');
  assert.equal(requests.at(-1), 'DELETE /export/job/render-cancelled');
}

async function verifyQueuedProgressExplainsTheWait(): Promise<void> {
  for (const phases of [['queued', 'rendering', 'finalizing', 'succeeded'], ['queued', 'succeeded'], ['rendering', 'succeeded']]) {
    let polls = 0;
    let progress: ExportProgress | null = {
      phase: 'preparing', percent: 0, startedAt: Date.now(), detail: 'Hardware encoder detected',
    };
    const seen: Array<ExportProgress | null> = [];
    globalThis.fetch = (async () => {
      const phase = phases[polls++];
      return Response.json(phase === 'succeeded' ? {
        status: 'succeeded', progress: 100,
        result: { path: '/media/output.mp4', name: 'output.mp4', sizeBytes: 5 },
      } : { status: phase === 'queued' ? 'queued' : 'running', progress: 10 * polls, phase });
    }) as typeof fetch;
    await pollExport({
      setProgress: (update) => {
        progress = typeof update === 'function' ? update(progress) : update;
        seen.push(progress);
      },
      t: (key) => key,
    } as ServerExportContext, 'render-queued');
    assert.equal(seen.length, phases.length);
    if (phases[0] === 'queued') {
      assert.equal(seen[0]?.detail, 'Another export is running. This job will start automatically when it finishes.');
      assert.ok(seen.slice(1).every((entry) => entry?.detail === undefined), 'queue hint clears when rendering or completion starts');
    } else {
      assert.ok(seen.every((entry) => entry?.detail === 'Hardware encoder detected'), 'nonqueued detail is unchanged');
    }
  }
}

interface BackgroundServerExportOptions {
  autoQaEnabled?: boolean;
  operationId?: string;
  verifyCompletedExport?: (completed: ExportJobResult, signal?: AbortSignal) => Promise<void>;
}

function startBackgroundServerExport(
  destination: ExportDestination,
  done: Deferred,
  testOptions: BackgroundServerExportOptions = {},
) {
  const store = createExportJobStore();
  const options: UseExportWorkflowOptions = {
    state: { items: [] } as never,
    projectId: 'project-lifecycle',
    projectName: 'Lifecycle',
    base: 'lifecycle',
    tab: 'video',
    codec: 'h264',
    resolution: '1080p',
    fps: 30,
    subtitleFormat: 'srt',
    subtitleCaptions: null,
    nleFormat: 'fcp_xml',
    includeMg: false,
    mgItems: [],
    onClose: noop,
  };
  const id = store.start({
    label: 'lifecycle.mp4',
    targetPath: 'Exports/lifecycle.mp4',
    async execute({ signal, setters }) {
      const exportServer = createServerExporter({
        ...(testOptions.operationId
          ? { createOperationId: () => testOptions.operationId as string }
          : {}),
        autoQaEnabled: testOptions.autoQaEnabled ?? false,
        destination,
        options,
        beginTargetCommit: setters.beginTargetCommit,
        endTargetCommit: setters.endTargetCommit,
        markTargetCommitted: setters.markTargetCommitted,
        setBusy: setters.setBusy,
        setDelivery: setters.setDelivery,
        setEngineInfo: setters.setEngineInfo,
        setEngineReason: setters.setEngineReason,
        setProgress: setters.setProgress,
        setRenderEngine: setters.setRenderEngine,
        t: (key) => key,
        verifyCompletedExport: testOptions.verifyCompletedExport ?? (async () => undefined),
      });
      const idle = async () => undefined;
      const committed = Object.freeze({ targetCommitted: true as const });
      const operations: WorkflowOperations = {
        exportAudio: async (signal) => { await exportServer('audio', signal); return committed; },
        exportMg: idle,
        exportSubtitles: idle,
        exportVideo: async (signal) => { await exportServer('video', signal); return committed; },
        exportXml: idle,
      };
      const run = createExportRunner({
        busy: null,
        operations,
        options,
        prepareDestination: async () => undefined,
        progress: null,
        signal,
        targetPath: 'Exports/lifecycle.mp4',
        t: (key) => key,
        ...setters,
      });
      try {
        await run();
      } finally {
        done.resolve();
      }
    },
  });
  return { id, store };
}

async function verifyCancellationAfterRenderDoesNotSave(): Promise<void> {
  await clearExportHistory();
  resetServerExportRecoveryMemory();
  const permissionStarted = deferred();
  const permissionGate = deferred();
  const done = deferred();
  const requests: string[] = [];
  let targetFiles = 0;
  let targetWrites = 0;
  const browserDestination: ExportDestination = {
    type: 'browser-directory',
    label: 'Exports',
    handle: {
      kind: 'directory',
      name: 'Exports',
      queryPermission: async () => {
        permissionStarted.resolve();
        await permissionGate.promise;
        return 'granted';
      },
      requestPermission: async () => 'granted',
      getFileHandle: async () => {
        targetFiles += 1;
        return {
          createWritable: async () => ({
            write: async () => { targetWrites += 1; },
            close: async () => undefined,
          }),
        };
      },
    },
  };
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/export/job') return Response.json({ renderId: 'render-save-cancelled' });
    if (url === '/export/job/render-save-cancelled' && init?.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    if (url === '/export/job/render-save-cancelled') {
      return Response.json({
        status: 'succeeded',
        progress: 1,
        result: { path: '/media/output.mp4', name: 'output.mp4', sizeBytes: 5 },
      });
    }
    if (url.endsWith('/media/output.mp4')) return new Response('video');
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;
  const { id, store } = startBackgroundServerExport(browserDestination, done, {
    operationId: 'render-save-cancelled',
  });
  await permissionStarted.promise;
  const saving = store.getSnapshot().jobs.find((job) => job.id === id);
  assert.equal(saving?.progress.phase, 'downloading');
  assert.equal(saving?.busy, 'Saving…');
  assert.equal(store.cancel(id), true);
  permissionGate.resolve();
  await done.promise;
  await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  const cancelled = store.getSnapshot().jobs.find((job) => job.id === id);
  assert.equal(targetFiles, 0, 'cancelling while saving must not create the target file');
  assert.equal(targetWrites, 0);
  assert.equal(cancelled?.progress.phase, 'cancelled');
  assert.notEqual(cancelled?.progress.phase, 'completed');
  assert.equal((await listExportHistory()).length, 0, 'cancelled delivery must not record an export');

  // The finished render survives the cancel and is saved again without another render.
  const renderId = 'render-save-cancelled';
  assert.deepEqual(cancelled?.delivery, { retained: { renderId } });
  assert.ok(!requests.includes(`DELETE /export/job/${renderId}`), 'cancelling a save keeps the server copy');

  // Reopening the project offers a cancelled save instead of writing it.
  const reopened = createExportJobStore();
  await resumePersistedServerExports({ exportJobs: reopened, projectId: 'project-lifecycle', t: (key) => key });
  await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  assert.equal(reopened.getSnapshot().jobs[0]?.progress.phase, 'failed');
  assert.match(reopened.getSnapshot().jobs[0]?.error ?? '', /the save was not confirmed/);
  assert.deepEqual(reopened.getSnapshot().jobs[0]?.delivery, { retained: { renderId } });
  assert.equal(targetWrites, 0, 'a cancelled save must not resume by itself');

  let written = '';
  const resavedId = await rebindAndResumePersistedServerExport({
    destination: {
      type: 'browser-file',
      label: 'kept.mp4',
      handle: {
        kind: 'file',
        name: 'kept.mp4',
        queryPermission: async () => 'granted',
        requestPermission: async () => 'granted',
        createWritable: async () => ({
          write: async (chunk) => { written += new TextDecoder().decode(chunk as Uint8Array); },
          close: async () => undefined,
        }),
      },
    },
    exportJobs: store,
    renderId,
    t: (key) => key,
    targetPath: 'kept.mp4',
  });
  const resaved = () => store.getSnapshot().jobs.find((job) => job.id === resavedId);
  for (let tick = 0; tick < 200 && resaved()?.progress.phase !== 'completed'; tick += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  }
  assert.equal(resaved()?.progress.phase, 'completed', resaved()?.error ?? undefined);
  assert.deepEqual(resaved()?.delivery, { saved: { name: 'kept.mp4', savedPath: 'kept.mp4' } });
  assert.equal(written, 'video');
  assert.equal(requests.filter((request) => request === 'POST /export/job').length, 1, 'saving again must not render again');
}

/** Delivery comes first: claim → save → release → performance sample → QA → server cleanup. */
async function verifyServerQaRunsAfterDelivery(type: 'browser-directory' | 'downloads'): Promise<void> {
  resetServerExportRecoveryMemory();
  await clearExportHistory();
  const qaStarted = deferred();
  const qaGate = deferred();
  const done = deferred();
  const events: string[] = [];
  const destination: ExportDestination = type === 'downloads' ? { type, label: 'Downloads' } : {
    type,
    label: 'Exports',
    handle: {
      kind: 'directory',
      name: 'Exports',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFileHandle: async () => ({
        createWritable: async () => ({
          write: async () => undefined,
          close: async () => { events.push('saved'); },
        }),
      }),
    },
  };
  const stubs = {
    document: {
      createElement: () => ({ click: () => { events.push('saved'); }, remove: noop }),
      body: { appendChild: noop },
    },
    localStorage: { getItem: () => null, setItem: () => { events.push('performance'); } },
  };
  const originals = Object.keys(stubs).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(stubs)) Object.defineProperty(globalThis, key, { configurable: true, value });
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url === '/export/job') return Response.json({ renderId: 'render-qa' });
    if (url === '/export/job/render-qa' && init?.method === 'DELETE') {
      events.push('server copy deleted');
      return new Response(null, { status: 204 });
    }
    if (url === '/export/job/render-qa') {
      // Long enough for the route planner to accept the performance sample.
      await new Promise<void>((resolve) => { setTimeout(resolve, 300); });
      return Response.json({
        status: 'succeeded',
        progress: 1,
        result: {
          path: '/media/output.mp4', name: 'output.mp4', sizeBytes: 5,
          width: 1920, height: 1080, fps: 30, durationSeconds: 10,
          encoder: { id: 'libx264', label: 'Software', hardware: false, transport: 'server' },
        },
      });
    }
    if (url.endsWith('/media/output.mp4')) return new Response('video');
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;
  try {
    const { id, store } = startBackgroundServerExport(destination, done, {
      autoQaEnabled: true,
      operationId: 'render-qa',
      verifyCompletedExport: async () => {
        events.push('qa');
        qaStarted.resolve();
        await qaGate.promise;
        throw new Error('QA crashed');
      },
    });
    await Promise.race([qaStarted.promise, done.promise]);
    assert.deepEqual(events, ['saved', 'performance', 'qa']);
    const [record] = await listServerExportJobs('project-lifecycle');
    assert.equal(record?.deliveryClaim, undefined, 'the delivery claim is released before QA');
    assert.equal(record?.stage, type === 'downloads' ? 'delivery-ambiguous' : 'target-committed');
    assert.equal(store.cancel(id), false, 'a saved file cannot be cancelled during QA');
    qaGate.resolve();
    await done.promise;
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    const job = store.getSnapshot().jobs.find((entry) => entry.id === id);
    assert.deepEqual(job?.delivery, type === 'downloads'
      ? { retained: { renderId: 'render-qa' } }
      : { saved: { name: 'output.mp4', savedPath: 'Exports/output.mp4' } },
    'an unconfirmable download stays available to save again');
    assert.equal(job?.progress.phase, 'completed', 'neither QA failure nor cancel changes a delivered export');
    assert.deepEqual(events.slice(3), type === 'downloads' ? [] : ['server copy deleted'],
      'QA reads the server copy, so it is deleted last (and kept for an unconfirmable download)');
    assert.equal((await listExportHistory()).length, 1);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    resetServerExportRecoveryMemory();
  }
}

/** Dismissing an unsaved render removes its server copy and recovery record too. */
async function verifyDismissRetiresRetainedRender(): Promise<void> {
  resetServerExportRecoveryMemory();
  const done = deferred();
  const deleted: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url === '/export/job') return Response.json({ renderId: 'render-dismissed' });
    if (init?.method === 'DELETE') { deleted.push(url); return new Response(null, { status: 204 }); }
    if (url === '/export/job/render-dismissed') {
      return Response.json({ status: 'succeeded', progress: 1, result: { path: '/media/output.mp4', name: 'output.mp4', sizeBytes: 5 } });
    }
    return new Response('unavailable', { status: 503 });
  }) as typeof fetch;
  const { id, store } = startBackgroundServerExport({ type: 'downloads', label: 'Downloads' }, done, {
    operationId: 'render-dismissed',
  });
  await done.promise;
  await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  assert.equal(store.getSnapshot().jobs[0]?.progress.phase, 'failed');
  assert.equal((await listServerExportJobs('project-lifecycle')).length, 1);
  assert.equal(await dismissExportJob(store, id), true);
  assert.deepEqual(store.getSnapshot().jobs, []);
  assert.deepEqual(deleted, ['/export/job/render-dismissed']);
  assert.deepEqual(await listServerExportJobs('project-lifecycle'), [], 'a dismissed render cannot come back');
}

async function verifyNormalServerSaveStillCompletes(): Promise<void> {
  await clearExportHistory();
  const done = deferred();
  const deleteStarted = deferred();
  const deleteGate = deferred();
  const closeStarted = deferred();
  const closeGate = deferred();
  let targetFiles = 0;
  let targetWrites = 0;
  let writerAborts = 0;
  const browserDestination: ExportDestination = {
    type: 'browser-directory',
    label: 'Exports',
    handle: {
      kind: 'directory',
      name: 'Exports',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFileHandle: async () => {
        targetFiles += 1;
        return {
          createWritable: async () => ({
            write: async () => { targetWrites += 1; },
            close: async () => {
              closeStarted.resolve();
              await closeGate.promise;
            },
            abort: async () => { writerAborts += 1; },
          }),
        };
      },
    },
  };
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url === '/export/job') return Response.json({ renderId: 'render-save-completed' });
    if (url === '/export/job/render-save-completed' && init?.method === 'DELETE') {
      deleteStarted.resolve();
      await deleteGate.promise;
      return new Response(null, { status: 204 });
    }
    if (url === '/export/job/render-save-completed') {
      return Response.json({
        status: 'succeeded',
        progress: 1,
        result: { path: '/media/output.mp4', name: 'output.mp4', sizeBytes: 5 },
      });
    }
    if (url.endsWith('/media/output.mp4')) return new Response('video');
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;
  const { id, store } = startBackgroundServerExport(browserDestination, done, {
    operationId: 'render-save-completed',
  });
  await Promise.race([
    closeStarted.promise,
    done.promise.then(() => {
      throw new Error(`export ended before target commit: ${JSON.stringify(store.getSnapshot())}`);
    }),
  ]);
  assert.equal(store.cancel(id), true, 'cancellation is requested while target commit is in progress');
  closeGate.resolve();
  await deleteStarted.promise;
  assert.equal(store.cancel(id), false, 'a committed target cannot be cancelled during job cleanup');
  deleteGate.resolve();
  await done.promise;
  const historyTick = deferred();
  setTimeout(() => { historyTick.resolve(); }, 0);
  await historyTick.promise;
  const completedJob = store.getSnapshot().jobs.find((job) => job.id === id);
  assert.equal(targetFiles, 1);
  assert.equal(targetWrites, 1);
  assert.equal(writerAborts, 1);
  assert.equal(completedJob?.progress.phase, 'completed');
  assert.equal((await listExportHistory()).some((entry) => entry.name === 'output.mp4'), true);
}

export async function runServerExportLifecycleVerifications(): Promise<void> {
  await verifyRenderFailureIsTypedAndDeleted();
  await verifyDeliveryFailureDoesNotTriggerRenderFallback();
  await verifyPollFailureDoesNotTriggerRenderFallback();
  await verifyCancellationDeletesActiveJob();
  await verifyQueuedProgressExplainsTheWait();
  await verifyCancellationAfterRenderDoesNotSave();
  await verifyServerQaRunsAfterDelivery('browser-directory');
  await verifyServerQaRunsAfterDelivery('downloads');
  await verifyDismissRetiresRetainedRender();
  await verifyNormalServerSaveStillCompletes();
}
