// A finished render is never lost to a cancelled or failed save, and the dialog says where it went.
// Run: npx tsx --tsconfig tsconfig.app.json src/export/exportDelivery.verify.tsx
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { createExportJobStore, isTerminalExportJob, type BackgroundExportJob } from './backgroundExportStore';
import { ExportDeliveryBar } from './ExportDeliveryBar';
import type { ExportDestination } from './exportDestination';
import type { ExportWorkflowModel } from './useExportDialogModel';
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

function bar(job: BackgroundExportJob): string {
  return renderToStaticMarkup(<ExportDeliveryBar workflow={{
    canResave: canResaveExport(job), delivery: job.delivery, jobs: [job], progress: job.progress, selectedJobId: job.id,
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
