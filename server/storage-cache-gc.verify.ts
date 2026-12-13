import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanStorageCache, inspectStorageCache } from './storage-cache-gc.ts';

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
  await writeFile(join(previewDir, 'active-build.tmp.mp4'), Buffer.alloc(77));
  await writeFile(join(previewDir, 'unrelated-note.txt'), Buffer.alloc(50));

  await writeFile(join(tempDir, 'nested', 'old-scratch.wav'), Buffer.alloc(300));
  await writeFile(join(tempDir, 'active-export.mp4'), Buffer.alloc(800));
  await utimes(join(tempDir, 'nested', 'old-scratch.wav'), oldTime, oldTime);

  // Without SQLite refs (null), normalized-* files are never marked for deletion.
  const withoutRefs = await inspectStorageCache({ mediaDirs: [mediaDir], tempDir, referencedUploads: null, nowMs: now });
  assert.deepEqual(withoutRefs.normalizedUnused, { files: 0, bytes: 0 });
  assert.deepEqual(withoutRefs.preview, { files: 1, bytes: 500 });
  assert.deepEqual(withoutRefs.temp, { files: 1, bytes: 300 });

  const refs = new Set([keptNormalized]);
  const summary = await inspectStorageCache({ mediaDirs: [mediaDir], tempDir, referencedUploads: refs, nowMs: now });
  assert.deepEqual(summary.normalizedUnused, { files: 2, bytes: 650 });
  assert.deepEqual(summary.preview, { files: 1, bytes: 500 });
  assert.deepEqual(summary.temp, { files: 1, bytes: 300 });
  assert.equal(summary.totalReclaimableFiles, 4);
  assert.equal(summary.totalReclaimableBytes, 1450);

  const cleaned = await cleanStorageCache({ mediaDirs: [mediaDir], tempDir, referencedUploads: refs, nowMs: now });
  assert.equal(cleaned.removedFiles, 4);
  assert.equal(cleaned.freedBytes, 1450);
  assert.deepEqual(cleaned.normalizedRemoved, { files: 2, bytes: 650 });
  assert.deepEqual(cleaned.previewRemoved, { files: 1, bytes: 500 });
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
  console.log('storage-cache-gc.verify: inspect, age-guards, containment, clean, sidecar & rmdir pruning ok');
} finally {
  await rm(root, { recursive: true, force: true });
}
