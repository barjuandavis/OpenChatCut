// Regression gate for the preview-proxy failure memo.
//
// Once a derivative build failed, `{reason,error}` was persisted and every later
// request returned it — including `?force=1` — so a transient ffmpeg failure
// pinned that clip to the (stuttering, seek-hostile) master for the life of the
// media with no way to retry. `force=1` must discard the memo and rebuild, while
// a plain request must still honour it (otherwise every playback retries ffmpeg).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin, ffprobeBin } from './media-binaries.ts';
import { buildPreviewProxy, handlePreviewProxy, parseLongGop, type PreviewSourceProbe } from './preview-proxy.ts';

const directory = await mkdtemp(join(tmpdir(), 'occ-preview-proxy-'));
const source = join(directory, 'clip.mp4');
const proxyPath = join(directory, 'clip.v2.proxy.mp4');
const statusPath = join(directory, 'clip.v2.proxy-status.json');

try {
  // mpeg4 is not in the direct-play codec set, so a plain request already wants a
  // proxy — that keeps this test independent of resolution/GOP heuristics.
  const generated = spawnSync(ffmpegBin(), [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=2',
    '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', source,
  ], { encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);
  const info = await stat(source);

  let buildAttempts = 0;
  let failBuild = true;
  let payload: PreviewPayload | undefined;
  let servedPath: string | undefined;
  let lanes: Array<string | undefined> = [];
  const deps = {
    resolve: async () => ({ name: 'clip.mp4', file: source, source: { size: info.size, mtimeMs: info.mtimeMs } }),
    cachePath: (_name: string, _source: { size: number; mtimeMs: number }, kind: string, ext: string) => (
      join(directory, `clip.${kind}.${ext}`)
    ),
    atomicBuild: async (path: string, build: (tmp: string) => Promise<void>) => {
      if (path !== statusPath) {
        buildAttempts += 1;
        if (failBuild) throw new Error('ffmpeg encoder failed transiently');
      }
      await build(path);
    },
    runDerivative: async <T>(
      _req: IncomingMessage,
      _res: ServerResponse,
      _key: string,
      work: (signal: AbortSignal) => Promise<T>,
      _protectedPath?: string,
      priority?: string,
    ): Promise<T> => { lanes.push(priority); return work(new AbortController().signal); },
    serveCached: async (_req: IncomingMessage, _res: ServerResponse, path: string) => { servedPath = path; },
    sendJson: (_res: ServerResponse, status: number, body: unknown) => {
      assert.equal(status, 200);
      payload = body as PreviewPayload;
    },
    handleError: (_res: ServerResponse, label: string, error: unknown) => {
      throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    },
    logError: () => undefined,
  };

  // 1. A transient build failure is reported and memoized.
  await run('/api/preview-proxy?src=%2Fmedia%2Fuploads%2Fclip.mp4&force=1', deps);
  assert.equal(buildAttempts, 1);
  assert.equal(payload?.proxy.status, 'failed');
  assert.match(String((payload?.proxy as { error?: string } | undefined)?.error ?? ''), /failed transiently/);
  assert.equal(existsSync(statusPath), true, 'the failure memo is persisted');

  // 2. force=1 must retry: same input, machine now idle → the build runs again.
  failBuild = false;
  await run('/api/preview-proxy?src=%2Fmedia%2Fuploads%2Fclip.mp4&force=1', deps);
  assert.equal(buildAttempts, 2, 'force=1 must bypass the memoized failure and retry the build');
  assert.equal(payload?.proxy.status, 'ready');
  assert.equal(existsSync(proxyPath), true, 'the retried build publishes a proxy');
  assert.equal(existsSync(statusPath), false, 'a successful build clears the memo');
  assert.equal(servedPath, undefined, 'the payload points at the proxy file route, not a served path');

  // 3. A plain (unforced) request must still honour a memo — retrying ffmpeg on
  //    every playback would be worse than the pinned preview.
  await rm(proxyPath, { force: true });
  failBuild = true;
  await run('/api/preview-proxy?src=%2Fmedia%2Fuploads%2Fclip.mp4&force=1', deps);
  assert.equal(buildAttempts, 3);
  assert.equal(payload?.proxy.status, 'failed');
  assert.equal(existsSync(statusPath), true);
  await run('/api/preview-proxy?src=%2Fmedia%2Fuploads%2Fclip.mp4', deps);
  assert.equal(buildAttempts, 3, 'an unforced request must reuse the memo instead of rebuilding');
  assert.equal(payload?.proxy.status, 'failed');
  assert.match(await readFile(statusPath, 'utf8'), /failed transiently/);

  // 4. force=1 after a memoized failure rebuilds even once the memo is stale.
  failBuild = false;
  await run('/api/preview-proxy?src=%2Fmedia%2Fuploads%2Fclip.mp4&force=1', deps);
  assert.equal(buildAttempts, 4);
  assert.equal(payload?.proxy.status, 'ready');
  assert.match(String(payload?.proxy.previewSrc), /&v=v2$/, 'the immutable URL carries the encode version');
  assert.deepEqual(lanes.slice(-2), ['high', 'low'], 'only the encode uses the proxy slot');

  // 5. A ready proxy is answered without queueing for the proxy slot.
  lanes = [];
  await run('/api/preview-proxy?src=%2Fmedia%2Fuploads%2Fclip.mp4', deps);
  assert.equal(payload?.proxy.status, 'ready');
  assert.deepEqual(lanes, ['high']);

  // 6. Proxies are at most 540p30, keep aspect, never upscale, and seek every 0.5 s.
  await Promise.all([
    { size: '1920x1080', rate: '60', expect: '960,540,30/1' },
    { size: '640x360', rate: '24', expect: '640,360,24/1' },
    { size: '1080x1920', rate: '30000/1001', expect: '304,540,30000/1001' },
  ].map(async ({ size, rate, expect }) => {
    const input = join(directory, `${size}.mp4`);
    const output = join(directory, `${size}.out.mp4`);
    const made = spawnSync(ffmpegBin(), [
      '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${rate}:duration=2`,
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', input,
    ], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    await buildPreviewProxy(input, output, new AbortController().signal);
    const probe = (...args: string[]) => spawnSync(ffprobeBin(), ['-v', 'error', '-select_streams', 'v:0', ...args, '-of', 'csv=p=0', output], { encoding: 'utf8' }).stdout.trim();
    assert.equal(probe('-show_entries', 'stream=width,height,r_frame_rate'), expect);
    const keyframes = probe('-skip_frame', 'nokey', '-show_entries', 'frame=pict_type').split(/\r?\n/).length;
    assert.ok(keyframes >= 4, `expected a keyframe every 0.5 s, got ${keyframes} in 2 s`);
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}

// 7. OBS's 4.167 s GOP plays directly; sparser keyframes still want a proxy.
const keyframesEvery = (seconds: number) => Array.from({ length: 10 }, (_, i) => ({ best_effort_timestamp_time: String(i * seconds) }));
assert.equal(parseLongGop(keyframesEvery(4.167), 60_000), false);
assert.equal(parseLongGop(keyframesEvery(8), 60_000), false);
assert.equal(parseLongGop(keyframesEvery(8.5), 60_000), true);
assert.equal(parseLongGop(keyframesEvery(20), 60_000), true);

interface PreviewPayload {
  source: Omit<PreviewSourceProbe, 'unstableCodec'> & { src: string };
  proxy: { status: 'not-needed' | 'ready' | 'failed'; reason: string; error?: string; previewSrc?: string };
}

async function run(url: string, deps: Parameters<typeof handlePreviewProxy>[2]): Promise<void> {
  await handlePreviewProxy(
    { url, headers: {}, method: 'GET' } as unknown as IncomingMessage,
    { destroyed: false } as unknown as ServerResponse,
    deps,
  );
}

console.log('preview proxy failure memo verification passed');
