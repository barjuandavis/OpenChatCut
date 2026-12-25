import assert from 'node:assert/strict';
import { hasTranscribableSignal } from './client-asr-extract';
import { isDegenerateAsrText, stripDegenerateSegments } from './asr-output';

const sampleRate = 16_000;
assert.equal(hasTranscribableSignal(new Float32Array(sampleRate), sampleRate), false);

const nearSilent = new Float32Array(sampleRate * 2);
nearSilent.fill(0.001);
nearSilent[0] = 0.02;
assert.equal(hasTranscribableSignal(nearSilent, sampleRate), false, 'a click over near-silence is not speech evidence');

const voiced = new Float32Array(sampleRate);
for (let index = 0; index < voiced.length; index += 1) {
  voiced[index] = 0.01 * Math.sin((2 * Math.PI * 220 * index) / sampleRate);
}
assert.equal(hasTranscribableSignal(voiced, sampleRate), true, 'sustained quiet speech-like energy remains transcribable');

// A tone is loud enough to pass the energy gate, so only VAD and this filter
// stand between it and a persisted caption. Both fixtures below were measured
// on a 5 s 440 Hz sine, the project's non-speech clip.
assert.equal(
  isDegenerateAsrText('!'.repeat(445)),
  true,
  'the browser engine returned one 445-character "!!!!…" chunk for a sine tone',
);
assert.equal(isDegenerateAsrText('Be'.repeat(887)), true, 'a "Beeeeee…" run is one unit repeated');
assert.equal(isDegenerateAsrText('abc'.repeat(200)), true, 'any short unit repeated to the end is degenerate');
assert.equal(isDegenerateAsrText('!!!'), false, 'a short exclamation is plausible speech');
assert.equal(isDegenerateAsrText('hahahahahaha'), false, 'short laughter stays below the degenerate length');
assert.equal(isDegenerateAsrText(''), false);
// Short fabrications like "(Bell)" are indistinguishable from real captions by
// shape, which is why the VAD gate, not this filter, is what removes them.
assert.equal(isDegenerateAsrText('(Bell)'), false);
assert.equal(isDegenerateAsrText('字幕by索兰娅'), false);

// Real speech must never be touched: this is the measured whisper output for
// the project's speech fixture.
for (const word of ['Aurolog', 'test', 'clip.', 'The', 'quick', 'brown', 'fox', 'jumps', 'over', 'the', 'lazy', 'dog.', 'Local', 'transcription', 'runs', 'offline', 'on', 'this', 'Mac.']) {
  assert.equal(isDegenerateAsrText(word), false, `"${word}" is speech and must survive the filter`);
}

// A degenerate chunk is dropped, and its text leaves the joined transcript too.
const hallucinated = stripDegenerateSegments(
  [
    { text: '!'.repeat(445), start: -20, end: 0 },
  ],
  '!'.repeat(445),
);
assert.deepEqual(hallucinated.segments, [], 'a hallucinated cue is dropped');
assert.equal(hallucinated.text, '', 'and its text does not survive as the transcript body');
assert.equal(hallucinated.dropped, true);

const mixed = stripDegenerateSegments(
  [
    { text: 'Aurolog', start: 0, end: 400 },
    { text: '!'.repeat(445), start: 400, end: 800 },
    { text: 'test', start: 800, end: 1200 },
  ],
  `Aurolog ${'!'.repeat(445)}test`,
);
assert.deepEqual(mixed.segments.map((segment) => segment.text), ['Aurolog', 'test']);
assert.equal(mixed.text, 'Aurolog test', 'the surviving words keep their original spacing');

const clean = stripDegenerateSegments(
  [{ text: 'Aurolog', start: 0, end: 400 }],
  'Aurolog test clip.',
);
assert.equal(clean.dropped, false);
assert.equal(clean.text, 'Aurolog test clip.', 'a clean transcript passes through untouched');
assert.equal(stripDegenerateSegments([], '').dropped, false, 'an empty transcript is not a drop');

