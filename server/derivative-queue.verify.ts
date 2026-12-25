// Cold-load derivative 500s. When a project with freshly imported media first
// renders, React mounts the preview hooks, tears them down (StrictMode remount /
// page reload) and remounts immediately. The teardown aborts the in-flight
// /api/waveform + /api/filmstrip fetch; the server aborts the ffmpeg build.
//
// Two independent defects turned that into "POST /api/waveform 500" on first visit
// (self-healing on refresh):
//   1. DerivativeQueue kept the aborted job registered while the killed child was
//      still exiting, so the remount's retry attached to a promise that was
//      already doomed to reject with AbortError — a live request got the
//      cancellation as its answer.
//   2. handleDerivativeError classified every non-spawn error as 500, including
//      that AbortError.
// Both are asserted below, along with the cache/error behaviour that must not change.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

// The upload root comes from the runtime profile, resolved when media-dir loads.
process.env.OPENCHATCUT_DATA_DIR = mkdtempSync(join(tmpdir(), 'derivative-queue-verify-'));

const { ffmpegBin } = await import('../server/media-binaries.ts');
const { uploadDir } = await import('../server/media-dir.ts');
const { DerivativeQueue } = await import('../server/derivative-queue.ts');
const { readPerfSessionEvents, startPerfRecorder, stopPerfRecorder } = await import('../server/perf-store.ts');
const { buildFilmstrip } = await import('../server/plugins/media-preview-transforms.ts');
const {
  handleDerivativeError, isDerivativeCancellation, mediaPreviewPlugin, previewCachePath, prunePreviewCache,
} = await import('../server/plugins/media-preview.ts');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function abortError(): Error {
  const error = new Error('derivative request cancelled');
  error.name = 'AbortError';
  return error;
}

// ── 1. The regression: a retry during teardown must not inherit AbortError ──
{
  const queue = new DerivativeQueue(1);
  let abortSeen = false;
  const first = queue.acquire('peaks-key', (signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      abortSeen = true;
      // ffmpeg dies a few ticks after SIGKILL — exactly the window a remount
      // retry arrives in.
      setTimeout(() => reject(abortError()), 15);
    });
  }));
  void first.promise.catch(() => {}); // the cancelled consumer is gone
  await tick();
  first.release();
  assert.equal(abortSeen, true, 'releasing the last consumer must abort the running build');

  const retry = queue.acquire('peaks-key', () => Promise.resolve('fresh build'));
  assert.equal(
    await retry.promise,
    'fresh build',
    'a request arriving while the cancelled child exits must rebuild, not receive its AbortError',
  );
  retry.release();
}

// ── 2. Unchanged: concurrent requests still share one completed build ──
{
  const queue = new DerivativeQueue(1);
  let runs = 0;
  const work = async () => { runs += 1; return 'v'; };
  const a = queue.acquire('shared-key', work);
  const b = queue.acquire('shared-key', work);
  assert.deepEqual(await Promise.all([a.promise, b.promise]), ['v', 'v']);
  assert.equal(runs, 1, 'concurrent consumers share one build');
  a.release();
  b.release();
}

// ── 2b. High-priority derivatives jump ahead of queued low-priority proxies ──
{
  const queue = new DerivativeQueue(1);
  const order: string[] = [];
  let releaseBlocker!: () => void;
  const blocker = queue.acquire('blocker', () => new Promise<string>((resolve) => {
    releaseBlocker = () => resolve('done');
  }), 'low');
  const low = queue.acquire('proxy-job', async () => { order.push('low'); return 'low'; }, 'low');
  const high = queue.acquire('wave-job', async () => { order.push('high'); return 'high'; }, 'high');
  await tick();
  releaseBlocker();
  await Promise.all([blocker.promise, low.promise, high.promise]);
  assert.deepEqual(order, ['high', 'low'], 'high-priority jobs must run before queued low-priority jobs');
  blocker.release();
  low.release();
  high.release();
}

