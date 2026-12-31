// Bulk project-store requests touch only the rows they need and keep yielding, while
// the stored result stays what the whole-library merge used to produce.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_PROJECT_VERSION } from '../shared/project-version.ts';
import { isolateVerifyHome } from '../shared/verify-home.ts';

const root = mkdtempSync(join(tmpdir(), 'occ-store-bulk-'));
const restoreHome = isolateVerifyHome(root);
// Runtime profile is cached at module load; import only after HOME isolation.
const { executeProjectStoreIpcRequest, executeProjectStoreRequest } = await import('./project-store-transport.ts');
const { routeProjectStoreRequest } = await import('./project-store-http-routes.ts');
const { COMPACT_WORKER_BYTES, VERSION_SPLIT_WORKER_BYTES } = await import('./project-store-bulk.ts');
const { revisionOf } = await import('../src/agent/external-edit-session.ts');
const { claimBrowserProjectOwnership, renewProjectEditOwnership } = await import('./external-agent/project-edit-ownership.ts');
const { runProjectMigrations } = await import('../src/persist/migrations/index.ts');
const { getStoredEntry, listStoredKeys, mergeStoredEntries } = await import('./plugins/project-store.ts');
const { DELETED_PROJECTS_KV_KEY } = await import('./storage/sqlite-migration.ts');
const { searchContent, unindexedStoreKeys } = await import('./storage/fulltext-search.ts');
const {
  closeSqliteProjectStore, initializeSqliteProjectStore, sqliteArrayElements, sqliteWriteEntry, storePath,
} = await import('./storage/sqlite-store.ts');

const ticksDuring = async (work: Promise<unknown>): Promise<number> => {
  let ticks = 0;
  let timer = setImmediate(function tick() { ticks += 1; timer = setImmediate(tick); });
  try { await work; } finally { clearImmediate(timer); }
  return ticks;
};
/** A GET through the HTTP routes; neither read operation touches the injected ones. */
const httpGet = async (url: string): Promise<unknown> => {
  let body = '';
  const res = { setHeader() {}, getHeader: () => body.length, end: (text: string) => { body = text; } };
  await routeProjectStoreRequest({ method: 'GET', url, headers: {} } as never, res as never, {} as never);
  return JSON.parse(body);
};
const chat = (text: string) => ({ messages: [{ role: 'user', text }], llm: [] });
const doc = (width: number) => ({
  version: CURRENT_PROJECT_VERSION, assets: [], mediaFolders: [], activeTimelineId: 't',
  timelines: [{ id: 't', name: 'S', order: 0, fps: 30, width, height: 1080, selectedId: null, items: [], tracks: [] }],
});

await initializeSqliteProjectStore();
const raw = new DatabaseSync(storePath());
raw.exec('PRAGMA busy_timeout = 5000; CREATE TABLE writes (k TEXT)');
raw.exec('CREATE TRIGGER log_insert AFTER INSERT ON kv BEGIN INSERT INTO writes VALUES (new.k); END');
raw.exec('CREATE TRIGGER log_update AFTER UPDATE ON kv BEGIN INSERT INTO writes VALUES (new.k); END');
const writtenKeys = () => (raw.prepare('SELECT DISTINCT k FROM writes ORDER BY k').all() as Array<{ k: string }>).map((row) => row.k);
const rows = () => Object.fromEntries((raw.prepare('SELECT k, v FROM kv ORDER BY k').all() as Array<{ k: string; v: string }>)
  .map(({ k, v }) => [k, v]));
const setRaw = (entries: Record<string, string>) => {
  raw.exec('DELETE FROM kv');
  for (const [k, v] of Object.entries(entries)) raw.prepare('INSERT INTO kv VALUES (?, ?)').run(k, v);
  raw.exec('DELETE FROM writes');
};

