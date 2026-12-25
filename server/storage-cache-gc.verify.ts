import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanStaleTemp, cleanStorageCache, inspectStorageCache } from './storage-cache-gc.ts';

const root = await mkdtemp(join(tmpdir(), 'occ-cache-gc-'));
try {
  const mediaDir = join(root, 'media', 'uploads');
  const previewDir = join(mediaDir, '.preview');
  const tempDir = join(root, 'temp');
  await mkdir(previewDir, { recursive: true });
  await mkdir(join(tempDir, 'nested'), { recursive: true });

  const keptNormalized = 'normalized-11111111-1111-4111-8111-111111111111.m4a';
  const orphanWav = 'normalized-22222222-2222-4222-8222-222222222222.wav';
  const orphanM4a = 'normalized-33333333-3333-4333-8333-333333333333.m4a';
  const recentM4a = 'normalized-44444444-4444-4444-8444-444444444444.m4a';
  const userVideo = 'clip-source.mp4';

  const now = Date.now();
  const oldTime = new Date(now - 2 * 60 * 60 * 1000);

  await writeFile(join(mediaDir, keptNormalized), Buffer.alloc(100));
  await writeFile(join(mediaDir, orphanWav), Buffer.alloc(400));
  await writeFile(join(mediaDir, orphanM4a), Buffer.alloc(250));
  await writeFile(join(mediaDir, recentM4a), Buffer.alloc(150));
  await writeFile(join(mediaDir, `.${orphanWav}.import-owner.json`), '{"token":"t"}');
  await writeFile(join(mediaDir, userVideo), Buffer.alloc(999));

  await utimes(join(mediaDir, orphanWav), oldTime, oldTime);
  await utimes(join(mediaDir, orphanM4a), oldTime, oldTime);

  await writeFile(join(previewDir, 'clip-source.mp4.preview-v3-1-1.proxy.mp4'), Buffer.alloc(500));
  await writeFile(join(previewDir, 'clip-source.mp4.preview-v3-1-1.proxy-status.json'), Buffer.alloc(5));
  await writeFile(join(previewDir, 'clip-source.mp4.preview-v3-1-1.v2.proxy.mp4'), Buffer.alloc(600));
  await writeFile(join(previewDir, 'clip-source.mp4.preview-v3-1-1.v2.proxy-status.json'), Buffer.alloc(7));
  await writeFile(join(previewDir, 'active-build.tmp.mp4'), Buffer.alloc(77));
  await writeFile(join(previewDir, 'unrelated-note.txt'), Buffer.alloc(50));

  await writeFile(join(tempDir, 'nested', 'old-scratch.wav'), Buffer.alloc(300));
  await writeFile(join(tempDir, 'active-export.mp4'), Buffer.alloc(800));
  await utimes(join(tempDir, 'nested', 'old-scratch.wav'), oldTime, oldTime);

  // Without SQLite refs (null), normalized-* files are never marked for deletion.
  const withoutRefs = await inspectStorageCache({ mediaDirs: [mediaDir], tempDir, referencedUploads: null, nowMs: now });
  assert.deepEqual(withoutRefs.normalizedUnused, { files: 0, bytes: 0 });
  assert.deepEqual(withoutRefs.preview, { files: 4, bytes: 1112 });
  assert.deepEqual(withoutRefs.temp, { files: 1, bytes: 300 });

  const refs = new Set([keptNormalized]);
  const summary = await inspectStorageCache({ mediaDirs: [mediaDir], tempDir, referencedUploads: refs, nowMs: now });
  assert.deepEqual(summary.normalizedUnused, { files: 2, bytes: 650 });
  assert.deepEqual(summary.preview, { files: 4, bytes: 1112 });
  assert.deepEqual(summary.temp, { files: 1, bytes: 300 });
  assert.equal(summary.totalReclaimableFiles, 7);
  assert.equal(summary.totalReclaimableBytes, 2062);

  const cleaned = await cleanStorageCache({ mediaDirs: [mediaDir], tempDir, referencedUploads: refs, nowMs: now });
  assert.equal(cleaned.removedFiles, 7);
  assert.equal(cleaned.freedBytes, 2062);
  assert.deepEqual(cleaned.normalizedRemoved, { files: 2, bytes: 650 });
  assert.deepEqual(cleaned.previewRemoved, { files: 4, bytes: 1112 });
  assert.deepEqual(cleaned.tempRemoved, { files: 1, bytes: 300 });

  // Referenced, recent unsaved normalized, user media, unrelated preview files, and recent temp files survive.
  assert.equal((await readFile(join(mediaDir, keptNormalized))).length, 100);
  assert.equal((await readFile(join(mediaDir, recentM4a))).length, 150);
  assert.equal((await readFile(join(mediaDir, userVideo))).length, 999);
  assert.equal((await readFile(join(previewDir, 'active-build.tmp.mp4'))).length, 77);
  assert.equal((await readFile(join(previewDir, 'unrelated-note.txt'))).length, 50);
  assert.equal((await readFile(join(tempDir, 'active-export.mp4'))).length, 800);

  // Orphans, owner sidecar, and emptied nested temp directory were removed.
  await assert.rejects(readFile(join(mediaDir, orphanWav)), { code: 'ENOENT' });
  await assert.rejects(readFile(join(mediaDir, orphanM4a)), { code: 'ENOENT' });
  await assert.rejects(readFile(join(mediaDir, `.${orphanWav}.import-owner.json`)), { code: 'ENOENT' });
  await assert.rejects(stat(join(tempDir, 'nested')), { code: 'ENOENT' });

  const after = await inspectStorageCache({ mediaDirs: [mediaDir], tempDir, referencedUploads: refs, nowMs: now });
  assert.equal(after.totalReclaimableFiles, 0);
  assert.equal(after.totalReclaimableBytes, 0);
  // Unattended temp-only sweep: whole stale entries go, everything in use stays.
  const exists = (path: string) => stat(path).then(() => true, () => false);
  const entry = async (name: string, files: Record<string, Date | null>) => {
    const dir = join(tempDir, name);
    await mkdir(dir);
    for (const [file, mtime] of Object.entries(files)) {
      await writeFile(join(dir, file), Buffer.alloc(10));
      if (mtime) await utimes(join(dir, file), mtime, mtime);
    }
    await utimes(dir, oldTime, oldTime);
    return dir;
  };
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const preview = join(previewDir, 'clip-source.mp4.preview-v3-1-1.proxy.mp4');
  await writeFile(preview, Buffer.alloc(500));
  await writeFile(join(mediaDir, orphanWav), Buffer.alloc(400));
  await utimes(join(mediaDir, orphanWav), oldTime, oldTime);

  const leaked = await entry('remotion-v4.0.542-assetsleaked', { 'a.mp4': oldTime });
  const emptyLeak = await entry('remotion-v4.0.542-assetsempty', {});
  const longJob = await entry('react-motion-render-long', { 'early.png': oldTime, 'late.png': null });
  const ffmpegMirror = await entry('openchatcut-remotion-hw', { 'ffmpeg.exe': oldTime });
  const deadBundle = await entry(`remotion-webpack-bundle-${deadPid}-abc`, { 'index.html': oldTime });
  await symlink(mediaDir, join(deadBundle, 'uploads'), process.platform === 'win32' ? 'junction' : 'dir');
  const previousPidBundle = await entry(`remotion-webpack-bundle-${process.pid}-old`, { 'index.html': oldTime });
  const liveBundle = await entry(`remotion-webpack-bundle-${process.pid}-abc`, { 'index.html': oldTime });
  // Stamped just before startup by a coarse filesystem clock: still ours.
  const startup = new Date(performance.timeOrigin - 1_000);
  await utimes(liveBundle, startup, startup);
  const retained = join(tempDir, 'openchatcut-export-11111111-1111-4111-8111-111111111111.mp4');
  await writeFile(retained, Buffer.alloc(10));
  await utimes(retained, oldTime, oldTime);

  // A render older than the age guard protects scratch written since it began, not older leaks.
  const lease = join(tempDir, `occ-render-${process.ppid}-lease`);
  const leaseStart = new Date(now - 3 * 60 * 60 * 1000);
  await writeFile(lease, '');
  await utimes(lease, leaseStart, leaseStart);
  assert.deepEqual(await cleanStaleTemp({ tempDir, nowMs: now }), { files: 0, bytes: 0 });
  await rm(lease);

  assert.deepEqual(await cleanStaleTemp({ tempDir, nowMs: now }), { files: 3, bytes: 30 });
  for (const gone of [leaked, emptyLeak, deadBundle, previousPidBundle]) assert.equal(await exists(gone), false, gone);
  for (const kept of [liveBundle, ffmpegMirror, retained, preview, join(mediaDir, orphanWav), join(mediaDir, userVideo),
    join(longJob, 'early.png')]) assert.equal(await exists(kept), true, kept);

  // One undeletable entry never stops the rest of the sweep, and goes once released.
  // (A process's cwd cannot be removed on Windows; elsewhere this only checks the sweep.)
  const locked = await entry('remotion-v4.0.542-assetsa-locked', { 'held.mp4': oldTime });
  const after2 = await entry('remotion-v4.0.542-assetsz-after', { 'b.mp4': oldTime });
  const holder = spawn(process.execPath, ['-e', 'process.stdout.write("up"); setInterval(() => {}, 1000)'], { cwd: locked });
  await once(holder.stdout, 'data');
  await cleanStaleTemp({ tempDir, nowMs: now });
  assert.equal(await exists(after2), false, 'the sweep continues past a locked entry');
  if (process.platform === 'win32') assert.equal(await exists(locked), true);
  holder.kill();
  await once(holder, 'exit');
  await cleanStaleTemp({ tempDir, nowMs: Date.now() + 2 * 60 * 60 * 1000 });
  assert.equal(await exists(locked), false, 'a released entry goes in a later sweep');

  console.log('storage-cache-gc.verify: inspect, age-guards, containment, clean, sidecar & rmdir pruning ok; unattended temp sweep ok');
} finally {
  await rm(root, { recursive: true, force: true });
}
