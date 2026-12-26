import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import {
  computeVideoPosterTimestampSec,
  handleProjectPosterRequest,
  selectPosterTarget,
  uploadNameFromPosterSrc,
  type ProjectPosterDeps,
} from './project-poster.ts';

// 1. Unit checks: timestamp math, src parsing, target selection.
assert.equal(
  computeVideoPosterTimestampSec({ durationInFrames: 90 }, 30),
  1.5,
  'default srcInFrame=0 and playbackRate=1',
);
assert.equal(
  computeVideoPosterTimestampSec({ durationInFrames: 90, srcInFrame: 60, playbackRate: 2 }, 30),
  5,
  'applies srcInFrame and playbackRate to midpoint offset',
);
assert.equal(
  computeVideoPosterTimestampSec({ durationInFrames: 61, srcInFrame: 15, playbackRate: 0.5 }, 25),
  1.2,
  'floors midpoint frame before multiplying playbackRate',
);
assert.equal(uploadNameFromPosterSrc('/media/uploads/clip-1.mp4?v=2'), 'clip-1.mp4');
assert.equal(uploadNameFromPosterSrc('/media/uploads/../secret.mp4'), null);
assert.equal(uploadNameFromPosterSrc('https://example.com/clip.mp4'), null);

const selected = selectPosterTarget({
  activeTimelineId: 'tl_2',
  timelines: [
    { id: 'tl_1', fps: 30, items: [{ kind: 'video', startFrame: 0, durationInFrames: 300 }] },
    {
      id: 'tl_2',
      fps: 30,
      items: [
        { kind: 'audio', startFrame: 0, durationInFrames: 900 },
        { kind: 'text', startFrame: 10, durationInFrames: 30 },
        { kind: 'video', startFrame: 40, durationInFrames: 120, src: '/media/uploads/main.mp4' },
      ],
    },
  ],
});
assert.ok(selected, 'picks active timeline longest non-audio item');
assert.equal(selected.timeline.id, 'tl_2');
assert.equal(selected.posterItem.kind, 'video');
assert.equal(selected.posterFrame, 100);

// 2. End-to-end HTTP + real ffmpeg fast path, fallback path, and loopback auth.
const workDir = await mkdtemp(join(tmpdir(), 'occ-project-poster-'));
const sampleVideo = join(workDir, 'sample.mp4');
const sampleImage = join(workDir, 'sample.png');

