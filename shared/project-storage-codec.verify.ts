import assert from 'node:assert/strict';
import {
  compactProjectDocForStorage,
  compactStoredKvValue,
  hydrateProjectDocFromStorage,
  hydrateStoredKvValue,
} from './project-storage-codec.ts';

const sharedWords = Array.from({ length: 200 }, (_, i) => ({
  id: `tw_${i}`,
  text: `word_${i}`,
  start: i * 100,
  end: i * 100 + 80,
}));

const editedWords = sharedWords.map((w, i) => (i === 5 ? { ...w, text: 'edited' } : { ...w }));

const doc = {
  version: 3,
  assets: [
    { id: 'asset_1', src: '/media/uploads/a.mkv', transcript: sharedWords },
  ],
  timelines: [
    {
      id: 'tl_1',
      name: 'Main',
      items: [
        { id: 'c1', kind: 'video', sourceAssetId: 'asset_1', transcript: sharedWords.map((w) => ({ ...w })) },
        { id: 'c2', kind: 'video', sourceAssetId: 'asset_1', transcript: sharedWords },
        { id: 'c3', kind: 'video', sourceAssetId: 'asset_1', transcript: editedWords },
        { id: 'c4', kind: 'video', sourceAssetId: 'asset_1' }, // deliberately no transcript
      ],
    },
  ],
  activeTimelineId: 'tl_1',
};

// 1. Compaction omits identical clip transcripts and preserves edited / absent ones
const compacted = compactProjectDocForStorage(doc) as {
  timelines: Array<{ items: Array<Record<string, unknown>> }>;
};
assert.equal('transcript' in compacted.timelines[0]!.items[0]!, false);
assert.equal(compacted.timelines[0]!.items[0]!.transcriptRef, 'asset');
assert.equal('transcript' in compacted.timelines[0]!.items[1]!, false);
assert.equal(compacted.timelines[0]!.items[1]!.transcriptRef, 'asset');
assert.deepEqual(compacted.timelines[0]!.items[2]!.transcript, editedWords);
assert.equal('transcriptRef' in compacted.timelines[0]!.items[2]!, false);
assert.equal('transcript' in compacted.timelines[0]!.items[3]!, false);
assert.equal('transcriptRef' in compacted.timelines[0]!.items[3]!, false);

// 2. Hydration restores shared asset.transcript reference and strips transcriptRef
const roundTripped = hydrateProjectDocFromStorage(JSON.parse(JSON.stringify(compacted))) as {
  assets: Array<{ transcript: unknown[] }>;
  timelines: Array<{ items: Array<Record<string, unknown>> }>;
};
const assetTranscript = roundTripped.assets[0]!.transcript;
assert.strictEqual(roundTripped.timelines[0]!.items[0]!.transcript, assetTranscript);
assert.strictEqual(roundTripped.timelines[0]!.items[1]!.transcript, assetTranscript);
assert.equal('transcriptRef' in roundTripped.timelines[0]!.items[0]!, false);
assert.deepEqual(roundTripped.timelines[0]!.items[2]!.transcript, editedWords);
assert.notStrictEqual(roundTripped.timelines[0]!.items[2]!.transcript, assetTranscript);
assert.equal('transcript' in roundTripped.timelines[0]!.items[3]!, false);

// 3. Legacy uncompacted docs re-share asset.transcript reference on hydrate
const legacyHydrated = hydrateProjectDocFromStorage(JSON.parse(JSON.stringify(doc))) as {
  assets: Array<{ transcript: unknown[] }>;
  timelines: Array<{ items: Array<Record<string, unknown>> }>;
};
assert.strictEqual(legacyHydrated.timelines[0]!.items[0]!.transcript, legacyHydrated.assets[0]!.transcript);
assert.strictEqual(legacyHydrated.timelines[0]!.items[1]!.transcript, legacyHydrated.assets[0]!.transcript);

// 4. Terminal external-proposal strips dead proposal payload on both compact and hydrate
const terminalProposal = {
  sessionId: 's1',
  clientName: 'Codex',
  approvalMode: 'auto',
  status: 'applied',
  baseRevision: 'rev1',
  createdAt: 1,
  operationCount: 1,
  proposal: { id: 'p1', baseDoc: doc, resultState: doc },
};
const compactedTerminal = compactStoredKvValue('external-proposal:p1', terminalProposal) as Record<string, unknown>;
assert.equal(compactedTerminal.proposal, null);
const hydratedTerminal = hydrateStoredKvValue('external-proposal:p1', terminalProposal) as Record<string, unknown>;
assert.equal(hydratedTerminal.proposal, null);