try {
  const stored: Record<string, unknown> = {
    [DELETED_PROJECTS_KV_KEY]: { gone: 1 },
    projects: [{ id: 'same', updatedAt: 5 }, { id: 'stale', updatedAt: 1 }, { id: 'owned', updatedAt: 1 }],
    'project:same': doc(1), 'project:stale': doc(2), 'project:owned': doc(3),
    'project-edit-ownership:owned': { projectId: 'owned', epoch: 1 },
    'chat:same': chat('kept'), 'chat:stale': chat('old'),
    'agent-session-generation:same': { version: 1, generation: 'g2', clearedAt: 1 },
    'skills:custom': [{ id: 's1', createdAt: 1 }],
    'versions:stale': [{ id: 'v1', createdAt: 1 }],
    'design-style:global': 'server',
    'creative-mode:stale': 'server',
  };
  const incoming = {
    projects: [{ id: 'same', updatedAt: 5 }, { id: 'stale', updatedAt: 9 }, { id: 'owned', updatedAt: 9 },
      { id: 'new', updatedAt: 7 }, { id: 'gone', updatedAt: 99 }],
    'project:same': doc(10), 'project:stale': doc(20), 'project:owned': doc(30), 'project:new': doc(40), 'project:gone': doc(50),
    'chat:same': chat('ignored'), 'chat:stale': chat('freshwords'),
    'agent-session-generation:same': { version: 1, generation: 'g1', clearedAt: 1 },
    'skills:custom': [{ id: 's2', createdAt: 2 }],
    'versions:stale': [{ id: 'v2', createdAt: 2 }],
    'creative-mode:stale': 'browser',
  };
  const seed = Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, JSON.stringify(v)]));

  // Same stored rows and same reply as the whole-library merge.
  setRaw(seed);
  const oldReply = (await mergeStoredEntries(incoming)).entries.projects;
  const expected = rows();
  setRaw(seed);
  const reply = await executeProjectStoreRequest({ operation: 'merge', entries: incoming });
  assert.deepEqual(reply, { version: 1, entries: { projects: oldReply } });
  assert.deepEqual(rows(), expected);
  assert.deepEqual(writtenKeys(), [
    'agent-session-chat:same:g2', 'chat:stale', 'creative-mode:stale', 'project:new', 'project:stale', 'projects', 'skills:custom', 'versions:stale',
  ], 'only merged rows are written');
  assert.equal(searchContent('freshwords').length, 1, 'merged chats are searchable');

  // The rest of the library is not even parsed: these rows would throw if it were.
  const unreadable = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`thumb:p${i}`, '{not json']));
  setRaw({ ...seed, ...unreadable, 'versions:same': '{not json', 'chat:imported': JSON.stringify(chat('importedwords')) });
  assert.deepEqual(unindexedStoreKeys(), ['chat:imported']);
  await executeProjectStoreRequest({ operation: 'merge', entries: { projects: [{ id: 'same', updatedAt: 6 }], 'thumb:p1': 'x' } });
  assert.deepEqual(writtenKeys(), ['projects']);
  assert.equal(searchContent('importedwords').length, 1, 'never-indexed rows are still backfilled');

  // A legacy version array is split on read; what this build cannot read stays put.
  setRaw({});
  const snapshot = (n: number) => ({ id: `v${n}`, name: `Version ${n}`, createdAt: n, automatic: n % 2 === 0, doc: doc(n), extra: 'kept "\u00e9\ud83d\ude00' });
  const future = { id: 'f', name: 'Future', createdAt: 99, doc: { ...doc(1), version: 999 } };
  const odd = [future, 'text "quoted"', 1.5, true, null, [1]];
  const readable = Array.from({ length: 20 }, (_, i) => snapshot(i + 1));
  await sqliteWriteEntry('versions:p', [...readable, ...odd]);
  // An interrupted split already wrote this row; the row wins.
  await sqliteWriteEntry('version:p:1-m-v1', { ...snapshot(1), name: 'Row wins' });
  const split = executeProjectStoreRequest({ operation: 'entry', key: 'versions:p' });
  assert.ok(await ticksDuring(split) >= readable.length, 'the loop runs between snapshots');
  assert.deepEqual(await split, { found: true, value: odd });
  assert.equal((await listStoredKeys()).length, readable.length + 1);
  assert.deepEqual((await getStoredEntry('version:p:2-a-v2')).value, snapshot(2));
  assert.equal(((await getStoredEntry('version:p:1-m-v1')).value as { name: string }).name, 'Row wins');
  raw.exec('DELETE FROM writes');
  assert.deepEqual(await executeProjectStoreRequest({ operation: 'entry', key: 'versions:p' }), { found: true, value: odd });
  assert.deepEqual(writtenKeys(), [], 'a finished split writes nothing');

  await sqliteWriteEntry('versions:q', [snapshot(1)]);
  assert.deepEqual(await executeProjectStoreRequest({ operation: 'entry', key: 'versions:q' }), { found: false });
  assert.deepEqual((await getStoredEntry('version:q:1-m-v1')).value, snapshot(1));

  // A large array is split by the worker, with the same result; none of its writes run here.
  const large = Array.from({ length: 4 }, (_, i) => ({ ...snapshot(i + 1), extra: `${i}`.repeat(VERSION_SPLIT_WORKER_BYTES / 2) }));
  await sqliteWriteEntry('versions:w', [...large, future]);
  const splitByWorker = executeProjectStoreRequest({ operation: 'entry', key: 'versions:w' });
  assert.ok(await ticksDuring(splitByWorker) > 0);
  assert.deepEqual(await splitByWorker, { found: true, value: [future] });
  for (const entry of large) {
    const key = `version:w:${entry.createdAt}-${entry.automatic ? 'a' : 'm'}-${entry.id}`;
    assert.deepEqual((await getStoredEntry(key)).value, entry);
  }

  // Saving a project whose clips repeat a long transcript hashes tens of megabytes: the loop
  // keeps running meanwhile, and the revision is the one the editor computes for itself.
  const words = Array.from({ length: 20_000 }, (_, i) => ({ id: `w${i}`, text: `word${i}`, start: i, end: i + 1 }));
  const talk = (width: number) => ({
    ...doc(width),
    assets: [{ id: 'a', name: 'a', kind: 'video', src: '/a.mp4', durationInFrames: 300, transcript: words }],
    timelines: [{
      ...doc(width).timelines[0]!,
      tracks: [{ id: 'V1', kind: 'video' }],
      items: Array.from({ length: 40 }, (_, i) => ({
        id: `c${i}`, name: 'c', kind: 'video', track: 'V1', src: '/a.mp4', sourceAssetId: 'a',
        startFrame: i * 10, durationInFrames: 10, transcript: words,
      })),
    }],
  });
  const save = (width: number) => executeProjectStoreRequest({
    operation: 'project-document-write', key: 'project:talk', expectedRevision: null, value: talk(width),
  });
  const saving = save(1);
  assert.ok(await ticksDuring(saving) >= 5, 'the loop runs while a large project is hashed');
  const saved = await saving as { accepted: boolean; currentRevision: string };
  assert.equal(saved.accepted, true);
  const normalized = runProjectMigrations(talk(1))!.doc;
  assert.equal(saved.currentRevision, revisionOf(normalized));
  // Revisions are persisted, so the value itself is a contract: FNV-1a of key-sorted JSON.
  const canonical = JSON.stringify(normalized, (_key, value: unknown) => (
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value
  ));
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i += 1) hash = Math.imul(hash ^ canonical.charCodeAt(i), 0x01000193);
  assert.equal(saved.currentRevision, `v${normalized.version}-${(hash >>> 0).toString(16).padStart(8, '0')}`);
  assert.equal(revisionOf(runProjectMigrations((await getStoredEntry('project:talk')).value)!.doc), saved.currentRevision);

  // Clips that each hold their own transcript hash to the same revision, still in slices.
  const ownWords = talk(3);
  ownWords.timelines[0]!.items = ownWords.timelines[0]!.items.map((item, i) => (
    { ...item, transcript: words.map((word) => ({ ...word, id: `${word.id}-${i}` })) }));
  const sliced = await executeProjectStoreRequest({
    operation: 'project-document-write', key: 'project:own-words', expectedRevision: null, value: ownWords,
  }) as { currentRevision: string };
  assert.equal(sliced.currentRevision, revisionOf(runProjectMigrations(structuredClone(ownWords))!.doc));

  // An editor over desktop IPC: documents travel as text and an accepted save is not echoed.
  const { currentRevision: openedRevision } = saved;
  const claimed = await claimBrowserProjectOwnership('talk', 'tab', openedRevision);
  assert.ok(claimed.status === 'claimed');
  const ipcSave = (value: unknown) => executeProjectStoreIpcRequest({
    operation: 'project-document-write', key: 'project:talk', expectedRevision: openedRevision,
    ownerId: 'tab', ownershipEpoch: claimed.claim.epoch, valueJson: JSON.stringify(value),
  });
  const acknowledged = await ipcSave(talk(2)) as { accepted: boolean; currentRevision: string };
  assert.equal(acknowledged.accepted, true);
  assert.ok(!('value' in acknowledged));
  assert.equal(acknowledged.currentRevision, revisionOf(runProjectMigrations(talk(2))!.doc));
  assert.deepEqual(await executeProjectStoreIpcRequest({ operation: 'entry', key: 'project:talk' }),
    { found: true, valueJson: rows()['project:talk'] });
  const snapshotJson = JSON.stringify({ id: 'v', name: 'n', createdAt: 1, doc: doc(1) });
  await executeProjectStoreIpcRequest({ operation: 'set', key: 'version:talk:1-m-v', valueJson: snapshotJson });
  assert.equal(rows()['version:talk:1-m-v'], snapshotJson);
  await assert.rejects(executeProjectStoreIpcRequest({ operation: 'set', key: 'version:talk:1-m-v', valueJson: '{torn' }));
  await assert.rejects(executeProjectStoreIpcRequest({ operation: 'set', key: 'project:talk', valueJson: '{}' }), /ownership CAS/);
  assert.equal(rows()['version:talk:1-m-v'], snapshotJson, 'text that is not JSON is never stored');

  // An idle editor renews its lease every few seconds: that must not parse the project again.
  const largeParses = async (work: () => Promise<unknown>): Promise<number> => {
    const { parse } = JSON;
    let count = 0;
    JSON.parse = (text, reviver) => { if (text.length > 50_000) count += 1; return parse(text, reviver) as unknown; };
    try { await work(); } finally { JSON.parse = parse; }
    return count;
  };
  const renew = () => renewProjectEditOwnership(claimed.claim);
  await renew(); // Indexing the new text committed on another connection, so this one may look.
  assert.equal(await largeParses(async () => assert.equal((await renew()).status, 'renewed')), 0);
  assert.equal(await largeParses(() => ipcSave(talk(4))), 1, 'a save parses what it was sent, not what is stored');

  // The document and its ownership commit together or not at all.
  const beforeFailure = rows();
  raw.exec(`CREATE TRIGGER fail_ownership BEFORE UPDATE ON kv WHEN new.k = 'project-edit-ownership:talk'
    BEGIN SELECT RAISE(ABORT, 'simulated'); END`);
  await assert.rejects(ipcSave(talk(5)), /simulated/);
  raw.exec('DROP TRIGGER fail_ownership');
  assert.deepEqual(rows(), beforeFailure);
  assert.equal((await renew()).status, 'renewed', 'a rolled back save leaves the lease on the stored revision');

  // A change from another connection is noticed by the very next renewal and save.
  const replaceTalk = (value: unknown) => raw.prepare('UPDATE kv SET v = ? WHERE k = ?').run(JSON.stringify(value), 'project:talk');
  replaceTalk(talk(6));
  assert.equal((await renew()).status, 'stale');
  replaceTalk({ ...talk(6), version: 99 });
  await assert.rejects(ipcSave(talk(7)), /corrupt or unsupported/);
  assert.equal((JSON.parse(rows()['project:talk']!) as { version: number }).version, 99);

  // Opening a project filters the export-recovery rows of every project. Rows stored before they
  // had a compact form are shrunk by the worker first, so the filter never parses one here.
  const longTalk = Array.from({ length: 4_000 }, (_, i) => ({ id: `w${i}`, text: `word${i}`, start: i, end: i + 1 }));
  const recovery = (projectId: string) => ({
    version: 1, renderId: projectId, projectId, stage: 'polling',
    state: {
      assets: [{ id: 'a', transcript: longTalk }],
      items: Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, sourceAssetId: 'a', transcript: longTalk })),
    },
  });
  const small = { version: 1, renderId: 'tiny', projectId: 'mine', stage: 'retired' };
  setRaw({
    'export-recovery:mine': JSON.stringify(recovery('mine')),
    'export-recovery:other': JSON.stringify(recovery('other')),
    'export-recovery:tiny': JSON.stringify(small),
    'export:unrelated': '{not json',
  });
  assert.ok(rows()['export-recovery:other']!.length > COMPACT_WORKER_BYTES);
  const opening = executeProjectStoreRequest({ operation: 'snapshot', prefix: 'export-recovery:', projectId: 'mine' });
  assert.ok(await ticksDuring(opening) >= 3, 'the loop runs between rows');
  assert.deepEqual(await opening, {
    version: 1, entries: { 'export-recovery:mine': recovery('mine'), 'export-recovery:tiny': small },
  });
  assert.ok(rows()['export-recovery:other']!.length < COMPACT_WORKER_BYTES / 20, 'other projects\' rows are compacted too');
  assert.deepEqual((await getStoredEntry('export-recovery:other')).value, recovery('other'));
  raw.exec('DELETE FROM writes');
  await executeProjectStoreRequest({ operation: 'snapshot', prefix: 'export-recovery:', projectId: 'other' });
  assert.deepEqual(writtenKeys(), [], 'a compacted row is not rewritten');

  // A second request arriving meanwhile waits for the same worker instead of parsing the rows here.
  setRaw({ 'export-recovery:busy': JSON.stringify(recovery('busy')) });
  const first = executeProjectStoreRequest({ operation: 'snapshot', prefix: 'export-recovery:', projectId: 'mine' });
  await executeProjectStoreRequest({ operation: 'snapshot', prefix: 'export-recovery:', projectId: 'mine' });
  assert.ok(rows()['export-recovery:busy']!.length < COMPACT_WORKER_BYTES / 20, 'an overlapping request waits for the compaction');
  await first;

  // One unreadable row does not keep the worker from compacting the rows after it.
  setRaw({
    'export-recovery:a-bad': '{not json'.padEnd(COMPACT_WORKER_BYTES),
    'export-recovery:b-good': JSON.stringify(recovery('good')),
  });
  await assert.rejects(executeProjectStoreRequest({ operation: 'snapshot', prefix: 'export-recovery:', projectId: 'mine' }), /malformed JSON/);
  assert.ok(rows()['export-recovery:b-good']!.length < COMPACT_WORKER_BYTES / 20, 'rows after a bad one are compacted');

  // Anything that is not an array is left exactly as it was.
  await sqliteWriteEntry('versions:r', { not: 'an array' });
  assert.deepEqual([...sqliteArrayElements('versions:r')], []);
  assert.deepEqual(await executeProjectStoreRequest({ operation: 'entry', key: 'versions:r' }), { found: true, value: { not: 'an array' } });

  // Version summaries: what the display list shows, newest first, without reading any document.
  const summaries = async (projectId: string) => (
    await executeProjectStoreRequest({ operation: 'version-summaries', projectId }) as { versionSummaries: unknown[] }
  ).versionSummaries;
  const summary = (n: number) => ({
    id: `v${n}`, name: `Version ${n}`, createdAt: n, automatic: n % 2 === 0, timelines: 1, activeTimelineId: 't',
  });
  const bareTimeline = { id: 'bare', name: 'Old', createdAt: 7, doc: { fps: 30, width: 1, height: 1, items: [] } };
  setRaw({
    'version:s:1-m-v1': JSON.stringify(snapshot(1)),
    'version:s:10-a-v10': JSON.stringify(snapshot(10)),
    'version:s:99-m-f': JSON.stringify(future),
    'version:s:7-m-bare': JSON.stringify(bareTimeline),
    'version:S:5-m-v5': JSON.stringify(snapshot(5)),
    'version:s:x:5-m-v5': JSON.stringify(snapshot(5)),
  });
  const bareSummary = { id: 'bare', name: 'Old', createdAt: 7, automatic: false, timelines: 1, activeTimelineId: 'tl_legacy_1' };
  assert.equal(runProjectMigrations(bareTimeline.doc)!.doc.activeTimelineId, bareSummary.activeTimelineId);
  const listing = summaries('s');
  assert.ok(await ticksDuring(listing) >= 4, 'the loop runs between snapshots');
  assert.deepEqual(await listing, [summary(10), bareSummary, summary(1)], 'future snapshots and other projects are left out');
  assert.deepEqual(await httpGet('/version-summaries?projectId=s'), { versionSummaries: await summaries('s') });
  await assert.rejects(httpGet('/version-summaries?projectId=a%20b'), /invalid version-summaries request/);
  await assert.rejects(httpGet('/version-summaries'), /invalid version-summaries request/);
  assert.deepEqual(await summaries('none'), []);

  // A legacy array is split first. A readable entry whose id cannot be a row key stays in the array and is still listed.
  const unkeyable = { ...snapshot(3), id: 'has space' };
  setRaw({ 'versions:s': JSON.stringify([snapshot(1), unkeyable, ...odd, snapshot(2)]) });
  assert.deepEqual(await summaries('s'), [{ ...summary(3), id: 'has space' }, summary(2), summary(1)]);
  assert.deepEqual((await getStoredEntry('versions:s')).value, [unkeyable, ...odd], 'unreadable entries stay stored');

  // A split that fails is reported, so the client lists the snapshots itself.
  setRaw({ 'versions:s': '[{not json', 'version:s:1-m-v1': JSON.stringify(snapshot(1)) });
  await assert.rejects(summaries('s'), /malformed JSON/);

  // Upload references come from the raw text of every document and snapshot row.
  const using = (src: string, version: number = CURRENT_PROJECT_VERSION) => ({ ...doc(1), version, assets: [{ src }] });
  const upload = (name: string) => `/media/uploads/${name}`;
  setRaw({
    'project:a': JSON.stringify(using(upload('two words.mp4'))),
    'project:b': JSON.stringify(using(upload('say "hi" \\ 李白.mp4'))),
    'project:c': JSON.stringify({ ...doc(1), code: `<Img src="${upload('embedded.png')}?v=2" />` }),
    'version:a:1-m-v1': JSON.stringify({ ...snapshot(1), doc: using(upload('snapshot.mp4')) }),
    'version:a:2-m-f': JSON.stringify({ ...future, doc: using(upload('future row.mp4'), 999) }),
    'versions:b': JSON.stringify([{ ...snapshot(1), doc: using(upload('legacy.mp4')) }, { ...future, doc: using(upload('future.mp4'), 999) }]),
    'project:d': JSON.stringify({ ...doc(1), code: `"${upload('huge-code.png')}"${'\n"x"'.repeat(3_000_000)}` }),
    'chat:a': JSON.stringify(chat(upload('chat-only.mp4'))),
  });
  const before = rows();
  const refsOf = async (request: { excludeProjectId?: string } = {}) => (
    await executeProjectStoreRequest({ operation: 'upload-refs', ...request }) as { uploadRefs: string[] }
  ).uploadRefs;
  const scanning = refsOf();
  assert.ok(await ticksDuring(scanning) >= 6, 'the loop runs between rows');
  const refs = await scanning;
  for (const name of ['two words.mp4', 'say "hi" \\ 李白.mp4', 'embedded.png', 'huge-code.png', 'snapshot.mp4', 'future row.mp4', 'legacy.mp4', 'future.mp4']) {
    assert.ok(refs.includes(upload(name)), `${name} is referenced`);
  }
  assert.ok(!refs.includes(upload('chat-only.mp4')));
  assert.deepEqual(rows(), before, 'the scan rewrites and splits nothing');
  const withoutB = await refsOf({ excludeProjectId: 'b' });
  assert.ok(withoutB.includes(upload('snapshot.mp4')) && withoutB.includes(upload('embedded.png')));
  assert.ok(!withoutB.includes(upload('legacy.mp4')) && !withoutB.includes(upload('future.mp4')));
  assert.deepEqual(await httpGet('/upload-refs'), { uploadRefs: refs });
  assert.deepEqual(await httpGet('/upload-refs?excludeProjectId=b'), { uploadRefs: withoutB });
  await assert.rejects(httpGet('/upload-refs?excludeProjectId='), /invalid upload-refs request/);

  // A legacy array split halfway through the scan is still seen whole.
  setRaw({ 'project:a': JSON.stringify(doc(1)), 'versions:b': before['versions:b']! });
  const overlapping = refsOf();
  await executeProjectStoreRequest({ operation: 'entry', key: 'versions:b' });
  assert.ok((await overlapping).includes(upload('legacy.mp4')));
} finally {
  raw.close();
  closeSqliteProjectStore();
  restoreHome();
  rmSync(root, { recursive: true, force: true });
}
console.log('project-store-bulk.verify: ok');
