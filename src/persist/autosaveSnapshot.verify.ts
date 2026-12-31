// Run: npx tsx src/persist/autosaveSnapshot.verify.ts
// An autosave leaves the renderer through contextBridge, which copies an object graph node by node
// (218 clips with their own copy of a transcript cost ~570 ms of blocked UI per save), so the
// snapshot is the document's stored JSON text.
import assert from 'node:assert/strict';
import { decodeStoredKvValue, encodeStoredKvValue } from '../../shared/project-storage-codec';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';
import { revisionOf } from '../agent/external-edit-session';
import { canonicalizeMediaAsset } from '../editor/mediaContentIdentity';
import type { ProjectDoc } from '../editor/types';
import { copyTranscriptIdentity } from '../transcript/identity';
import { SaveCoordinator } from './projectStoreCoordinators';

const words = Array.from({ length: 2_600 }, (_, i) => ({ id: `w${i}`, text: `word${i}`, start: i, end: i + 1 }));
const edited = words.map((word, i) => (i === 3 ? { ...word, text: 'fixed' } : word));
const cloned = (list: typeof words) => list.map((word) => ({ ...word }));
const asset = { id: 'a', name: 'a', kind: 'video', src: '/a.mp4', durationInFrames: 300, transcript: words, transcriptGenerationId: 'g' };
const project = (transcriptOf: (index: number) => typeof words) => ({
  version: CURRENT_PROJECT_VERSION, assets: [asset, { ...asset, id: 'dup', src: '/dup.mp4' }], mediaFolders: [], activeTimelineId: 't',
  timelines: [{
    id: 't', name: 'S', order: 0, fps: 30, width: 1920, height: 1080, selectedId: null, tracks: [],
    items: Array.from({ length: 200 }, (_, i) => ({
      id: `c${i}`, name: 'c', kind: 'video', track: 'V1', src: '/dup.mp4', sourceAssetId: 'dup',
      startFrame: i * 10, durationInFrames: 10, transcript: transcriptOf(i),
    })),
  }],
}) as unknown as ProjectDoc;
const arrays = (doc: ProjectDoc) => new Set(doc.timelines[0]!.items.map((item) => item.transcript)).size;

async function savedSnapshot(doc: ProjectDoc, afterEnqueue?: () => void): Promise<ProjectDoc> {
  let sent: ProjectDoc | undefined;
  const saving = new SaveCoordinator(async (_id, _doc, json) => {
    sent = decodeStoredKvValue('project:p', json) as ProjectDoc;
    return { saved: true, indexUpdated: true };
  }).enqueue('p', doc);
  afterEnqueue?.();
  assert.equal((await saving).status, 'saved');
  return sent!;
}

// Clips holding equal copies are sent as one array; an edited clip keeps its own words.
const unshared = project((i) => cloned(i === 7 ? edited : words));
assert.equal(arrays(unshared), 200);
const sent = await savedSnapshot(unshared);
assert.equal(arrays(sent), 2, 'equal transcripts are sent once');

// Sharing is all that changes: same content, revision and stored bytes.
assert.deepEqual(sent, unshared);
assert.equal(revisionOf(sent), revisionOf(structuredClone(unshared)));
assert.equal(
  encodeStoredKvValue('project:p', sent),
  encodeStoredKvValue('project:p', unshared),
);

// Clips that each have their own mid-transcript edit stay distinct and are sent exactly as edited.
const manyEdits = project((i) => (i < 40 ? words.map((word, n) => (n === 1_300 ? { ...word, text: `edit${i}` } : word)) : words));
const sentEdits = await savedSnapshot(manyEdits);
assert.equal(arrays(sentEdits), 41);
assert.deepEqual(sentEdits, manyEdits);

// The snapshot is still a copy, so a later mutation cannot reach a queued save.
const mutable = project(() => cloned(words));
const isolated = await savedSnapshot(mutable, () => { mutable.timelines[0]!.items[0]!.transcript![0]!.text = 'late'; });
assert.equal(isolated.timelines[0]!.items[0]!.transcript![0]!.text, 'word0');
assert.equal(words[0]!.text, 'word0');

// Editing no longer creates the copies: retargeting clips to another asset keeps their array.
assert.strictEqual(copyTranscriptIdentity(asset as never).transcript, words);
assert.equal(arrays(canonicalizeMediaAsset(project(() => words), 'dup', 'a')), 1);

console.log('autosaveSnapshot.verify: ok');