// 5. Awaiting-review external-proposal keeps proposal but compacts nested ProjectDocs
const awaitingProposal = {
  ...terminalProposal,
  status: 'awaiting_review',
};
const compactedAwaiting = compactStoredKvValue('external-proposal:p1', awaitingProposal) as {
  proposal: { baseDoc: { timelines: Array<{ items: Array<Record<string, unknown>> }> } };
};
assert.equal(compactedAwaiting.proposal.baseDoc.timelines[0]!.items[0]!.transcriptRef, 'asset');
const hydratedAwaiting = hydrateStoredKvValue(
  'external-proposal:p1',
  JSON.parse(JSON.stringify(compactedAwaiting)),
) as {
  proposal: { baseDoc: { assets: Array<{ transcript: unknown[] }>; timelines: Array<{ items: Array<Record<string, unknown>> }> } };
};
assert.strictEqual(
  hydratedAwaiting.proposal.baseDoc.timelines[0]!.items[0]!.transcript,
  hydratedAwaiting.proposal.baseDoc.assets[0]!.transcript,
);

// 6. Versions list compacts and hydrates every version's doc
const versions = [{ id: 'v1', name: 'Autosave', createdAt: 1, automatic: true, doc }];
const compactedVersions = compactStoredKvValue('versions:p1', versions) as Array<{
  doc: { timelines: Array<{ items: Array<Record<string, unknown>> }> };
}>;
assert.equal(compactedVersions[0]!.doc.timelines[0]!.items[0]!.transcriptRef, 'asset');
const hydratedVersions = hydrateStoredKvValue('versions:p1', JSON.parse(JSON.stringify(compactedVersions))) as Array<{
  doc: { assets: Array<{ transcript: unknown[] }>; timelines: Array<{ items: Array<Record<string, unknown>> }> };
}>;
assert.strictEqual(
  hydratedVersions[0]!.doc.timelines[0]!.items[0]!.transcript,
  hydratedVersions[0]!.doc.assets[0]!.transcript,
);

// 7. Unsupported future-version docs are left completely untouched (opaque preservation)
const futureDoc = { ...doc, version: 99 };
assert.strictEqual(compactProjectDocForStorage(futureDoc), futureDoc);
assert.strictEqual(hydrateProjectDocFromStorage(futureDoc), futureDoc);

// 8. Proposal envelope ({ proposal: ... }) compacts and hydrates nested docs
const wrappedProposal = { sessionGeneration: 'g1', proposal: { id: 'p1', baseDoc: doc } };
const compactedWrapped = compactStoredKvValue('proposal:p1', wrappedProposal) as {
  proposal: { baseDoc: { timelines: Array<{ items: Array<Record<string, unknown>> }> } };
};
assert.equal(compactedWrapped.proposal.baseDoc.timelines[0]!.items[0]!.transcriptRef, 'asset');
const hydratedWrapped = hydrateStoredKvValue(
  'proposal:p1',
  JSON.parse(JSON.stringify(compactedWrapped)),
) as {
  proposal: { baseDoc: { assets: Array<{ transcript: unknown[] }>; timelines: Array<{ items: Array<Record<string, unknown>> }> } };
};
assert.strictEqual(
  hydratedWrapped.proposal.baseDoc.timelines[0]!.items[0]!.transcript,
  hydratedWrapped.proposal.baseDoc.assets[0]!.transcript,
);

// 9. A transcript superseded on the asset is stored once however many clips embed it
const superseded = Array.from({ length: 5_000 }, (_, i) => ({
  id: `old_${i}`, text: `old_${i}`, start: i * 100, end: i * 100 + 80,
}));
const recapDoc = {
  ...doc,
  timelines: [
    ...[0, 1].map((t) => ({
      id: `tl_${t}`,
      items: Array.from({ length: t ? 79 : 80 }, (_, i) => ({
        id: `r${t}_${i}`, kind: 'video', sourceAssetId: 'asset_1', transcript: superseded.map((w) => ({ ...w })),
      })),
    })),
  ],
};
const transcriptBytes = JSON.stringify(superseded).length;
const legacyPayload = JSON.stringify(recapDoc); // what earlier builds persisted for this doc
const pooledPayload = JSON.stringify(compactProjectDocForStorage(recapDoc));
assert.ok(legacyPayload.length > transcriptBytes * 159);
assert.ok(pooledPayload.length < transcriptBytes * 1.2, `159 copies stored once (${pooledPayload.length} bytes)`);
assert.ok(legacyPayload.length / pooledPayload.length > 100, 'dedup ratio');
const recapHydrated = hydrateProjectDocFromStorage(JSON.parse(pooledPayload)) as typeof recapDoc;
assert.deepEqual(recapHydrated, recapDoc, 'pooled payload round-trips exactly, leaving no storage fields');
const clipTranscripts = (value: typeof recapDoc) => value.timelines.flatMap((t) => t.items.map((i) => i.transcript));
assert.equal(new Set(clipTranscripts(recapHydrated)).size, 1, 'clips share one array in memory');

// 10. Payloads from earlier builds still decode: inline copies and 'asset' refs without a pool
const legacyDecoded = hydrateProjectDocFromStorage(JSON.parse(legacyPayload)) as typeof recapDoc;
assert.deepEqual(legacyDecoded, recapDoc);
assert.equal(new Set(clipTranscripts(legacyDecoded)).size, 1);
assert.deepEqual(roundTripped, doc);

