// Runnable check: `npx tsx src/persist/version-store.check.ts`（挂 verify:persist，随 pretest 执行）。
// Round-trip versionStore named project snapshots.
// through a minimal in-memory IndexedDB shim; asserts save→list (newest-first),
// restore-shape (migrateProjectDoc-clean doc), delete, and corrupt-entry drop.
import assert from 'node:assert';

// ── tiny in-memory IndexedDB shim (enough for the kv store's get/put/delete) ──
const mem = new Map<string, unknown>();
const puts: string[] = [];
const fire = (req: { onsuccess?: () => void; onerror?: () => void }) => setTimeout(() => req.onsuccess?.(), 0);
function makeStore() {
  return {
    get: (k: string) => { const r: any = {}; r.result = mem.get(k); fire(r); return r; },
    put: (v: unknown, k: string) => { puts.push(k); mem.set(k, v); const r: any = {}; fire(r); return r; },
    getAllKeys: () => { const r: any = { result: [...mem.keys()] }; fire(r); return r; },
    delete: (k: string) => { mem.delete(k); const r: any = {}; fire(r); return r; },
  };
}
(globalThis as any).indexedDB = {
  open: () => {
    const req: any = { result: { transaction: () => { const tx: any = { objectStore: makeStore }; setTimeout(() => tx.oncomplete?.(), 0); return tx; } } };
    setTimeout(() => req.onsuccess?.(), 0);
    return req;
  },
};

const { listVersions, saveVersion, saveAutomaticVersion, deleteVersion, loadRawVersions,
  getVersion, listVersionSummaries, summarizeVersion } = await import('./versionStore');
const { docFromTimeline } = await import('./projectStore');
const { CURRENT_PROJECT_VERSION } = await import('../../shared/project-version');

const doc = docFromTimeline({ fps: 30, width: 1920, height: 1080, selectedId: null, items: [] } as any);

// empty before any save
assert.deepStrictEqual(await listVersions('p1'), []);

// save → list (newest-first)
const v1 = await saveVersion('p1', '第一版', doc);
await new Promise((r) => setTimeout(r, 2)); // ensure createdAt strictly increases
const v2 = await saveVersion('p1', '第二版', doc);
const listed = await listVersions('p1');
assert.strictEqual(listed.length, 2);
assert.strictEqual(listed[0].id, v2.id, 'newest first');
assert.strictEqual(listed[1].id, v1.id);

// restore-shape: doc round-trips through migrateProjectDoc cleanly
assert.strictEqual(listed[0].doc.version, CURRENT_PROJECT_VERSION);
assert.strictEqual(listed[0].doc.activeTimelineId, doc.activeTimelineId);
assert.strictEqual(listed[0].doc.timelines.length, doc.timelines.length);

// per-project isolation
assert.deepStrictEqual(await listVersions('p2'), []);

// delete
await deleteVersion('p1', v2.id);
const afterDelete = await listVersions('p1');
assert.strictEqual(afterDelete.length, 1);
assert.strictEqual(afterDelete[0].id, v1.id);

// Read-time migration is in-memory only; listing cannot rewrite legacy snapshot bytes.
const legacyVersions = [{
  id: 'legacy',
  name: '旧版本',
  createdAt: 1,
  doc: { ...doc, version: 2 },
}];
mem.set('versions:legacy', legacyVersions);
const legacyBytes = JSON.stringify(legacyVersions);
const migratedLegacy = await listVersions('legacy');
assert.strictEqual(migratedLegacy[0].doc.version, CURRENT_PROJECT_VERSION);
assert.strictEqual(JSON.stringify(mem.get('versions:legacy')), legacyBytes);

// corrupt entry dropped on load (missing name, and a doc that fails migration)
mem.set('versions:p3', [
  { id: 'ok', name: '正常', createdAt: 1, doc },
  { id: 'bad1', createdAt: 2, doc }, // missing name
  { id: 'bad2', name: '坏文档', createdAt: 3, doc: { nope: true } }, // fails migrateProjectDoc
  'not-even-an-object',
]);
const p3 = await listVersions('p3');
assert.strictEqual(p3.length, 1);
assert.strictEqual(p3[0].id, 'ok');

