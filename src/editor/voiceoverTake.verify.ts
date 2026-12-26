// A take lands exactly on its punch-in, in one undo step, without moving other clips.
// Run: npx tsx src/editor/voiceoverTake.verify.ts
import assert from 'node:assert/strict';
import { historyReduce, projectReduce, type History } from './reduce';
import { activeTimeline, type MediaAsset, type ProjectDoc, type TimelineItem } from './types';
import { placeVoiceoverActions } from './voiceoverTake';

const asset = (id: string, durationInFrames: number) => (
  { id, kind: 'audio', name: `${id}.wav`, src: `/media/uploads/${id}.wav`, durationInFrames } as MediaAsset
);
const clip = (id: string, track: string, startFrame: number, durationInFrames: number) => (
  { id, track, startFrame, durationInFrames, kind: 'audio', name: id, src: `/media/uploads/${id}.wav` } as TimelineItem
);
const project = (items: TimelineItem[], trackOrder = ['v', 'a']): ProjectDoc => ({
  assets: [], mediaFolders: [], activeTimelineId: 'tl',
  timelines: [{
    id: 'tl', name: 'Main', order: 0, fps: 30, width: 1920, height: 1080, fit: 'contain', items, selectedId: null,
    trackOrder, tracks: Object.fromEntries(trackOrder.map((id) => [id, { kind: id === 'v' ? 'video' : 'audio' }])),
  }],
} as unknown as ProjectDoc);
const land = (doc: ProjectDoc, take: MediaAsset, startFrame: number) => {
  const withAsset = projectReduce(doc, { type: 'addAsset', asset: take });
  const next = projectReduce(withAsset, { type: 'batch', actions: placeVoiceoverActions(withAsset, take, startFrame), label: 'Add voiceover' });
  return { next, item: activeTimeline(next).items.find((item) => item.sourceAssetId === take.id)! };
};

const first = land(project([]), asset('one', 60), 45);
assert.equal(first.item.startFrame, 45);
assert.equal(first.item.track, 'a');

// The next line starts where the last one ended, on the same track.
const second = land(first.next, asset('two', 30), 105);
assert.equal(second.item.startFrame, 105);
assert.equal(second.item.track, 'a');

// Busy track: the take is not pushed into a gap, it gets its own audio track.
const busy = project([clip('music', 'a', 0, 300)]);
const over = land(busy, asset('three', 60), 100);
assert.equal(over.item.startFrame, 100, 'still on the punch-in');
assert.notEqual(over.item.track, 'a');
assert.equal(activeTimeline(over.next).tracks?.[over.item.track]?.kind, 'audio');
assert.equal(activeTimeline(over.next).items.find((item) => item.id === 'music')!.startFrame, 0);

// One undo removes both the clip and the track made for it.
const history: History = { past: [], present: busy, future: [] } as unknown as History;
const placed = historyReduce(history, { type: 'batch', actions: placeVoiceoverActions(busy, asset('four', 60), 100), label: 'Add voiceover' });
assert.equal(activeTimeline(placed.present).items.length, 2);
const undone = historyReduce(placed, { type: 'undo' });
assert.deepEqual(activeTimeline(undone.present).items.map((item) => item.id), ['music']);
assert.deepEqual(activeTimeline(undone.present).trackOrder, ['v', 'a']);

// Discard & Retake removes the take from the library and the timeline.
const discarded = projectReduce(second.next, { type: 'pool.removeAsset', id: 'two' });
assert.deepEqual(activeTimeline(discarded).items.map((item) => item.sourceAssetId), ['one']);

console.log('voiceoverTake.verify: takes land on the punch-in, in one undo step');
