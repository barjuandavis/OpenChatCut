import assert from 'node:assert/strict';
import {
  chooseExportDestination,
  DEFAULT_EXPORT_DESTINATION,
  ExportDestinationError,
  exportDestinationErrorMessage,
  ensureExportDestinationWritable,
  requireExportDestination,
  restoreExportDestination,
  writeBlobToDestination,
  writeUrlToDestination,
  type BrowserExportDirectoryHandle,
  type ExportDestination,
} from './exportDestination';
import { ExportFailureError } from './exportFailure';
import { exportDestinationMatchesFilename } from './useExportDestination';

const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalFetch = globalThis.fetch;
const indexedDbDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}


function installWindow(value: unknown): void {
  Object.defineProperty(globalThis, 'window', { configurable: true, value });
}

function installIndexedDb(): void {
  const database = {
    objectStoreNames: { contains: () => true },
    transaction: () => {
      const transaction = {
        error: null,
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        objectStore: () => ({
          put: () => queueMicrotask(() => transaction.oncomplete?.()),
        }),
      };
      return transaction;
    },
    close: () => undefined,
  };
  const factory = {
    open: () => {
      const request = {
        result: database,
        onsuccess: null as (() => void) | null,
      };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: factory });
}

async function verifyBrowserDirectoryWrite(): Promise<void> {
  let permission: 'prompt' | 'granted' = 'prompt';
  let requested = 0;
  let written = '';
  let closed = false;
  const handle: BrowserExportDirectoryHandle = {
    kind: 'directory',
    name: 'Exports',
    queryPermission: async () => permission,
    requestPermission: async () => { requested += 1; permission = 'granted'; return permission; },
    getFileHandle: async (name) => {
      assert.equal(name, 'clip.mp4');
      return { createWritable: async () => ({
        write: async (value) => { written = value instanceof Blob ? await value.text() : String(value); },
        close: async () => { closed = true; },
      }) };
    },
  };
  const destination: ExportDestination = { type: 'browser-directory', label: 'Exports', handle };
  await ensureExportDestinationWritable(destination);
  await writeBlobToDestination(destination, 'clip.mp4', new Blob(['video']));
  assert.equal(requested, 1);
  assert.equal(written, 'video');
  assert.equal(closed, true);
}

async function verifySingleFileUsesSavePicker(): Promise<void> {
  let savePickerCalls = 0;
  let directoryPickerCalls = 0;
  let written = '';
  let suggestedName = '';
  const fileHandle = {
    kind: 'file',
    name: 'clip.mp4',
    queryPermission: async () => 'granted' as const,
    requestPermission: async () => 'granted' as const,
    createWritable: async () => ({
      write: async (value: unknown) => {
        written = value instanceof Blob ? await value.text() : String(value);
      },
      close: async () => undefined,
    }),
  };
  installWindow({
    location: { href: 'http://localhost:5199/' },
    showSaveFilePicker: async (options: { suggestedName: string }) => {
      savePickerCalls += 1;
      suggestedName = options.suggestedName;
      return fileHandle;
    },
    showDirectoryPicker: async () => {
      directoryPickerCalls += 1;
      throw new Error('directory picker invoked for a single-file export');
    },
  });
  const choose = chooseExportDestination as (
    suggestedFilename?: string,
  ) => Promise<ExportDestination | null>;
  const selected = await choose('clip.mp4');
  assert.equal(savePickerCalls, 1);
  assert.equal(directoryPickerCalls, 0);
  assert.equal(selected?.type, 'browser-file');
  assert.equal(suggestedName, 'clip.mp4');
  assert.ok(selected);
  await writeBlobToDestination(selected, 'clip.mp4', new Blob(['video']));
  assert.equal(written, 'video');
}

async function verifyUnsupportedBrowserReportsPickerError(): Promise<void> {
  installWindow({ location: { href: 'http://localhost:5199/' } });
  await assert.rejects(
    () => chooseExportDestination('clip.mp4'),
    (error) => error instanceof ExportDestinationError
      && error.key === 'This browser does not support choosing an export folder. Use Chrome, Edge, or the desktop app.',
  );
}

