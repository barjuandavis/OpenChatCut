// Recognising the words of a recording must not change what the clip plays or how far it
// can be trimmed; only editing the words does. Reducer-level, deterministic.
// npx tsx src/editor/continuousAudio.verify.ts
import assert from 'node:assert/strict';
import { reduce } from './reduce';
import { canRateStretchItem } from './rateStretch';
import { planSlip } from './slip';
import { sourceWindowForTimelineRange } from './sourceLimit';
import { resolveCaptionWords } from '../captions/resolve';
import { transcriptSegments } from '../export/fcpxml';
import { makeWordFrameMapper } from '../agent/tools/transcript-find';
import { wordTimelineFrame } from '../transcript/wordSeek';
import type { CaptionsData } from '../captions/types';
import type { MediaAsset, TimelineItem, TimelineState } from './types';
import type { TranscriptWord } from '../transcript/types';

const fps = 30;
/** A 7 s take: 0.5 s of silence, three words, then speech the recogniser missed. Words span 88 frames. */
const words: TranscriptWord[] = [
  { text: 'one', start: 500, end: 1300 },
  { text: 'two', start: 1500, end: 2300 },
  { text: 'three', start: 2500, end: 3433 },
];
const asset = { id: 'take', kind: 'audio', name: 'Voiceover 3', src: '/vo.wav', durationInFrames: 210 } as MediaAsset;
const clip = (over: Partial<TimelineItem> = {}): TimelineItem => ({
  id: 'vo', track: 'A1', startFrame: 100, durationInFrames: 210, kind: 'audio',
  name: 'Voiceover 3', src: '/vo.wav', sourceAssetId: 'take', ...over,
});
const stateOf = (item: TimelineItem): TimelineState => ({
  fps, width: 1920, height: 1080, selectedId: null, trackOrder: ['V1', 'A1'],
  tracks: { V1: { kind: 'video' }, A1: { kind: 'audio' } }, assets: [asset], items: [item],
});
const vo = (s: TimelineState, id = 'vo'): TimelineItem => s.items.find((it) => it.id === id)!;
const transcribe = (s: TimelineState) => reduce(s, { type: 'setItemTranscript', id: 'vo', words });
/** Media frames the clip plays, whichever way it is addressed. */
const plays = (it: TimelineItem): string => {
  const segments = transcriptSegments(it, fps);
  if (segments) return segments.map((seg) => `${seg.srcStartFrame}-${seg.srcEndFrame}`).join(' ');
  const window = sourceWindowForTimelineRange(it, 0, it.durationInFrames);
  return `${window.startFrame}-${window.endFrame}`;
};

// ── the reported bug: 7 s take, 2.93 s of recognised words ──────────────────
{
  const s = transcribe(stateOf(clip()));
  assert.equal(plays(vo(s)), '0-210', 'transcribing keeps the lead-in and the tail');
  const nudged = reduce(s, { type: 'retime', id: 'vo', durationInFrames: 209 });
  assert.equal(vo(nudged).durationInFrames, 209, 'a one-frame trim takes one frame, not everything after the last word');
  const out = reduce(reduce(s, { type: 'retime', id: 'vo', durationInFrames: 60 }), { type: 'retime', id: 'vo', durationInFrames: 210 });
  assert.equal(vo(out).durationInFrames, 210, 'the right handle reaches the end of the recording again');
  assert.equal(vo(reduce(s, { type: 'retime', id: 'vo', durationInFrames: 999 })).durationInFrames, 210, 'and stops there');
  const slid = planSlip(nudged, 'vo', 5);
  assert.ok(slid.ok && slid.srcInFrame === 1, 'slip has the one spare media frame');
}
{
  // Trimmed before the recogniser finished: srcInFrame must keep meaning the same media frame.
  const s = transcribe(stateOf(clip({ srcInFrame: 40, durationInFrames: 100 })));
  assert.equal(plays(vo(s)), '40-140', 'transcribing a trimmed take does not move its sound');
}