try {
  execFileSync(ffmpegBin(), [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
    '-t', '2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    sampleVideo,
  ], { windowsHide: true });

  execFileSync(ffmpegBin(), [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x180',
    '-frames:v', '1',
    sampleImage,
  ], { windowsHide: true });

  const docs: Record<string, unknown> = {
    'project:vid_real': {
      activeTimelineId: 'tl_main',
      timelines: [{
        id: 'tl_main',
        fps: 30,
        items: [{
          kind: 'video',
          src: '/media/uploads/sample.mp4',
          startFrame: 0,
          durationInFrames: 40,
          srcInFrame: 10,
          playbackRate: 1.5,
        }],
      }],
    },
    'project:img_real': {
      activeTimelineId: 'tl_main',
      timelines: [{
        id: 'tl_main',
        fps: 30,
        items: [{
          kind: 'image',
          src: '/media/uploads/sample.png',
          startFrame: 0,
          durationInFrames: 60,
        }],
      }],
    },
    'project:text_only': {
      activeTimelineId: 'tl_main',
      timelines: [{
        id: 'tl_main',
        fps: 30,
        items: [{
          kind: 'text',
          startFrame: 12,
          durationInFrames: 40,
        }],
      }],
    },
    'project:missing_media': {
      activeTimelineId: 'tl_main',
      timelines: [{
        id: 'tl_main',
        fps: 30,
        items: [{
          kind: 'video',
          src: '/media/uploads/does-not-exist.mp4',
          startFrame: 0,
          durationInFrames: 30,
        }],
      }],
    },
    'project:audio_only': {
      activeTimelineId: 'tl_main',
      timelines: [{
        id: 'tl_main',
        fps: 30,
        items: [{
          kind: 'audio',
          startFrame: 0,
          durationInFrames: 90,
        }],
      }],
    },
  };

  let fallbackCalls = 0;
  let lastFallbackFrame = -1;
  let lastSeekSec: number | null | undefined;

  const deps: ProjectPosterDeps = {
    getEntry: async (key) => (key in docs ? { found: true, value: docs[key] } : { found: false }),
    resolveUpload: (name) => join(workDir, name),
    renderRemotionPoster: async (_doc, _timeline, frame) => {
      fallbackCalls += 1;
      lastFallbackFrame = frame;
      return 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    },
  };

  const server = createServer((req, res) => {
    void handleProjectPosterRequest(req, res, deps);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/api/project-poster`;

  try {
    // 2a. Loopback auth rejects missing / cross-site Sec-Fetch-Site.
    const unauth = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'vid_real' }),
    });
    assert.equal(unauth.status, 403, 'missing Sec-Fetch-Site must be rejected');

    const crossSite = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ projectId: 'vid_real' }),
    });
    assert.equal(crossSite.status, 403, 'cross-site Sec-Fetch-Site must be rejected');

    // 2b. Validation checks.
    const badMethod = await fetch(baseUrl, {
      method: 'GET',
      headers: { 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(badMethod.status, 405);

    const badId = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId: '../bad' }),
    });
    assert.equal(badId.status, 400);

    const notFound = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId: 'nope' }),
    });
    assert.equal(notFound.status, 404);

    // 2c. Real ffmpeg fast path for video.
    const vidRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId: 'vid_real' }),
    });
    assert.equal(vidRes.status, 200);
    const vidJson = (await vidRes.json()) as { dataUrl: string; renderedBy: string };
    assert.equal(vidJson.renderedBy, 'ffmpeg');
    assert.ok(vidJson.dataUrl.startsWith('data:image/jpeg;base64,'));
    const vidBytes = Buffer.from(vidJson.dataUrl.slice('data:image/jpeg;base64,'.length), 'base64');
    assert.equal(vidBytes[0], 0xff);
    assert.equal(vidBytes[1], 0xd8);
    assert.equal(fallbackCalls, 0);

    // 2d. Real ffmpeg fast path for image.
    const imgRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId: 'img_real' }),
    });
    assert.equal(imgRes.status, 200);
    const imgJson = (await imgRes.json()) as { dataUrl: string; renderedBy: string };
    assert.equal(imgJson.renderedBy, 'ffmpeg');
    assert.ok(imgJson.dataUrl.startsWith('data:image/jpeg;base64,'));
    assert.equal(fallbackCalls, 0);

    // 2e. Text-only project uses Remotion fallback with midpoint frame (12 + 20 = 32).
    const textRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId: 'text_only' }),
    });
    assert.equal(textRes.status, 200);
    const textJson = (await textRes.json()) as { dataUrl: string; renderedBy: string };
    assert.equal(textJson.renderedBy, 'remotion');
    assert.equal(fallbackCalls, 1);
    assert.equal(lastFallbackFrame, 32);

    // 2f. Missing media file falls back cleanly to Remotion.
    const missingRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId: 'missing_media' }),
    });
    assert.equal(missingRes.status, 200);
    const missingJson = (await missingRes.json()) as { dataUrl: string; renderedBy: string };
    assert.equal(missingJson.renderedBy, 'remotion');
    assert.equal(fallbackCalls, 2);

    // 2g. Audio-only project returns null without invoking Remotion.
    const audioRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId: 'audio_only' }),
    });
    assert.equal(audioRes.status, 200);
    const audioJson = (await audioRes.json()) as { dataUrl: null; renderedBy: string };
    assert.equal(audioJson.dataUrl, null);
    assert.equal(audioJson.renderedBy, 'none');
    assert.equal(fallbackCalls, 2);

    // 2g'. Identical concurrent requests share one render; an edited document does not join it.
    const post = (projectId: string, signal?: AbortSignal) => fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId }),
      signal,
    });
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(done(), 'timed out waiting for the poster queue');
    };
    const quickRender = deps.renderRemotionPoster;
    const readEntry = deps.getEntry!;
    const renders: { finish: () => void; signal?: AbortSignal }[] = [];
    let reads = 0;
    deps.getEntry = async (key) => { reads += 1; return readEntry(key); };
    deps.renderRemotionPoster = (_doc, _timeline, _frame, signal) => new Promise((resolve, reject) => {
      renders.push({ finish: () => resolve('data:image/jpeg;base64,/9j/shared=='), signal });
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const leaving = new AbortController();
    const first = post('text_only', leaving.signal).catch(() => null);
    const second = post('text_only');
    await until(() => reads === 2 && renders.length === 1);
    leaving.abort();
    await first;
    docs['project:text_only'] = structuredClone(docs['project:text_only']);
    (docs['project:text_only'] as { timelines: { fps: number }[] }).timelines[0]!.fps = 25;
    const edited = post('text_only');
    await until(() => renders.length === 2);
    assert.equal(renders[0]!.signal?.aborted, false, 'one requester leaving must not cancel the shared render');
    renders.forEach((render) => render.finish());
    assert.equal(((await (await second).json()) as { dataUrl: string }).dataUrl, 'data:image/jpeg;base64,/9j/shared==');
    assert.equal((await edited).status, 200);

    // The last requester leaving cancels the render.
    const alone = new AbortController();
    const abandoned = post('text_only', alone.signal).catch(() => null);
    await until(() => renders.length === 3);
    alone.abort();
    await abandoned;
    await until(() => renders[2]!.signal?.aborted === true);
    deps.getEntry = readEntry;
    deps.renderRemotionPoster = quickRender;

    // 2h. Verify exact seekSec passed to ffmpeg extractor: (10 + 20 * 1.5) / 30 = 40 / 30.
    deps.extractFfmpegPoster = async (_path, seekSec) => {
      lastSeekSec = seekSec;
      return 'data:image/jpeg;base64,/9j/spy==';
    };
    const spyRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ projectId: 'vid_real' }),
    });
    assert.equal(spyRes.status, 200);
    assert.ok(typeof lastSeekSec === 'number' && Math.abs(lastSeekSec - (40 / 30)) < 1e-6);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
} finally {
  await rm(workDir, { recursive: true, force: true });
}

console.log('project-poster.verify: all assertions passed');
