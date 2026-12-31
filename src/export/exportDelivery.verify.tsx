// A finished render is never lost to a cancelled or failed save, and the dialog says where it went.
// Run: npx tsx --tsconfig tsconfig.app.json src/export/exportDelivery.verify.tsx
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { createExportJobStore, isTerminalExportJob, type BackgroundExportJob } from './backgroundExportStore';
import type { ProjectDoc } from '../editor/types';
import { ExportDeliveryBar } from './ExportDeliveryBar';
import { ExportFooter } from './ExportDialogFooter';
import type { ExportDestination } from './exportDestination';
import type { ExportWorkflowModel } from './useExportDialogModel';
import { exportSourceSignature } from './exportSourceSignature';
import { canResaveExport } from './useExportWorkflow';
import { resaveBrowserExport } from './videoExportOperation';

Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href: 'http://localhost:5199/' } } });

function fileDestination(write: (value: unknown) => Promise<void>): ExportDestination {
  return {
    type: 'browser-file',
    label: 'clip.mp4',
    handle: {
      kind: 'file',
      name: 'clip.mp4',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      createWritable: async () => ({ write, close: async () => undefined }),
    },
  };
}

const store = createExportJobStore();
const retained = { blob: new Blob(['rendered']), codec: 'h264' as const };

async function save(destination: ExportDestination): Promise<BackgroundExportJob> {
  const id = store.start({
    label: 'clip.mp4',
    targetPath: null,
    execute: ({ signal, setters }) => resaveBrowserExport(
      { destination, t: (key) => key, ...setters }, 'clip.mp4', retained, signal,
    ),
  });
  const find = () => store.getSnapshot().jobs.find((job) => job.id === id)!;
  while (!isTerminalExportJob(find())) await new Promise<void>((resolve) => { setTimeout(resolve, 1); });
  return find();
}

function bar(job: BackgroundExportJob, outdated = false): string {
  return renderToStaticMarkup(<ExportDeliveryBar workflow={{
    outdated, canResave: canResaveExport(job), delivery: job.delivery, jobs: [job], progress: job.progress, selectedJobId: job.id,
  } as unknown as ExportWorkflowModel} />);
}

// ── Browser render: failed save keeps the file, saving again delivers it ──
const failed = await save(fileDestination(async () => { throw new Error('disk full'); }));
assert.equal(failed.progress.phase, 'failed');
assert.deepEqual(failed.delivery, { retained });
assert.equal(canResaveExport(failed), true);
assert.match(bar(failed), /Rendered but not saved.*clip\.mp4.*Render again/);

const cancelledSave = await save(fileDestination(async () => { throw new DOMException('cancelled', 'AbortError'); }));
assert.equal(canResaveExport(cancelledSave), true, `an aborted write keeps the render (${cancelledSave.progress.phase})`);

let written = '';
const saved = await save(fileDestination(async (value) => { written = await (value as Blob).text(); }));
assert.equal(saved.progress.phase, 'completed');
assert.equal(written, 'rendered');
assert.deepEqual(saved.delivery, { saved: { name: 'clip.mp4', savedPath: 'clip.mp4' } });
assert.equal(canResaveExport(saved), false);
assert.match(bar(saved), /Saved to.*clip\.mp4/);
assert.doesNotMatch(bar(saved), /<button/, 'a browser cannot reveal the file');

// ── Unconfirmable download: complete, but one click from saving again ──
const download = { ...saved, delivery: { retained } };
assert.match(bar(download), /Sent to browser downloads.*Save again/);
assert.equal(canResaveExport(download), false, 'a completed export keeps "Done" as its main action');

// ── Edited since the render: saving the old version is offered, never the default ──
assert.match(bar(failed, true), /changed since this render.*Save again/);
assert.doesNotMatch(bar(failed, true), /Render again/);
const footer = (job: BackgroundExportJob, outdated: boolean, starting = false) => renderToStaticMarkup(<ExportFooter
  tab="video" outputName="clip.mp4" videoSummary="" disabled={false} workflow={{
    outdated, starting, busy: null, clock: 0, canResave: canResaveExport(job), progress: job.progress, renderEngine: 'server',
  } as unknown as ExportWorkflowModel} />);
assert.match(footer(failed, false), /Save again/);
assert.match(footer(failed, true), /Export video/);
assert.match(footer(download, true), /Export video/);
assert.match(footer(failed, false, true), /disabled=""/, 'a second click cannot start another save');

const timeline = {
  id: 'main', name: 'Main', order: 0, fps: 30, width: 1920, height: 1080, selectedId: null,
  items: [{ id: 'a', track: 'V1', startFrame: 0, durationInFrames: 30, name: 'a', kind: 'solid' as const, props: { color: '#000' } }],
};
const other = { ...timeline, id: 'other', items: [] };
const options = {
  state: timeline, timelineId: 'main', tab: 'video' as const, codec: 'h264' as const, resolution: '1080p' as const, fps: 30,
  project: { version: 1, assets: [], mediaFolders: [], timelines: [timeline, other], activeTimelineId: 'main' } as unknown as ProjectDoc,
};
const signature = exportSourceSignature(options);
const withTimelines = (...timelines: unknown[]) => exportSourceSignature({
  ...options, project: { ...options.project, timelines } as unknown as ProjectDoc,
});
assert.equal(withTimelines({ ...timeline, selectedId: 'a', name: 'Renamed' }, other), signature, 'selecting a clip is not an edit');
assert.equal(withTimelines(timeline, { ...other, fps: 60 }), signature, 'an unused timeline does not matter');
assert.notEqual(withTimelines({ ...timeline, items: [{ ...timeline.items[0], startFrame: 1 }] }, other), signature);
assert.notEqual(exportSourceSignature({ ...options, resolution: '720p' }), signature);
const audio = exportSourceSignature({ ...options, tab: 'audio' });
assert.equal(exportSourceSignature({ ...options, tab: 'audio', codec: 'vp8' }), audio, 'video settings do not affect audio');

// ── Memory: one downloaded video at a time; unsaved ones stay until dismissed ──
{
  const memory = createExportJobStore();
  const add = async (label: string, phase: 'completed' | 'failed') => {
    memory.start({ label, targetPath: null, execute: async ({ setters }) => {
      setters.setDelivery({ retained });
      setters.setProgress((current) => current && { ...current, phase });
    } });
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  };
  const held = () => memory.getSnapshot().jobs.filter((job) => job.delivery?.retained).map((job) => job.label);
  await add('unsaved', 'failed');
  await add('first', 'completed');
  assert.deepEqual(held(), ['unsaved', 'first']);
  await add('second', 'completed');
  assert.deepEqual(held(), ['unsaved', 'second']);
}

// ── Desktop folder: path plus reveal ──
Object.assign(window, { openChatCutDesktop: { revealExport: async () => undefined } });
const desktop = {
  ...saved,
  delivery: { saved: { name: 'clip.mp4', savedPath: 'OpenChatCut/clip.mp4', destinationId: 'a'.repeat(43) } },
};
assert.match(bar(desktop), /Saved to.*OpenChatCut\/clip\.mp4.*Show in Folder/);

// ── Nothing rendered yet: no bar, and retry still means render ──
const unrendered = { ...failed, delivery: null };
assert.equal(bar(unrendered), '');
assert.equal(canResaveExport(unrendered), false);

console.log('exportDelivery.verify: finished renders survive a cancelled save');
