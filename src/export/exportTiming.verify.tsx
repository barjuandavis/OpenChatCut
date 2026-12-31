// Export elapsed time and ETA, from job progress to the text in the export footer.
// npx tsx --tsconfig tsconfig.app.json src/export/exportTiming.verify.tsx
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { createExportJobStore, type BackgroundExportJobSetters } from './backgroundExportStore';
import { ExportProgressView } from './ExportDialogFooter';
import type { ExportProgress } from './exportWorkflowTypes';
import { pollExport } from './serverExportRenderOperation';

const START = 1_000_000;
const realNow = Date.now;
const realFetch = globalThis.fetch;
let now = START;
Date.now = () => now;

function startJob() {
  const store = createExportJobStore();
  let setters!: BackgroundExportJobSetters;
  store.start({ label: 'a.mp4', targetPath: null, execute: async (execution) => { setters = execution.setters; } });
  const progress = () => store.getSnapshot().jobs[0].progress;
  return {
    ready: Promise.resolve(),
    setters: () => setters,
    set: (patch: Partial<ExportProgress>) => setters.setProgress((current) => current && { ...current, ...patch }),
    text: () => renderToStaticMarkup(<ExportProgressView progress={progress()} />),
  };
}

try {
  // Elapsed follows the wall clock even when no progress update arrives.
  const job = startJob();
  await job.ready;
  job.set({ phase: 'preparing' });
  assert.match(job.text(), /Elapsed 00:00/);
  assert.match(job.text(), /Calculating time remaining…/);
  now = START + 65_000;
  assert.match(job.text(), /Elapsed 01:05/, 'elapsed advances without a progress update');
  assert.doesNotMatch(job.text(), /00:00/);

  // Preparation (65 s so far) does not count as render speed: 10 frames per second from the first frame on.
  job.set({ phase: 'rendering', percent: 9, processedFrames: 0, totalFrames: 1000 });
  assert.match(job.text(), /Calculating/);
  job.set({ processedFrames: 10 });
  assert.match(job.text(), /Calculating/, 'one sample is not a speed');
  now += 10_000;
  job.set({ percent: 18, processedFrames: 110 });
  assert.match(job.text(), /About 01:29 remaining/);
  now += 4_000;
  assert.match(job.text(), /About 01:25 remaining/, 'the ETA counts down between updates');
  now += 200_000;
  assert.match(job.text(), /Calculating/, 'a stalled render does not claim 00:00');

  // A fallback renderer starting over must not inherit the first renderer's speed.
  job.set({ processedFrames: 5 });
  assert.match(job.text(), /Calculating/);
  now += 10_000;
  job.set({ processedFrames: 205 });
  assert.match(job.text(), /About 00:40 remaining/);
  job.set({ processedFrames: 1000 });
  assert.doesNotMatch(job.text(), /remaining/);

  const finishedAt = now;
  job.set({ phase: 'completed', percent: 100, finishedAt });
  const done = job.text();
  now += 60_000;
  assert.equal(job.text(), done, 'elapsed freezes when the export ends');

  // Motion-graphic batches report percent only.
  const batch = startJob();
  await batch.ready;
  batch.set({ phase: 'rendering', percent: 20 });
  now += 20_000;
  batch.set({ percent: 40 });
  assert.match(batch.text(), /About 01:00 remaining/);

  // Local renders, FFmpeg fast path and Remotion alike, arrive through the server job poll.
  const server = startJob();
  await server.ready;
  const texts: string[] = [];
  const snapshots = [
    { status: 'running', phase: 'preparing', progress: 4, processedFrames: 0, totalFrames: 600 },
    { status: 'running', phase: 'rendering', progress: 9, processedFrames: 60, totalFrames: 600 },
    { status: 'running', phase: 'rendering', progress: 38, processedFrames: 200, totalFrames: 600 },
    { status: 'succeeded', progress: 100, result: { path: '/exports/a.mp4' } },
  ];
  globalThis.fetch = (async () => {
    texts.push(server.text());
    now += 7_000;
    return Response.json(snapshots.shift());
  }) as typeof fetch;
  await pollExport({ setProgress: server.setters().setProgress, t: (key) => key }, 'render-1');
  assert.match(texts[2], /Elapsed 00:14.*Calculating/);
  assert.match(texts[3], /Elapsed 00:21.*About 00:20 remaining/);
} finally {
  Date.now = realNow;
  globalThis.fetch = realFetch;
}

console.log('exportTiming.verify: elapsed ticks and the ETA is measured, counts down and never shows 00:00');