const rowsOf = (projectId: string) => [...mem.keys()].filter((key) => key.startsWith(`version:${projectId}:`));
const versionPuts = () => puts.filter((key) => /^versions?:/.test(key));
const edited = (width: number) => ({ ...doc, timelines: [{ ...doc.timelines[0]!, width }] });

// Incremental: a save writes exactly one new row and leaves every earlier row's object alone.
for (let i = 0; i < 5; i += 1) await saveAutomaticVersion('inc', 'Autosave', edited(100 + i));
const before = new Map(rowsOf('inc').map((key) => [key, mem.get(key)]));
assert.strictEqual(before.size, 5);
puts.length = 0;
await saveAutomaticVersion('inc', 'Autosave', edited(200));
assert.strictEqual(versionPuts().length, 1, 'one autosave writes one snapshot row');
assert.ok(!before.has(versionPuts()[0]!), 'the written row is new');
for (const [key, value] of before) assert.strictEqual(mem.get(key), value, 'prior snapshots are not rewritten');
puts.length = 0;
assert.strictEqual(await saveAutomaticVersion('inc', 'Autosave', edited(200)), null);
assert.deepStrictEqual(versionPuts(), [], 'an unchanged document writes nothing');
assert.strictEqual(await saveAutomaticVersion('inc', 'Autosave', structuredClone(edited(200))), null, 'an equal copy is unchanged too');
const withField = { ...edited(200), extra: { list: [1, 2] } } as typeof doc;
assert.ok(await saveAutomaticVersion('inc', 'Autosave', withField), 'an added field is a change');
assert.ok(await saveAutomaticVersion('inc', 'Autosave', { ...withField, extra: { list: [1] } } as typeof doc), 'so is a shorter list');
assert.ok(await saveAutomaticVersion('inc', 'Autosave', edited(200)), 'so is a removed field');

// Legacy array: the first save splits it losslessly, later saves are incremental.
const legacyArray = [
  { id: 'l3', name: 'Autosave', createdAt: 3, automatic: true, doc: edited(3), extra: 'kept' },
  { id: 'l2', name: 'Manual', createdAt: 2, doc: edited(2) },
  { id: 'l1', name: 'Autosave', createdAt: 1, automatic: true, doc: edited(1) },
];
mem.set('versions:mig', legacyArray);
assert.deepStrictEqual((await listVersions('mig')).map((v) => v.id), ['l3', 'l2', 'l1']);
assert.strictEqual(await saveAutomaticVersion('mig', 'Autosave', edited(3)), null, 'dedup sees legacy snapshots');
assert.ok(!mem.has('versions:mig'));
assert.deepStrictEqual(await loadRawVersions('mig'), legacyArray, 'every legacy field survives the split');
puts.length = 0;
const afterSplit = await saveAutomaticVersion('mig', 'Autosave', edited(4));
assert.strictEqual(versionPuts().length, 1);
assert.deepStrictEqual((await listVersions('mig')).map((v) => v.id), [afterSplit!.id, 'l3', 'l2', 'l1']);

// Interrupted split (row written, array still present): nothing is listed twice, and retry finishes it.
mem.set('versions:mig', legacyArray);
assert.strictEqual((await listVersions('mig')).length, 4);
await deleteVersion('mig', 'l2');
assert.ok(!mem.has('versions:mig'));
assert.deepStrictEqual((await listVersions('mig')).map((v) => v.id), [afterSplit!.id, 'l3', 'l1']);

// Without a server, summaries are the full list minus the documents.
assert.deepStrictEqual(await listVersionSummaries('mig'), (await listVersions('mig')).map(summarizeVersion));
assert.ok(!('doc' in (await listVersionSummaries('mig'))[0]!));

