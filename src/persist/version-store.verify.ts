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

const { listVersions, saveVersion, saveAutomaticVersion, deleteVersion, loadRawVersions } = await import('./versionStore');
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

console.log('version-store.check: ok');