// ── clips saved before this fix (no marker): the next trim frees them ───────
{
  const saved = clip({ transcript: words, deletedWordIdx: [], durationInFrames: 88 });
  assert.equal(plays(saved), '15-103');
  const freed = vo(reduce(stateOf(saved), { type: 'retime', id: 'vo', durationInFrames: 150 }));
  assert.equal(plays(freed), '15-165', 'the handle drags past the last word and the sound stays put');
  const left = vo(reduce(stateOf(saved), { type: 'retime', id: 'vo', startFrame: 110, durationInFrames: 78, srcInFrame: 10 }));
  assert.equal(plays(left), '25-103', 'a left trim given in the old coordinates lands on the same sound');
  const sped = vo(reduce(stateOf({ ...saved, playbackRate: 2 }), { type: 'retime', id: 'vo', durationInFrames: 80 }));
  assert.equal(plays(sped), '15-95', 'the word stream sounded at 1x, so it stays at 1x');
  const half = clip({ transcript: words.slice(1), deletedWordIdx: [], durationInFrames: 58 });
  assert.equal(plays(vo(reduce(stateOf(half), { type: 'retime', id: 'vo', durationInFrames: 57 }))), '45-102',
    'a right half of an old split keeps playing its own words');
}

// ── splitting between, inside and after the words loses nothing ─────────────
for (const cut of [5, 20, 60, 180]) {
  const s = reduce(transcribe(stateOf(clip())), { type: 'split', id: 'vo', atFrame: 100 + cut, newId: 'r' });
  assert.equal(plays(vo(s)), `0-${cut}`, `left half at ${cut}`);
  assert.equal(plays(vo(s, 'r')), `${cut}-210`, `right half at ${cut}`);
}

// ── captions and word seeking follow the sound ──────────────────────────────
{
  const item = vo(transcribe(stateOf(clip())));
  const shown = resolveCaptionWords({ sourceItemId: 'vo' } as CaptionsData, [item], fps);
  assert.deepEqual(shown.map((word) => Math.round((word.start / 1000) * fps)), [115, 145, 175]);
  assert.equal(wordTimelineFrame(item, words[1]!, fps), 145);
  assert.equal(makeWordFrameMapper(item, fps)(1)?.fromFrame, 145);
}

// ── editing the words still cuts the sound ──────────────────────────────────
{
  const s = transcribe(stateOf(clip()));
  const cut = vo(reduce(s, { type: 'toggleWord', id: 'vo', idx: 1 }));
  assert.equal(plays(cut), '15-39 75-103', 'deleting a word removes it');
  assert.equal(cut.continuousAudio, undefined);
  const noop = vo(reduce(s, { type: 'cleanScript', id: 'vo', removeFillers: true }));
  assert.equal(plays(noop), '0-210', 'a clean-up that finds nothing changes nothing');
  const later = transcribe(stateOf(clip({ srcInFrame: 45, durationInFrames: 100 })));
  assert.equal(plays(vo(reduce(later, { type: 'toggleWord', id: 'vo', idx: 2 }))), '45-69',
    'the left trim survives the first word edit');
}

// ── transcribing again after moving blocks: the first block played is the last one recorded ──
{
  const late = words.map((word) => ({ ...word, start: word.start + 3500, end: word.end + 3500 })); // media frames 120-208
  const s = reduce(stateOf(clip()), { type: 'setItemTranscript', id: 'vo', words: late });
  const moved = reduce(s, { type: 'setTranscriptPlayOrder', id: 'vo', playOrder: [2, 0, 1] });
  assert.equal(plays(vo(moved)), '180-208 120-174');
  assert.equal(plays(vo(reduce(moved, { type: 'setItemTranscript', id: 'vo', words: late }))), '120-202',
    'it starts at the earliest block, so it cannot run past the end of the recording');
}

// ── speed: free until the words are edited, which plays them at 1x ──────────
{
  const s = transcribe(stateOf(clip()));
  assert.equal(canRateStretchItem(vo(s)), true);
  const fast = reduce(s, { type: 'setSpeed', id: 'vo', rate: 2 });
  assert.equal(vo(fast).durationInFrames, 105);
  assert.equal(plays(vo(fast)), '0-210', 'the whole recording, twice as fast');
  const cut = vo(reduce(fast, { type: 'toggleWord', id: 'vo', idx: 1 }));
  assert.equal(plays(cut), '15-39 75-103');
  assert.equal(cut.durationInFrames, 52);
  assert.deepEqual([cut.playbackRate, cut.speedSpan], [undefined, undefined], 'no leftover speed on the word stream');
  assert.equal(canRateStretchItem(cut), false);
  const locked = stateOf(cut);
  assert.equal(reduce(locked, { type: 'setSpeed', id: 'vo', rate: 2 }), locked, 'word-edited audio still refuses a speed');
}

console.log('continuousAudio.verify: OK');