// 11. Distinct transcripts never merge, and compacting twice keeps earlier refs valid
const twoPools = { ...doc, timelines: [{ id: 'tl', items: [editedWords, superseded, editedWords, superseded, sharedWords]
  .map((transcript, i) => ({ id: `m${i}`, sourceAssetId: 'asset_1', transcript })) }] };
const twice = compactProjectDocForStorage(compactProjectDocForStorage(twoPools));
assert.deepEqual(hydrateProjectDocFromStorage(JSON.parse(JSON.stringify(twice))), twoPools);

// A corrupt or missing pool entry hydrates to no transcript, never to a non-array
const corruptPool = { ...twoPools, transcriptPool: [{ text: 'bad' }], timelines: [{ id: 'tl', items: [{ id: 'x', transcriptRef: 0 }, { id: 'y', transcriptRef: 9 }] }] };
assert.deepEqual((hydrateProjectDocFromStorage(corruptPool) as unknown as typeof twoPools).timelines[0]!.items, [{ id: 'x' }, { id: 'y' }]);

// 12. Per-version rows use the same codec as the legacy versions array
const versionRow = { id: 'v', name: 'Autosave', createdAt: 1, automatic: true, doc: recapDoc };
const storedRow = JSON.stringify(compactStoredKvValue('version:p1:1-a-v', versionRow));
assert.ok(storedRow.length < transcriptBytes * 1.2);
assert.deepEqual(hydrateStoredKvValue('version:p1:1-a-v', JSON.parse(storedRow)), versionRow);

// 13. Export-recovery records hold one timeline's state: same codec, nothing else changes
const exportRecord = {
  version: 1, renderId: 'r', projectId: 'p1', stage: 'polling',
  state: { fps: 30, assets: recapDoc.assets, items: recapDoc.timelines[0]!.items, tracks: [] },
};
const storedExport = JSON.stringify(compactStoredKvValue('export-recovery:r', exportRecord));
assert.ok(storedExport.length < transcriptBytes * 1.2);
assert.deepEqual(hydrateStoredKvValue('export-recovery:r', JSON.parse(storedExport)), exportRecord);
assert.deepEqual(hydrateStoredKvValue('export-recovery:r', JSON.parse(JSON.stringify(exportRecord))), exportRecord);
const withoutAssets = { ...exportRecord, state: { items: twoPools.timelines[0]!.items } };
assert.deepEqual(hydrateStoredKvValue('export-recovery:r', JSON.parse(JSON.stringify(
  compactStoredKvValue('export-recovery:r', withoutAssets),
))), withoutAssets, 'a state without assets does not gain any');
const retired = { version: 1, renderId: 'r', projectId: 'p1', stage: 'retired', updatedAt: 1 };
assert.strictEqual(compactStoredKvValue('export-recovery:r', retired), retired);

// 14. Each distinct transcript is stringified once per pass, not once per earlier distinct one:
// clips with their own mid-transcript edit agree on length and on the first and last word.
let serialized = 0;
const counted = sharedWords.map((w, i) => (i === 0 ? { ...w, toJSON() { serialized += 1; return w; } } : w));
const edits = Array.from({ length: 60 }, (_, n) => counted.map((w, i) => (i === 100 ? { ...w, text: `edit_${n % 50}` } : w)));
const manyEdits = {
  ...doc,
  assets: [{ ...doc.assets[0]!, transcript: counted }],
  timelines: [{ id: 'tl', items: [...edits, edits[0]!, counted].map((transcript, i) => ({ id: `e${i}`, sourceAssetId: 'asset_1', transcript })) }],
};
const manyCompact = compactProjectDocForStorage(manyEdits) as unknown as {
  transcriptPool: unknown[]; timelines: Array<{ items: Array<{ transcript?: unknown; transcriptRef?: unknown }> }>;
};
assert.equal(serialized, 61, 'one pass over 60 distinct arrays and their asset');
const manyItems = manyCompact.timelines[0]!.items;
assert.equal(manyCompact.transcriptPool.length, 10, 'edits held by two clips are pooled');
assert.deepEqual(manyItems.map((item) => item.transcriptRef), manyItems.map((_, i) => (
  i === 61 ? 'asset' : i === 60 ? 0 : i % 50 < 10 ? i % 50 : undefined
)));
assert.deepEqual(manyItems.slice(10, 50).map((item) => item.transcript), edits.slice(10, 50), 'a unique edit stays inline');
serialized = 0;
hydrateProjectDocFromStorage(manyEdits);
assert.equal(serialized, 61, 'hydration has the same bound');
assert.deepEqual(
  hydrateProjectDocFromStorage(JSON.parse(JSON.stringify(manyCompact))),
  JSON.parse(JSON.stringify(manyEdits)),
);

console.log('project-storage-codec.verify.ts passed');