// getVersion: a row, a legacy entry, and null for anything missing or unreadable.
assert.deepStrictEqual((await getVersion('mig', 'l3'))!.doc, (await listVersions('mig')).find((v) => v.id === 'l3')!.doc);
assert.strictEqual((await getVersion('legacy', 'legacy'))!.doc.version, CURRENT_PROJECT_VERSION);
assert.strictEqual(JSON.stringify(mem.get('versions:legacy')), legacyBytes, 'reading one snapshot rewrites nothing');
assert.strictEqual(await getVersion('p3', 'bad2'), null, 'unreadable legacy entry');
mem.set('version:mig:9-m-newer', { id: 'newer', name: 'Newer build', createdAt: 9, doc: { ...doc, version: 99 } });
assert.strictEqual(await getVersion('mig', 'newer'), null, 'unreadable row');
assert.strictEqual(await getVersion('mig', 'missing'), null);

// With a server: summaries need no snapshot read, and a snapshot row is fetched once.
const { kvGet, kvRemoteMode, resetSharedKvMemory } = await import('./sharedKv');
const stored = new Map<string, unknown>();
const reads: string[] = [];
let summariesFail = false;
let writesFail = false;
let mergeFails = false;
const serverSummary = { ...summarizeVersion(v1), name: 'from the server' };
(globalThis as any).window = { openChatCutDesktop: { projectStore: async (request: any) => {
  switch (request.operation) {
    case 'entry': reads.push(request.key); return request.key.startsWith('version:') && stored.has(request.key)
      ? { found: true, valueJson: JSON.stringify(stored.get(request.key)) }
      : { found: stored.has(request.key), value: stored.get(request.key) };
    case 'keys': return { keys: [...stored.keys()] };
    case 'merge': if (mergeFails) throw new Error('busy'); return { version: 1, entries: {} };
    case 'set': if (writesFail) throw new Error('offline'); stored.set(request.key, JSON.parse(request.valueJson)); return { ok: true };
    case 'delete': stored.delete(request.key); return { ok: true };
    case 'version-summaries': if (summariesFail) throw new Error('split failed'); return { versionSummaries: [serverSummary] };
    default: throw new Error(`unexpected ${request.operation}`);
  }
} } };
mem.clear();
resetSharedKvMemory();
const rowKey = `version:srv:${v1.createdAt}-m-${v1.id}`;
stored.set(rowKey, v1);
const versionReads = () => reads.filter((key) => /^versions?:/.test(key));
assert.deepStrictEqual(await listVersionSummaries('srv'), [serverSummary]);
assert.deepStrictEqual(versionReads(), [], 'listing reads no snapshot');
assert.strictEqual((await getVersion('srv', v1.id))!.id, v1.id);
assert.deepStrictEqual(versionReads(), [rowKey], 'restoring reads only its snapshot');

const realNow = Date.now;
Date.now = () => realNow() + 60_000;
try {
  assert.strictEqual(await saveAutomaticVersion('srv', 'Autosave', v1.doc), null);
  assert.deepStrictEqual(versionReads(), [rowKey], 'an immutable row is not fetched again when it is old');
  stored.set('creative-mode:srv', 'a');
  await kvGet('creative-mode:srv');
  Date.now = () => realNow() + 120_000;
  await kvGet('creative-mode:srv');
  assert.strictEqual(reads.filter((key) => key === 'creative-mode:srv').length, 2, 'other rows are still re-verified');
} finally { Date.now = realNow; }
stored.delete(rowKey); // deleted by another window
assert.strictEqual(await getVersion('srv', v1.id), null, 'a deleted snapshot does not survive in the cache');

// A server that cannot answer falls back to the full list.
stored.set(rowKey, v1);
summariesFail = true;
assert.deepStrictEqual(await listVersionSummaries('srv'), [summarizeVersion({ ...v1, automatic: false })]);
summariesFail = false;

// So does a snapshot that has not reached the server yet.
writesFail = true;
const unsynced = await saveVersion('srv', 'offline', edited(5));
writesFail = false;
assert.strictEqual(kvRemoteMode(), 'local');
assert.ok((await listVersionSummaries('srv')).some((v) => v.id === unsynced.id), 'an unsynced snapshot is listed');
mergeFails = true; // reconnected, but the snapshot is still only local
resetSharedKvMemory();
assert.ok((await listVersionSummaries('srv')).some((v) => v.id === unsynced.id), 'the server is not asked while a snapshot is pending');
assert.strictEqual(kvRemoteMode(), 'remote');

console.log('version-store.check: ok');