// ── 2c. Proxies hold one slot of their own and never block fast derivatives ──
for (const concurrency of [1, 2]) {
  const queue = new DerivativeQueue(concurrency);
  const finish: Array<() => void> = [];
  let proxiesRunning = 0;
  const encode = () => new Promise<void>((resolve) => { proxiesRunning += 1; finish.push(resolve); });
  const proxies = ['proxy-a', 'proxy-b'].map((key) => queue.acquire(key, encode, 'low'));
  await tick();
  assert.equal(proxiesRunning, 1, 'only one proxy encodes at a time');
  const wave = queue.acquire('wave', async () => 'peaks');
  assert.equal(await Promise.race([wave.promise, tick().then(tick).then(() => 'blocked')]), 'peaks', 'a waveform runs during a proxy encode');
  finish[0]!();
  await proxies[0]!.promise;
  await tick();
  assert.equal(proxiesRunning, 2, 'the next proxy starts when the slot frees');
  finish[1]!();
  await proxies[1]!.promise;
  for (const lease of [...proxies, wave]) lease.release();
}

// ── 2d. Queued work runs poster > waveform > filmstrip, whatever the arrival order ──
{
  const queue = new DerivativeQueue(1);
  const order: string[] = [];
  const finish: Array<() => void> = [];
  const hold = () => new Promise<void>((resolve) => { finish.push(resolve); });
  const holders = [queue.acquire('running-wave', hold), queue.acquire('running-poster', hold, 'urgent')];
  const queued = (['bulk', 'high', 'urgent'] as const).map((priority) => (
    queue.acquire(`queued-${priority}`, async () => { order.push(priority); }, priority)
  ));
  await tick();
  assert.deepEqual(order, [], 'every slot is taken');
  for (const done of finish) done();
  await Promise.all([...holders, ...queued].map((lease) => lease.promise));
  assert.deepEqual(order, ['urgent', 'high', 'bulk']);
  for (const lease of [...holders, ...queued]) lease.release();
}

// ── 2e. Long filmstrips block neither a waveform nor a poster ──
{
  const queue = new DerivativeQueue(2);
  const finish: Array<() => void> = [];
  const running: string[] = [];
  const hold = (key: string, priority: 'urgent' | 'high' | 'bulk') => queue.acquire(key, () => new Promise<void>((resolve) => {
    running.push(key);
    finish.push(resolve);
  }), priority);
  const leases = [hold('strip-a', 'bulk'), hold('strip-b', 'bulk'), hold('strip-c', 'bulk')];
  await tick();
  assert.deepEqual(running, ['strip-a'], 'filmstrips leave one slot free');
  leases.push(hold('wave', 'high'), hold('poster', 'urgent'));
  await tick();
  assert.deepEqual(running, ['strip-a', 'wave', 'poster'], 'a poster starts at once while the pool is full');
  for (let index = 0; index < leases.length; index += 1) {
    finish[index]!();
    await tick();
    await tick();
  }
  await Promise.all(leases.map((lease) => lease.promise));
  assert.equal(running.length, 5, 'every filmstrip still runs');
  for (const lease of leases) lease.release();
}

// ── 3. AbortError is a retryable "not ready", never a 500 ──
interface FakeResponse { statusCode: number; body: string; destroyed: boolean; writableEnded: boolean }
function fakeResponse(): { res: ServerResponse; seen: FakeResponse; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  const seen: FakeResponse = { statusCode: 0, body: '', destroyed: false, writableEnded: false };
  const res = {
    get statusCode() { return seen.statusCode; },
    set statusCode(value: number) { seen.statusCode = value; },
    get destroyed() { return seen.destroyed; },
    get writableEnded() { return seen.writableEnded; },
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = String(value); },
    end(chunk?: string) { seen.body = String(chunk ?? ''); seen.writableEnded = true; },
  };
  return { res: res as unknown as ServerResponse, seen, headers };
}

assert.equal(isDerivativeCancellation(abortError()), true);
assert.equal(isDerivativeCancellation(new Error('boo')), false);

{
  const { res, seen, headers } = fakeResponse();
  const logged: string[] = [];
  handleDerivativeError(res, (message) => logged.push(message), 'waveform', abortError());
  assert.equal(seen.statusCode, 503, 'a cancelled build must not answer 500');
  assert.equal(headers['retry-after'], '1');
  assert.deepEqual(JSON.parse(seen.body), { error: 'derivative not ready', retryable: true });
  assert.deepEqual(logged, [], 'a client cancellation is not a server error to log');
}