async function verifyMultiFileUsesDirectoryPicker(): Promise<void> {
  let savePickerCalls = 0;
  let directoryPickerCalls = 0;
  let pickerMode = '';
  const handle: BrowserExportDirectoryHandle = {
    kind: 'directory',
    name: 'Exports',
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    getFileHandle: async () => ({
      createWritable: async () => ({ write: async () => undefined, close: async () => undefined }),
    }),
  };
  installIndexedDb();
  installWindow({
    location: { href: 'http://localhost:5199/' },
    showSaveFilePicker: async () => {
      savePickerCalls += 1;
      throw new Error('save picker invoked for a multi-file export');
    },
    showDirectoryPicker: async (options: { mode: string }) => {
      directoryPickerCalls += 1;
      pickerMode = options.mode;
      return handle;
    },
  });
  const selected = await chooseExportDestination();
  assert.equal(savePickerCalls, 0);
  assert.equal(directoryPickerCalls, 1);
  assert.equal(pickerMode, 'readwrite');
  assert.equal(selected?.type, 'browser-directory');
}

async function verifyPickerCancellation(): Promise<void> {
  installWindow({
    location: { href: 'http://localhost:5199/' },
    showSaveFilePicker: async () => { throw new DOMException('cancelled', 'AbortError'); },
  });
  assert.equal(await chooseExportDestination('clip.mp4'), null);
  installWindow({
    location: { href: 'http://localhost:5199/' },
    showDirectoryPicker: async () => { throw new DOMException('cancelled', 'AbortError'); },
  });
  assert.equal(await chooseExportDestination(), null);
}

function verifyDestinationCompatibility(): void {
  const fileHandle = {
    kind: 'file' as const,
    name: 'clip.mp4',
    queryPermission: async () => 'granted' as const,
    requestPermission: async () => 'granted' as const,
    createWritable: async () => ({ write: async () => undefined, close: async () => undefined }),
  };
  const file: ExportDestination = { type: 'browser-file', label: 'clip.mp4', handle: fileHandle };
  assert.equal(exportDestinationMatchesFilename(file, 'clip.mp4', 'clip.mp4'), true);
  assert.equal(exportDestinationMatchesFilename(file, 'clip.mp4', 'clip.webm'), false);
  assert.equal(exportDestinationMatchesFilename(file, 'clip.mp4', undefined), false);
  const desktopFile: ExportDestination = {
    type: 'desktop-file',
    grantId: 'a'.repeat(43),
    label: 'chosen.fcpxml',
    filename: 'chosen.fcpxml',
  };
  assert.equal(exportDestinationMatchesFilename(desktopFile, 'project.fcpxml', 'project.fcpxml'), true);
  assert.equal(exportDestinationMatchesFilename(desktopFile, 'project.fcpxml', 'other.fcpxml'), false);
  const directory: ExportDestination = {
    type: 'browser-directory',
    label: 'Exports',
    handle: {
      kind: 'directory',
      name: 'Exports',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFileHandle: async () => ({ createWritable: fileHandle.createWritable }),
    },
  };
  assert.equal(exportDestinationMatchesFilename(directory, undefined, undefined), true);
  assert.equal(exportDestinationMatchesFilename(directory, undefined, 'clip.mp4'), false);
  assert.equal(exportDestinationMatchesFilename(
    { type: 'desktop-directory', label: 'OpenChatCut', grantId: 'a'.repeat(43) }, undefined, 'clip.mp4',
  ), true, 'a desktop folder is used for single-file exports, so no Save dialog appears after rendering');
  assert.equal(exportDestinationMatchesFilename(DEFAULT_EXPORT_DESTINATION, undefined, 'clip.mp4'), true);
}

