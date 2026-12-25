import assert from 'node:assert/strict';
import { fillerIndices, isFiller } from './edit';
import { refineWordBoundariesWithWaveform } from './boundaryRefine';
import type { TranscriptWord } from './types';

// 1. Multilingual fillers (EN, ID, ZH, DE/FR, JP, KO) + custom extraFillers
assert.equal(isFiller('Um,'), true);
assert.equal(isFiller('Anu...'), true);
assert.equal(isFiller('Emm'), true);
assert.equal(isFiller('ähm'), true);
assert.equal(isFiller('えっと'), true);
assert.equal(isFiller('음'), true);
assert.equal(isFiller('嗯'), true);
assert.equal(isFiller('hello'), false);
assert.equal(isFiller('ya'), false, 'must not strip meaningful Indonesian word "ya"');

const words: TranscriptWord[] = [
  { text: 'Anu', start: 0, end: 300 },
  { text: 'halo', start: 350, end: 700 },
  { text: 'ehh', start: 750, end: 950 },
  { text: 'dunia', start: 1000, end: 1400 },
];
assert.deepEqual(fillerIndices(words), [0, 2]);
assert.deepEqual(fillerIndices(words, ['halo']), [0, 1, 2]);

// 2. Waveform word-boundary refinement snaps late start / early end to speech edges
// 100 peaks/sec = 10ms per bin; speech bursts at 200..600ms and 900..1300ms
const peaks = Array.from({ length: 200 }, (_, bin) => {
  const ms = bin * 10;
  if ((ms >= 200 && ms <= 600) || (ms >= 900 && ms <= 1300)) return 0.7;
  return 0.005;
});

const rough: TranscriptWord[] = [
  { text: 'first', start: 250, end: 560 }, // slightly clipped start & end
  { text: 'second', start: 850, end: 1360 }, // slightly loose start & end
];
const refined = refineWordBoundariesWithWaveform(rough, peaks, 100, { maxShiftMs: 80 });
assert.equal(refined.length, 2);
assert.ok(refined[0]!.start <= 210 && refined[0]!.start >= 190, `expected start near 200ms, got ${refined[0]!.start}`);
assert.ok(refined[0]!.end >= 600 && refined[0]!.end <= 620, `expected end near 610ms, got ${refined[0]!.end}`);
assert.ok(refined[1]!.start >= 880 && refined[1]!.start <= 900, `expected start near 890ms, got ${refined[1]!.start}`);
assert.ok(refined[1]!.end >= 1300 && refined[1]!.end <= 1320, `expected end near 1310ms, got ${refined[1]!.end}`);
assert.ok(refined[0]!.end <= refined[1]!.start, 'must remain monotonic');

// No quiet edge within reach (music bed / continuous speech): ASR times stay put.
const flat = refineWordBoundariesWithWaveform(rough, Array(200).fill(0.7), 100);
assert.deepEqual(flat, rough);

console.log('boundaryRefine verify: all assertions passed');
