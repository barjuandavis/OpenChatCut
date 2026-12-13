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

console.log('project-storage-codec.verify.ts passed');