async function verifyBrowserStreamCancellationAbortsWritable(): Promise<void> {
  const writeStarted = deferred();
  const writeGate = deferred();
  const controller = new AbortController();
  let aborts = 0;
  let closes = 0;
  const destination: ExportDestination = {
    type: 'browser-file',
    label: 'clip.mp4',
    handle: {
      kind: 'file',
      name: 'clip.mp4',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      createWritable: async () => ({
        write: async () => {
          writeStarted.resolve();
          await writeGate.promise;
        },
        close: async () => { closes += 1; },
        abort: async () => { aborts += 1; },
      }),
    },
  };
  globalThis.fetch = (async () => new Response('streamed-video')) as typeof fetch;
  const writing = writeUrlToDestination(
    destination,
    'clip.mp4',
    '/media/uploads/source.mp4',
    controller.signal,
  );
  await writeStarted.promise;
  controller.abort(new DOMException('cancelled', 'AbortError'));
  writeGate.resolve();
  await assert.rejects(
    writing,
    (error) => error instanceof DOMException && error.name === 'AbortError',
  );
  assert.equal(aborts, 1, 'aborting a streamed browser write cleans up the writable');
  assert.equal(closes, 0, 'an aborted writable is not closed as a successful target');
}

async function verifyEmptyOutputIsRejected(): Promise<void> {
  let opens = 0;
  let aborts = 0;
  let closes = 0;
  const destination: ExportDestination = {
    type: 'browser-file',
    label: 'empty.mp4',
    handle: {
      kind: 'file',
      name: 'empty.mp4',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      createWritable: async () => {
        opens += 1;
        return {
          write: async () => undefined,
          close: async () => { closes += 1; },
          abort: async () => { aborts += 1; },
        };
      },
    },
  };
  await assert.rejects(
    () => writeBlobToDestination(destination, 'empty.mp4', new Blob()),
    (error) => error instanceof ExportFailureError
      && error.failure.code === 'export_output_empty'
      && error.message === 'The exported file is empty.',
  );
  assert.equal(opens, 0, 'an empty blob is rejected before opening its destination');

  globalThis.fetch = (async () => new Response(new Uint8Array())) as typeof fetch;
  await assert.rejects(
    () => writeUrlToDestination(destination, 'empty.mp4', '/media/uploads/empty.mp4'),
    /The exported file is empty/,
  );
  assert.equal(opens, 1);
  assert.equal(aborts, 1, 'an empty response aborts its opened writable');
  assert.equal(closes, 0, 'an empty response never commits its destination');
}

async function verifyDestinationIsRequiredBeforeRendering(): Promise<void> {
  installWindow({
    location: { href: 'http://localhost:5199/' },
    openChatCutDesktop: { restoreExportDirectory: async () => { throw new Error('EACCES'); } },
  });
  await assert.rejects(requireExportDestination(DEFAULT_EXPORT_DESTINATION),
    /The selected export folder is unavailable/, 'desktop reports a missing folder before the render starts');
  installWindow({ location: { href: 'http://localhost:5199/' } });
  assert.equal(await requireExportDestination(DEFAULT_EXPORT_DESTINATION), DEFAULT_EXPORT_DESTINATION);
}