{
  const { res, seen } = fakeResponse();
  const logged: string[] = [];
  handleDerivativeError(res, (message) => logged.push(message), 'waveform', new Error('ffmpeg peaks exit 1: bad input'));
  assert.equal(seen.statusCode, 500, 'a real build failure still surfaces as an error');
  assert.deepEqual(logged, ['[waveform] ffmpeg peaks exit 1: bad input']);
}

{
  const { res, seen } = fakeResponse();
  handleDerivativeError(res, () => undefined, 'filmstrip', new Error('spawn ffmpeg ENOENT'));
  assert.equal(seen.statusCode, 503, 'a missing binary is "unavailable", not "internal error"');
}

{
  const { res, seen } = fakeResponse();
  seen.destroyed = true;
  handleDerivativeError(res, () => undefined, 'waveform', abortError());
  assert.equal(seen.statusCode, 0, 'nothing is written to a socket that is already gone');
}

// ── 4. Live routes: a completed build is cached and served; real errors still error ──
const uploads = uploadDir();
await mkdir(uploads, { recursive: true });
const tone = join(uploads, 'verify-tone.wav');
const garbage = join(uploads, 'verify-garbage.mp4');
await new Promise<void>((resolve, reject) => {
  const child = spawn(ffmpegBin(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', tone]);
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`))));
});
await writeFile(garbage, 'this is not media');

// ── 3b. Cleanup: old entries go, a just-finished proxy stays, abandoned temps are swept ──
{
  const dir = join(uploads, '.preview');
  await mkdir(dir, { recursive: true });
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  const ages: Record<string, number> = {
    'old.strip.jpg': 2 * 3_600_000,
    'new.v2.proxy.mp4': 0,
    [`crashed.proxy.mp4.${id}.tmp.mp4`]: 2 * 3_600_000,
    [`running.v2.proxy.mp4.${id}.tmp.mp4`]: 60_000,
  };
  for (const [name, age] of Object.entries(ages)) {
    await writeFile(join(dir, name), 'data');
    const at = new Date(Date.now() - age);
    await utimes(join(dir, name), at, at);
  }
  const left = async () => (await Promise.all(Object.keys(ages).map(async (name) => (
    await stat(join(dir, name)).then(() => name, () => null)
  )))).filter(Boolean);

  delete process.env.MEDIA_PREVIEW_MAX_BYTES;
  await prunePreviewCache();
  assert.deepEqual(await left(), ['old.strip.jpg', 'new.v2.proxy.mp4', `running.v2.proxy.mp4.${id}.tmp.mp4`], 'only the abandoned temp is swept');
  process.env.MEDIA_PREVIEW_MAX_BYTES = '1';
  await prunePreviewCache();
  assert.deepEqual(await left(), ['new.v2.proxy.mp4', `running.v2.proxy.mp4.${id}.tmp.mp4`], 'over budget, a just-finished proxy survives');
  delete process.env.MEDIA_PREVIEW_MAX_BYTES;
}

const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>();
const logged: string[] = [];
const fakeVite = {
  config: { logger: { error: (message: string) => logged.push(message) } },
  middlewares: { use: (path: string, handler: (req: IncomingMessage, res: ServerResponse) => void) => { routes.set(path, handler); } },
  httpServer: null,
};
const configure = mediaPreviewPlugin().configureServer;
if (typeof configure !== 'function') throw new Error('media-preview plugin must configure routes');
configure(fakeVite as never);
assert.deepEqual([...routes.keys()].sort(), [
  '/api/filmstrip', '/api/loudness', '/api/media-frame', '/api/media-poster', '/api/preview-proxy', '/api/preview-proxy-file', '/api/waveform',
]);

const server = createServer((req, res) => {
  const path = (req.url ?? '/').split('?', 1)[0]!;
  const handler = routes.get(path);
  if (!handler) { res.statusCode = 404; res.end(); return; }
  handler(req, res);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (!address || typeof address === 'string') throw new Error('no port');
const origin = `http://127.0.0.1:${address.port}`;
const waveform = (src: string) => fetch(`${origin}/api/waveform?src=${encodeURIComponent(src)}`);

try {
  const first = await waveform('/media/uploads/verify-tone.wav');
  assert.equal(first.status, 200);
  const firstBody = await first.text();

  // #282 versioned the waveform cache name; the verify must follow production.
  const cache = previewCachePath('verify-tone.wav', await stat(tone).then((s) => ({ size: s.size, mtimeMs: s.mtimeMs })), 'waveform-v2.peaks', 'json');
  assert.ok(await stat(cache).then((s) => s.isFile(), () => false), 'the completed build is cached');

  const second = await waveform('/media/uploads/verify-tone.wav');
  assert.equal(second.status, 200);
  assert.equal(await second.text(), firstBody, 'the cached build is served byte-identically');
  assert.deepEqual(JSON.parse(firstBody).peaksPerSecond, 100);
  assert.ok(JSON.parse(firstBody).peaks.length > 0, 'the tone produced peaks');

  const broken = await waveform('/media/uploads/verify-garbage.mp4');
  assert.equal(broken.status, 500, 'a real ffprobe failure is still an error');
  assert.match(String(((await broken.json()) as { error?: string }).error), /ffprobe/);

  const missing = await waveform('/media/uploads/no-such-file.mp4');
  assert.equal(missing.status, 404);

  // A proxy goes through the real lanes and cache, and its URL serves the file.
  const made = spawn(ffmpegBin(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=1', '-pix_fmt', 'yuv420p', join(uploads, 'verify-clip.mp4')]);
  assert.deepEqual(await once(made, 'close'), [0, null]);
  const proxied = await fetch(`${origin}/api/preview-proxy?src=${encodeURIComponent('/media/uploads/verify-clip.mp4')}&force=1`);
  const { proxy } = await proxied.json() as { proxy: { status: string; previewSrc: string } };
  assert.equal(proxy.status, 'ready');
  const served = await fetch(`${origin}${proxy.previewSrc}`);
  assert.equal(served.status, 200);
  assert.ok((await served.arrayBuffer()).byteLength > 0);

  // A filmstrip costs one extraction and one tile process, not one process per cell,
  // and shows the same frames as the per-cell build it replaces.
  const recorder = startPerfRecorder()!;
  const strip = await fetch(`${origin}/api/filmstrip?src=${encodeURIComponent('/media/uploads/verify-clip.mp4')}`);
  assert.equal(strip.status, 200);
  assert.equal(strip.headers.get('content-type'), 'image/jpeg');
  await recorder.flush();
  const spawned = (await readPerfSessionEvents(recorder.sessionId))
    .filter((event) => event.type === 'span' && event.cat === 'process' && event.op.startsWith('ffmpeg'));
  stopPerfRecorder();
  assert.equal(spawned.length, 2, `a filmstrip spawned ${spawned.length} ffmpeg processes`);
  const actual = join(uploads, 'strip-actual.jpg');
  const expected = join(uploads, 'strip-expected.jpg');
  await writeFile(actual, Buffer.from(await strip.arrayBuffer()));
  await buildFilmstrip(join(uploads, 'verify-clip.mp4'), { durationMs: 1000, width: 320, height: 180, hasAudio: false }, expected, new AbortController().signal);
  // psnr rejects inputs of different sizes, so this also pins the strip geometry.
  const compare = spawnSync(ffmpegBin(), ['-hide_banner', '-i', actual, '-i', expected, '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
  assert.equal(compare.status, 0, compare.stderr);
  const psnr = /average:(\S+)/.exec(compare.stderr)?.[1];
  assert.ok(psnr === 'inf' || Number(psnr) > 35, `filmstrip cells differ from the per-cell build (PSNR ${psnr})`);
} finally {
  server.close();
  await rm(process.env.OPENCHATCUT_DATA_DIR!, { recursive: true, force: true });
}

console.log('derivative-queue checks passed (cancelled build stays retryable, completed build cached, real errors surface)');
