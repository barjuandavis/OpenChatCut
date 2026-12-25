// track_subject / auto_reframe end to end in an offline MCP session: real FFmpeg
// frames, no browser. `npx tsx server/external-agent/offline-tracking.verify.ts`
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateVerifyHome } from '../../shared/verify-home.ts';

const root = await mkdtemp(join(tmpdir(), 'occ-offline-tracking-'));
const restoreHome = isolateVerifyHome(root);
try {
  const { seedKeystore } = await import('../keystore.ts');
  seedKeystore({ MEDIA_DIR: root });
  const { ffmpegBin } = await import('../media-binaries.ts');
  const { uploadDir } = await import('../media-dir.ts');
  const { openAnalysisFrames } = await import('../video-analysis-frames.ts');
  const { OfflineExternalEditRuntime } = await import('./offline-runtime.ts');
  const { editorUrl, editSessionId, MemoryPersistence, projectDoc, projectId } = await import('./offline-runtime.verify-fixtures.ts');

  await mkdir(uploadDir(), { recursive: true });
  const ffmpeg = (...args: string[]) => {
    const run = spawnSync(ffmpegBin(), ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  };
  // An 80px patch slides from x=40 to x=475 over 1s on a flat 640x360 background.
  ffmpeg('-f', 'lavfi', '-i', 'color=c=gray:s=640x360:r=30:d=1', '-f', 'lavfi', '-i', 'smptebars=s=80x80:r=30:d=1',
    '-filter_complex', "[0][1]overlay=x='40+450*t':y=60", '-pix_fmt', 'yuv420p', join(uploadDir(), 'slide.mp4'));
  ffmpeg('-display_rotation', '90', '-i', join(uploadDir(), 'slide.mp4'), '-c', 'copy', join(uploadDir(), 'phone.mp4'));

  const rotated = await openAnalysisFrames('/media/uploads/phone.mp4');
  assert.deepEqual([rotated.videoWidth, rotated.videoHeight], [360, 640], 'rotation metadata yields the upright size');
  assert.equal(await rotated.grab(60), null, 'past the end is null, not an error');
  await assert.rejects(openAnalysisFrames('/media/uploads/../secret.mp4'), /src must be/);

  const cancel = new AbortController();
  const cancellable = await openAnalysisFrames('/media/uploads/slide.mp4', cancel.signal);
  const pending = cancellable.grab(0.5);
  cancel.abort();
  await assert.rejects(pending, { name: 'AbortError' }, 'cancelling kills the running FFmpeg');
  await assert.rejects(cancellable.grab(0), { name: 'AbortError' }, 'a cancelled source spawns nothing more');

  const doc = projectDoc(1080, 1920);
  const timeline = doc.timelines[0]!;
  timeline.fit = 'cover';
  timeline.trackOrder = ['track-v2', 'track-v1'];
  timeline.tracks = { 'track-v2': { kind: 'video' }, 'track-v1': { kind: 'video' } };
  timeline.items = [
    { id: 'clip', kind: 'video', name: 'slide', track: 'track-v1', startFrame: 0, durationInFrames: 30, src: '/media/uploads/slide.mp4', width: 640, height: 360 },
    { id: 'label', kind: 'text', name: 'label', track: 'track-v2', startFrame: 0, durationInFrames: 30, props: { text: 'Hi' } },
  ];
  const persistence = new MemoryPersistence(doc);
  const runtime = await OfflineExternalEditRuntime.create(projectId, editorUrl, { persistence, isBrowserConnected: () => false });
  const sessionId = editSessionId(await runtime.execute('begin_edit_session', { approvalMode: 'auto' }));

  const tracked = await runtime.execute('track_subject', {
    editSessionId: sessionId, itemId: 'clip', targetItemId: 'label', region: { x: 40 / 640, y: 60 / 360, width: 80 / 640, height: 80 / 360 },
  });
  assert.match(JSON.stringify(tracked), /"stoppedBecauseLost":false/, JSON.stringify(tracked));
  const reframed = await runtime.execute('auto_reframe', { editSessionId: sessionId, itemId: 'clip', smooth: 0 });
  assert.match(JSON.stringify(reframed), /energy-grid/, JSON.stringify(reframed));
  await runtime.execute('review_edit_session', { editSessionId: sessionId, summary: 'Track and reframe' });

  const items = persistence.current.timelines[0]!.items;
  const label = items.find((item) => item.id === 'label')!;
  const clip = items.find((item) => item.id === 'clip')!;
  // Covered 640x360 on 1080x1920 is scaled 5.333x; the patch travels 450px/s for 29 frames.
  const travelled = label.keyframes!.x!.at(-1)!.value - label.keyframes!.x![0]!.value;
  const expected = (450 * 29 / 30) * (1920 / 360) / 1080 * 100;
  assert.ok(Math.abs(travelled - expected) < 5, `label follows the subject: ${travelled} vs ${expected}`);
  assert.ok(label.keyframes!.y!.every((k) => Math.abs(k.value) < 2), 'no vertical drift');

  const curve = clip.zoom!.reframeCurve!.keyframes;
  assert.equal(clip.transform?.fit, 'contain', 'a covered clip is contained so the reframe zoom does not stack on it');
  assert.ok(Math.abs(curve[0]!.magnification - (640 / 360) / (1080 / 1920)) < 1e-6);
  assert.ok(curve[0]!.focalPointX < 0.2 && curve.at(-1)!.focalPointX > 0.75, `focus follows the subject: ${curve.map((k) => k.focalPointX.toFixed(2))}`);
  const mid = curve.find((k) => k.frame === 15)!;
  const subjectAt = (40 + 450 * 15 / 30 + 40) / 640;
  const onScreen = mid.focalPointX + (subjectAt - mid.focalPointX) * mid.magnification;
  assert.ok(Math.abs(onScreen - 0.5) < 0.15, `the subject is centered in the crop: ${onScreen}`);
  assert.ok(curve.every((k) => k.focalPointY === 0.5), 'the letterboxed axis stays centered');
  console.log('offline-tracking verify: ok');
} finally {
  restoreHome();
  (await import('../storage/sqlite-store.ts')).closeSqliteProjectStore();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