// Multi-word Whisper hallucination loop (3x+ consecutive phrase) is dropped while
// surrounding real speech survives.
{
  const loopSegs = [
    { text: 'Mouse', start: 0, end: 200 },
    { text: 'ini', start: 200, end: 400 },
    { text: 'Thank', start: 400, end: 500 },
    { text: 'you', start: 500, end: 600 },
    { text: 'for', start: 600, end: 700 },
    { text: 'watching.', start: 700, end: 900 },
    { text: 'Thank', start: 900, end: 1000 },
    { text: 'you', start: 1000, end: 1100 },
    { text: 'for', start: 1100, end: 1200 },
    { text: 'watching.', start: 1200, end: 1400 },
    { text: 'Thank', start: 1400, end: 1500 },
    { text: 'you', start: 1500, end: 1600 },
    { text: 'for', start: 1600, end: 1700 },
    { text: 'watching.', start: 1700, end: 1900 },
    { text: 'cepat.', start: 1900, end: 2200 },
  ];
  const res = stripDegenerateSegments(loopSegs, loopSegs.map((s) => s.text).join(' '));
  assert.equal(res.dropped, true);
  assert.deepEqual(res.segments.map((s) => s.text), ['Mouse', 'ini', 'cepat.']);
  assert.equal(res.text, 'Mouse ini cepat.');
}

// Single-word hallucination loop (5x+) is dropped.
{
  const singleLoop = ['you', 'you', 'you', 'you', 'you'].map((text, i) => ({ text, start: i * 100, end: (i + 1) * 100 }));
  const res = stripDegenerateSegments(singleLoop, 'you you you you you');
  assert.equal(res.dropped, true);
  assert.deepEqual(res.segments, []);
}

// Intentional short emphatic repeats (2-4x single word, 2x phrase) are preserved.
{
  const emphatic = [
    { text: 'cepat,', start: 0, end: 200 },
    { text: 'cepat!', start: 200, end: 400 },
    { text: 'no,', start: 400, end: 600 },
    { text: 'no,', start: 600, end: 800 },
    { text: 'no!', start: 800, end: 1000 },
  ];
  const res = stripDegenerateSegments(emphatic, 'cepat, cepat! no, no, no!');
  assert.equal(res.dropped, false, 'short emphatic repeats must be preserved');
  assert.equal(res.segments.length, 5);
}

{
  const twoPhrase = [
    { text: 'sangat', start: 0, end: 200 },
    { text: 'cepat,', start: 200, end: 400 },
    { text: 'sangat', start: 400, end: 600 },
    { text: 'cepat.', start: 600, end: 800 },
  ];
  const res = stripDegenerateSegments(twoPhrase, 'sangat cepat, sangat cepat.');
  assert.equal(res.dropped, false, '2x emphatic phrase repeat must be preserved');
  assert.equal(res.segments.length, 4);
}

// Short phrases need 8+ words of repetition: a 3x "come on" is emphasis, a 4x one is a loop.
for (const [phrase, repeats, dropped] of [
  ['come on', 3, false], ['come on', 4, true], ['wait', 2, false], ['very', 4, false],
  ['see you next', 2, false], ['see you next', 3, true],
] as const) {
  const segments = Array(repeats).fill(phrase).join(' ').split(' ').map((text) => ({ text }));
  assert.equal(stripDegenerateSegments(segments, '').dropped, dropped, `${repeats}x "${phrase}"`);
}

// Standalone punctuation tokens around a 3x single-word repeat must not masquerade as a 2-word loop.
{
  const punctuated = ['no', ',', 'no', ',', 'no', '!'].map((text, i) => ({ text, start: i * 100, end: (i + 1) * 100 }));
  const res = stripDegenerateSegments(punctuated, 'no, no, no!');
  assert.equal(res.dropped, false, 'standalone punctuation must not trigger false 2-word loop detection');
  assert.equal(res.segments.length, 6);
}

console.log('local-asr-silence.verify: near-silent media returns an empty transcript before inference');
console.log('local-asr-silence.verify: degenerate whisper output is dropped, speech is untouched');
