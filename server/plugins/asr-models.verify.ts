import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ASR_MODELS, asrModelEntry, asrModelFile, type AsrModelEntry } from '../../shared/asr-models';
import { ggmlCachePath, legacyGgmlCachePath, resolveGgmlPath } from '../../shared/asr-ggml-cache';
import {
  __asrCatalogForVerify, __resetAsrTasks, handleAsrModelsRequest, inspectAsrModel,
} from './asr-models';
import { modelCacheDir } from './hf-proxy';

const server = createServer((req, res) => {
  const pathname = (req.url ?? '').split('?')[0] ?? '';
  void handleAsrModelsRequest(req, res, pathname).catch((error) => {
    res.statusCode = 500;
    res.end(error instanceof Error ? error.message : String(error));
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address === 'object');
const origin = `http://127.0.0.1:${address.port}`;
const mutationPaths = ['/api/asr-models/download', '/api/asr-models/delete'] as const;

async function post(path: string, headers: HeadersInit, id = 'not-in-fixed-catalog'): Promise<Response> {
  return fetch(`${origin}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id }),
  });
}

try {
  for (const path of mutationPaths) {
    assert.equal((await post(path, {
      'Content-Type': 'application/json',
    })).status, 401, `${path} must reject a request without Origin`);
    assert.equal((await post(path, {
      Origin: 'http://evil.example',
      'Content-Type': 'application/json',
    })).status, 401, `${path} must require a trusted same-origin request`);
    assert.equal((await post(path, {
      Origin: origin,
      'Content-Type': 'text/plain',
    })).status, 415, `${path} must reject non-JSON content`);
    assert.equal((await post(path, {
      Origin: origin,
      'Content-Type': 'application/json',
    })).status, 400, `${path} must pass authorization and reject IDs outside the fixed catalog`);
  }

  // Stored verdicts live until ?refresh=1 or a delete. Runs in a temporary home:
  // the delete below must never reach the real model cache.
  const { HOME, USERPROFILE } = process.env;
  const home = await mkdtemp(join(tmpdir(), 'openchatcut-asr-home-'));
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const cacheDir = modelCacheDir();
    assert.ok(cacheDir.startsWith(home), 'the model cache must resolve inside the temporary home');
    const marker = join(cacheDir, '.verified', 'onnx', 'Xenova', 'whisper-tiny');
    const store = async (): Promise<void> => {
      await mkdir(dirname(marker), { recursive: true });
      await writeFile(marker, 'verdict');
    };
    await store();
    assert.equal((await fetch(`${origin}/api/asr-models`)).status, 200);
    assert.equal(existsSync(marker), true, 'a plain listing keeps stored verdicts');
    const refreshed = await (await fetch(`${origin}/api/asr-models?refresh=1`)).json() as { models: unknown[] };
    assert.equal(refreshed.models.length, ASR_MODELS.length);
    assert.equal(existsSync(marker), false, '?refresh=1 drops stored verdicts');
    await store();
    assert.equal((await post('/api/asr-models/delete', {
      Origin: origin, 'Content-Type': 'application/json',
    }, 'tiny')).status, 200);
    assert.equal(existsSync(marker), false, 'deleting a model drops its stored verdict');
  } finally {
    for (const [key, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
} finally {
  server.close();
  await once(server, 'close');
}

assert.deepEqual(ASR_MODELS.map((entry) => entry.revision), [
  '5332fcc35e32a33b86612b9a57a89be7906102b1',
  '608c49e61301901684bc36cac8f74b95ff6b5a8e',
  '2d67713f236afa48a18992566e7647f6ca848e13',
  '8c5b90880ab9f79487ab33613413431bf661d595',
  'b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a',
]);
for (const model of ASR_MODELS) {
  // tiny/base/small carry WebGPU fp16/fp32 variants (7 q8 files + encoder
  // fp16 + decoder fp16 + encoder fp32); medium and large-v3-turbo stay at
  // the plain q8 set (their fp32 encoders are 1.2GB / 2.5GB).
  const expectedFiles = model.id === 'medium' || model.id === 'large-v3-turbo' ? 7 : 10;
  assert.equal(model.files.length, expectedFiles);
  for (const file of model.files) {
    assert(file.sizeBytes > 0);
    assert.match(file.sha256, /^[a-f0-9]{64}$/);
    assert.equal(asrModelFile(model.modelId, model.revision, file.path), file);
  }
}

const tiny = asrModelEntry('tiny');
assert(tiny);
assert.equal(tiny.revision, '5332fcc35e32a33b86612b9a57a89be7906102b1');
assert.equal(
  asrModelFile(tiny.modelId, tiny.revision, 'config.json')?.sha256,
  '2b2e4e519084e0ea028b19b153f95202735a971870d6844aa26e559edd292e94',
);
assert.equal(asrModelFile(tiny.modelId, 'main', 'config.json'), undefined);
assert.equal(asrModelFile(tiny.modelId, tiny.revision, '../config.json'), undefined);

const root = await mkdtemp(join(tmpdir(), 'openchatcut-asr-integrity-'));
const expectedContent = Buffer.from('good');
const entry: AsrModelEntry = {
  id: 'tiny',
  modelId: 'test/asr-integrity',
  revision: 'a'.repeat(40),
  files: [{
    path: 'config.json',
    sizeBytes: expectedContent.length,
    sha256: createHash('sha256').update(expectedContent).digest('hex'),
  }],
  label: 'Test',
  sizeLabel: '4B',
  language: 'Test',
  note: 'Test',
};
try {
  const modelRoot = join(root, entry.modelId);
  await mkdir(modelRoot, { recursive: true });
  await writeFile(join(modelRoot, entry.files[0]!.path), 'baad');
  assert.deepEqual(await inspectAsrModel(entry, root), {
    onnxDownloaded: false, ggmlDownloaded: false, downloaded: false, bytes: 0,
  }, 'same-size corrupted files must not count as downloaded');
  await writeFile(join(modelRoot, entry.files[0]!.path), expectedContent);
  __resetAsrTasks();
  assert.deepEqual(await inspectAsrModel(entry, root), {
    onnxDownloaded: true, ggmlDownloaded: false, downloaded: true, bytes: expectedContent.length,
  }, 'a tier without a companion is complete once its ONNX export verifies');
  const canceledInspection = new AbortController();  canceledInspection.abort(new DOMException('canceled', 'AbortError'));
  await assert.rejects(
    inspectAsrModel(entry, root, canceledInspection.signal),
    (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
    'an aborted inspection must reject even when an integrity result is cached',
  );
} finally {
  await rm(root, { recursive: true, force: true });
}

// Each engine is judged on its own files (#168): desktop whisper.cpp loads only
// the companion and the browser engine only the ONNX export, so either half can
// be ready without the other. `downloaded` still means the complete pack.
{
  const cacheDir = await mkdtemp(join(tmpdir(), 'openchatcut-asr-engines-'));
  const ggmlBytes = Buffer.from('ggml');
  const ggmlEntry: AsrModelEntry = {
    ...entry,
    ggmlFile: {
      fileName: 'ggml-test.bin',
      sizeBytes: ggmlBytes.length,
      sha256: createHash('sha256').update(ggmlBytes).digest('hex'),
      revision: 'b'.repeat(40),
    },
  };
  const onnxPath = join(cacheDir, ggmlEntry.modelId, ggmlEntry.files[0]!.path);
  const ggmlPath = ggmlCachePath(cacheDir, ggmlEntry.ggmlFile!.fileName);
  const onnxOnly = {
    onnxDownloaded: true, ggmlDownloaded: false, downloaded: false, bytes: expectedContent.length,
  };
  try {
    await mkdir(dirname(ggmlPath), { recursive: true });
    await writeFile(ggmlPath, ggmlBytes);
    assert.deepEqual(await inspectAsrModel(ggmlEntry, cacheDir), {
      onnxDownloaded: false, ggmlDownloaded: true, downloaded: false, bytes: ggmlBytes.length,
    }, 'a verified companion alone is ready for the desktop engine');

    await mkdir(dirname(onnxPath), { recursive: true });
    await writeFile(onnxPath, expectedContent);
    assert.deepEqual(await inspectAsrModel(ggmlEntry, cacheDir), {
      onnxDownloaded: true, ggmlDownloaded: true, downloaded: true,
      bytes: expectedContent.length + ggmlBytes.length,
    }, 'onnx + ggml is the complete pack');

    await writeFile(ggmlPath, 'gg!l');
    // Two writes inside one clock tick would share a stat fingerprint.
    await utimes(ggmlPath, 1, 1);
    __resetAsrTasks();
    assert.deepEqual(await inspectAsrModel(ggmlEntry, cacheDir), onnxOnly,
      'a same-size corrupted companion is not ready and does not affect the browser engine');
    await rm(ggmlPath);
    assert.deepEqual(await inspectAsrModel(ggmlEntry, cacheDir), onnxOnly,
      'a missing companion leaves the browser engine ready');
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

// Hashing reads every model byte, so concurrent callers share one pass and the
// passing verdict outlives the process. `createReadStream` calls count the passes.
{
  const cacheDir = await mkdtemp(join(tmpdir(), 'openchatcut-asr-verdict-'));
  const content = Buffer.alloc(32 * 1024 * 1024, 7);
  const large: AsrModelEntry = {
    ...entry,
    files: [{
      path: 'model.onnx',
      sizeBytes: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    }],
  };
  const path = join(cacheDir, large.modelId, 'model.onnx');
  const reads = mock.method(fs, 'createReadStream');
  syncBuiltinESMExports();
  const passes = (): number => reads.mock.calls.filter((call) => call.arguments[0] === path).length;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);

    const giveUp = new AbortController();
    const canceled = assert.rejects(inspectAsrModel(large, cacheDir, giveUp.signal), { name: 'AbortError' });
    const others = [inspectAsrModel(large, cacheDir), inspectAsrModel(large, cacheDir)];
    let settled = false;
    let turns = 0;
    const all = Promise.all(others).finally(() => { settled = true; });
    while (!settled) {
      await setImmediate();
      turns += 1;
      if (passes() > 0) giveUp.abort();
    }
    await canceled;
    assert.deepEqual((await all).map((state) => state.downloaded), [true, true],
      'one caller giving up must not fail the others');
    assert.equal(passes(), 1, 'concurrent inspections share one hash pass');
    assert.ok(turns > 10, `the event loop must keep turning while hashing (${turns} turns)`);

    __resetAsrTasks();
    assert.equal((await inspectAsrModel(large, cacheDir)).downloaded, true);
    assert.equal(passes(), 1, 'a new launch trusts the stored verdict for unchanged files');

    const updated = { ...large, files: [{ ...large.files[0]!, sha256: '0'.repeat(64) }] };
    assert.equal((await inspectAsrModel(updated, cacheDir)).downloaded, false,
      'a verdict must not survive a catalog digest change');
    assert.equal(passes(), 2);

    __resetAsrTasks();
    await writeFile(path, Buffer.alloc(content.length, 8));
    await utimes(path, 1, 1);
    assert.equal((await inspectAsrModel(large, cacheDir)).downloaded, false,
      'a stored verdict must not cover changed files');
    assert.equal(passes(), 3);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
    await rm(cacheDir, { recursive: true, force: true });
  }
}

// GET /api/asr-models reports both engines for every tier, so each client can
// check the engine it is about to run.
{
  const cacheDir = await mkdtemp(join(tmpdir(), 'openchatcut-asr-catalog-'));
  try {
    const rows = await __asrCatalogForVerify(cacheDir);
    assert.deepEqual(rows.map((row) => row.id), ASR_MODELS.map((model) => model.id));
    for (const row of rows) {
      assert.deepEqual(
        [row.onnxDownloaded, row.ggmlDownloaded, row.downloaded, row.bytes],
        [false, false, false, 0],
        `${row.id}: an empty cache reports every engine as not downloaded`,
      );
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

// The listing never waits for a hash: the first launch after an install or an update hashed
// 1.6 GB inside this request (32 s) while the page's own assets queued behind the reads.
{
  const cacheDir = await mkdtemp(join(tmpdir(), 'openchatcut-asr-listing-'));
  const model = asrModelEntry('tiny')!;
  const reads = mock.method(fs, 'createReadStream');
  syncBuiltinESMExports();
  mock.timers.enable({ apis: ['setTimeout'] });
  const row = async (waitForHash = false) =>
    (await __asrCatalogForVerify(cacheDir, waitForHash)).find((entry) => entry.id === 'tiny')!;
  try {
    __resetAsrTasks();
    for (const file of model.files) {
      const path = join(cacheDir, model.modelId, ...file.path.split('/'));
      await mkdir(dirname(path), { recursive: true });
      // Right size, wrong content: only a hash can tell.
      await writeFile(path, '');
      await truncate(path, file.sizeBytes);
    }
    const listings = await Promise.all([row(), row()]);
    assert.deepEqual(listings.map((state) => state.onnxDownloaded), [true, true]);
    assert.equal(reads.mock.callCount(), 0, 'a listing answers from sizes, without reading a model file');

    mock.timers.tick(30_000);
    const deadline = performance.now() + 30_000;
    while ((await row()).onnxDownloaded) {
      assert.ok(performance.now() < deadline, 'the background hash must correct the listing');
      await setImmediate();
    }
    assert.equal(reads.mock.callCount(), 1, 'one background pass for both listings, stopped at the first bad file');

    __resetAsrTasks();
    assert.equal((await row(true)).onnxDownloaded, false, 'a transcription waits for the hash');
  } finally {
    mock.timers.reset();
    reads.mock.restore();
    syncBuiltinESMExports();
    await rm(cacheDir, { recursive: true, force: true });
  }
}

// The GGML companion is written by the downloader and read by inspection and
// by the desktop whisper.cpp worker. Those must name the same file: a download
// that lands anywhere else leaves every GGML-bearing tier permanently
// "not downloaded" and silently disables the desktop native engine.
{
  const cacheDir = await mkdtemp(join(tmpdir(), 'asr-ggml-'));
  try {
    const fileName = 'ggml-companion-test.bin';
    assert.equal(
      ggmlCachePath(cacheDir, fileName),
      join(cacheDir, 'ggml', fileName),
      'the canonical companion path is <cache>/ggml/<file>',
    );
    assert.notEqual(
      legacyGgmlCachePath(cacheDir, fileName),
      ggmlCachePath(cacheDir, fileName),
      'the pre-fix hf-proxy layout is a different directory',
    );

    // A stranded legacy download is adopted in place rather than re-fetched.
    const legacy = legacyGgmlCachePath(cacheDir, fileName);
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, 'ggml-bytes');
    const adopted = resolveGgmlPath(cacheDir, fileName);
    assert.equal(adopted, ggmlCachePath(cacheDir, fileName));
    assert.equal(existsSync(adopted), true, 'the legacy companion is moved to the canonical path');
    assert.equal(existsSync(legacy), false, 'the legacy copy is not left behind');
    assert.equal(await readFile(adopted, 'utf8'), 'ggml-bytes', 'adoption preserves the bytes');
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

// Every catalog companion must be a real whisper.cpp artifact name. A tier
// that names a file the upstream repo does not publish can never load
// natively, which is how `ggml-medium-q5_1.bin` disabled the medium tier.
for (const entry of ASR_MODELS) {
  if (!entry.ggmlFile) continue;
  const { fileName, sizeBytes, sha256, revision } = entry.ggmlFile;
  assert.match(fileName, /^ggml-[a-z0-9._-]+\.bin$/, `${entry.id}: implausible ggml file name ${fileName}`);
  assert.ok(sizeBytes > 0, `${entry.id}: ggml size must be positive`);
  assert.match(sha256, /^[a-f0-9]{64}$/, `${entry.id}: ggml sha256 must be a lowercase digest`);
  assert.match(revision, /^[a-f0-9]{40}$/, `${entry.id}: ggml revision must be a pinned commit`);
}

// The tiers the desktop engine is expected to serve must all carry a companion,
// otherwise they silently fall back to the browser wasm engine.
for (const id of ['tiny', 'base', 'small', 'medium', 'large-v3-turbo']) {
  assert.ok(asrModelEntry(id)?.ggmlFile, `tier ${id} must record a GGML companion for the desktop engine`);
}

console.log('asr-models.verify: mutation authorization and JSON contract OK');