async function verifyDesktopRestoreAndStreaming(): Promise<void> {
  const grant = { grantId: 'a'.repeat(43), label: 'Exports' };
  const fileGrant = { ...grant, label: 'chosen.fcpxml', filename: 'chosen.fcpxml' };
  let suggestedFilename = '';
  installWindow({
    location: { href: 'http://localhost:5199/' },
    openChatCutDesktop: {
      restoreExportDirectory: async () => grant,
      selectExportDirectory: async () => grant,
      selectExportFile: async (suggested: string) => {
        suggestedFilename = suggested;
        return fileGrant;
      },
    },
  });
  assert.deepEqual(await restoreExportDestination(), { type: 'desktop-directory', ...grant });
  assert.deepEqual(await requireExportDestination(DEFAULT_EXPORT_DESTINATION), { type: 'desktop-directory', ...grant },
    'exporting before the folder is restored must not fall back to a browser download');
  assert.deepEqual(await chooseExportDestination(), { type: 'desktop-directory', ...grant });
  assert.deepEqual(
    await chooseExportDestination('project.fcpxml'),
    { type: 'desktop-file', ...fileGrant },
  );
  assert.equal(suggestedFilename, 'project.fcpxml');
  const requests: string[] = [];
  let uploaded = '';
  let failDestination = false;
  let keepExisting: string | null = null;
  let writtenName = 'clip (2).mp4';
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (failDestination) {
      return Response.json({
        error: 'export target is already being written',
        failure: {
          stage: 'destination',
          code: 'export_target_leased',
          retryable: true,
          cleanupStatus: 'not-required',
          targetPath: '/tmp/Exports/clip.mp4',
          message: 'export target is already being written',
        },
      }, { status: 409 });
    }
    uploaded = new Headers(init?.headers).get('X-OpenChatCut-Export-Source')
      ?? await new Response(init?.body).text();
    keepExisting = new Headers(init?.headers).get('X-OpenChatCut-Export-Keep-Existing');
    return new Response(null, { status: 204, headers: { 'X-OpenChatCut-Export-Filename': encodeURIComponent(writtenName) } });
  }) as typeof fetch;
  const destination: ExportDestination = { type: 'desktop-directory', ...grant };
  assert.equal(await writeUrlToDestination(destination, 'clip.mp4', '/media/uploads/source.mp4'), 'clip (2).mp4');
  assert.equal(keepExisting, '1', 'a folder export must not replace a file the user was not asked about');
  assert.deepEqual(requests, [
    `/api/export-destinations/${grant.grantId}/clip.mp4`,
  ]);
  assert.equal(uploaded, '/media/uploads/source.mp4');
  requests.length = 0;
  const fileDestination: ExportDestination = { type: 'desktop-file', ...fileGrant };
  writtenName = 'chosen.fcpxml';
  await writeBlobToDestination(fileDestination, 'project.fcpxml', new Blob(['xml']));
  assert.equal(keepExisting, null, 'the native Save dialog already confirmed replacing the chosen file');
  assert.deepEqual(
    requests,
    [`/api/export-destinations/${grant.grantId}/chosen.fcpxml`],
    'desktop single-file saves must honor the native picker filename',
  );
  await assert.rejects(() => writeBlobToDestination(destination, '../clip.mp4', new Blob()), /The export filename is invalid/);
  failDestination = true;
  await assert.rejects(
    () => writeBlobToDestination(destination, 'clip.mp4', new Blob(['racer'])),
    (error: unknown) => error instanceof ExportFailureError
      && error.failure.stage === 'destination'
      && error.failure.code === 'export_target_leased'
      && error.failure.retryable
      && error.failure.targetPath === '/tmp/Exports/clip.mp4',
  );
}

try {
  installWindow({ location: { href: 'http://localhost:5199/' } });
  assert.equal(DEFAULT_EXPORT_DESTINATION.type, 'downloads');
  assert.equal(
    exportDestinationErrorMessage(
      new ExportDestinationError('Reading the exported file failed (HTTP {status}).', { status: 404 }),
      (key, params) => key === 'Reading the exported file failed (HTTP {status}).'
        ? `Reading failed (${params?.status})`
        : key,
    ),
    'Reading failed (404)',
  );
  await verifyBrowserDirectoryWrite();
  await verifySingleFileUsesSavePicker();
  await verifyUnsupportedBrowserReportsPickerError();
  await verifyMultiFileUsesDirectoryPicker();
  await verifyPickerCancellation();
  verifyDestinationCompatibility();
  await verifyBrowserStreamCancellationAbortsWritable();
  await verifyEmptyOutputIsRejected();
  await verifyDestinationIsRequiredBeforeRendering();
  await verifyDesktopRestoreAndStreaming();
  console.log('export destination verification passed');
} finally {
  globalThis.fetch = originalFetch;
  if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
  else Reflect.deleteProperty(globalThis, 'window');
  if (indexedDbDescriptor) Object.defineProperty(globalThis, 'indexedDB', indexedDbDescriptor);
  else Reflect.deleteProperty(globalThis, 'indexedDB');
}
