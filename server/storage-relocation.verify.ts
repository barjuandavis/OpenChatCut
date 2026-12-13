import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { getLoadablePath } from 'sqlite-vec';
import { readDataDirPointer, writeDataDirPointer } from './data-dir.ts';
import { cancelStorageRelocation, previewStorageRelocation, queueStorageRelocation, readPendingRelocation, runPendingStorageRelocation, type StorageRelocation } from './storage-relocation.ts';

const fixture = await mkdtemp(join(fileURLToPath(new URL('../../', import.meta.url)), 'occ-relocation-'));
let sourceDb: DatabaseSync | undefined;
let destinationDb: DatabaseSync | undefined;
try {
  const home = join(fixture, 'home'), source = join(fixture, 'old'), media = join(fixture, 'media');
  const destination = join(fixture, 'new'), destinationMedia = join(destination, 'media', 'uploads');
  const config = join(fixture, '.env.local');
  await mkdir(source, { recursive: true }); await mkdir(join(media, '.references'), { recursive: true });
  await writeDataDirPointer(source, home);
  const db = new DatabaseSync(join(source, 'project-store-v1.sqlite3'), { allowExtension: true });
  sourceDb = db;
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); CREATE VIRTUAL TABLE search_fts USING fts5(content)');
  db.loadExtension(getLoadablePath());
  db.exec('CREATE VIRTUAL TABLE vectors USING\n  vec0(embedding float[2])');
  db.prepare('INSERT INTO kv VALUES (?, ?)').run('project:one', '{"name":"旅行"}');
  db.exec("INSERT INTO search_fts(content) VALUES ('travel')");
  db.prepare('INSERT INTO vectors(rowid, embedding) VALUES (?, ?)').run(1n, JSON.stringify([0.1, 0.2]));
  await writeFile(join(media, '.references', 'video.mov.json'), JSON.stringify({ sourcePath: join(fixture, 'original.mov') }));
  await writeFile(join(media, 'video.normalized.mp4'), 'fixture-video');
  await writeFile(config, 'UNRELATED_SETTING=preserved\n');
  const plan: StorageRelocation = { version: 1, id: randomUUID(), source, destination, sourceMedia: media,
    destinationMedia, dataDir: destination, previousDataDir: source, state: 'queued', mediaSetting: destinationMedia };
  assert.equal((await previewStorageRelocation(plan)).files, 3);
  await assert.rejects(previewStorageRelocation(plan, async () => 1), /Insufficient disk space/);
  await assert.rejects(previewStorageRelocation({ ...plan, destination: join(source, 'child') }), /cannot contain each other/);
  await queueStorageRelocation(plan, home);
  // WAL-only committed rows must survive the backup; fixtures intentionally hold a read/write connection.
  assert.equal(await runPendingStorageRelocation(config, home), true);
  db.close();
  sourceDb = undefined;
  assert.equal(readDataDirPointer(home), destination);
  assert.equal(await readPendingRelocation(home), null);
  assert.ok(existsSync(join(source, 'project-store-v1.sqlite3')), 'original database retained');
  assert.equal(await readFile(join(destinationMedia, '.references', 'video.mov.json'), 'utf8'), await readFile(join(media, '.references', 'video.mov.json'), 'utf8'));
  const copied = new DatabaseSync(join(destination, 'project-store-v1.sqlite3'), { allowExtension: true });
  destinationDb = copied;
  copied.loadExtension(getLoadablePath());
  assert.equal(copied.prepare('SELECT v FROM kv').get()?.v, '{"name":"旅行"}');
  assert.equal(copied.prepare("SELECT count(*) AS n FROM search_fts WHERE search_fts MATCH 'travel'").get()?.n, 1);
  assert.equal(copied.prepare('SELECT count(*) AS n FROM vectors').get()?.n, 1);
  copied.close();
  destinationDb = undefined;
  assert.match(await readFile(config, 'utf8'), /UNRELATED_SETTING=preserved/);
  assert.match(await readFile(config, 'utf8'), /MEDIA_DIR=/);

  // A collision appearing after scheduling must fail without changing the pointer or original.
  const conflict = { ...plan, removeSource: true, id: randomUUID(), destination: join(fixture, 'conflict'), destinationMedia: media,
    dataDir: join(fixture, 'conflict'), previousDataDir: destination };
  await queueStorageRelocation(conflict, home);
  await mkdir(conflict.destination, { recursive: true });
  await writeFile(join(conflict.destination, 'project-store-v1.sqlite3'), 'another project');
  await assert.rejects(runPendingStorageRelocation(config, home), /A different file exists at the destination/);
  assert.equal(readDataDirPointer(home), destination);
  assert.equal((await readPendingRelocation(home))?.state, 'failed');
  assert.equal(await runPendingStorageRelocation(config, home), false, 'failed jobs never retry silently');
  assert.ok(existsSync(join(source, 'project-store-v1.sqlite3')));
  await cancelStorageRelocation(home);
  assert.equal(await readPendingRelocation(home), null);

  // Custom MEDIA_DIR staying in place copies only the project database.
  const keepMedia = { ...plan, destination: join(fixture, 'keep'), dataDir: join(fixture, 'keep'), destinationMedia: media };
  assert.equal((await previewStorageRelocation(keepMedia)).files, 1);
  const model = join('asr-models', 'model.bin');
  const scoped = join('electron-user-data', '.env.local');
  for (const dir of ['asr-models', 'electron-user-data', 'temp']) await mkdir(join(destination, dir));
  await writeFile(join(destination, model), 'weights');
  await writeFile(join(destination, scoped), 'OTHER=value');
  await writeFile(join(destination, 'unrelated'), 'keep');
  const moved = join(fixture, 'moved');
  const move = { ...plan, id: randomUUID(), source: destination, previousDataDir: destination,
    sourceMedia: destinationMedia, destination: moved, dataDir: moved, removeSource: true,
    destinationMedia: join(moved, 'media', 'uploads'), mediaSetting: '' };
  await queueStorageRelocation(move, home);
  assert.equal(await runPendingStorageRelocation(join(destination, scoped), home), true);
  assert.equal(readDataDirPointer(home), moved);
  assert.equal(await readFile(join(moved, model), 'utf8'), 'weights');
  assert.match(await readFile(join(moved, scoped), 'utf8'), /OTHER=value/);
  for (const name of ['project-store-v1.sqlite3', 'asr-models', 'electron-user-data', 'media']) {
    assert.equal(existsSync(join(destination, name)), false, name);
  }
  assert.ok(existsSync(join(destination, 'unrelated')));
  assert.ok(existsSync(join(destination, 'temp')));
  console.log('storage-relocation.verify: WAL, FTS/vector, references, collision, cancellation, space and original retention passed');
} finally {
  sourceDb?.close(); destinationDb?.close();
  await rm(fixture, { recursive: true, force: true });
}
