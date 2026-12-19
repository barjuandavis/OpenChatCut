import assert from 'node:assert/strict';
import { execSpeechQaToolWithDeps, SPEECH_QA_TOOL_SCHEMAS } from './speech-qa-tools.ts';
import { voiceProviderReadiness } from '../../../server/key-probes.ts';
import { assertValidAgentToolSchemas } from '../execution-policy.ts';

assertValidAgentToolSchemas(SPEECH_QA_TOOL_SCHEMAS);

// Build a synthetic 6-second waveform at 100 peaks/sec:
// 0.0-0.2s leading silence, 0.2-2.0s speech, 2.0-3.5s internal 1.5s pause, 3.5-5.8s speech, 5.8-6.0s trailing silence.
const peaksPerSecond = 100;
const duration = 6;
const peaks = new Array<number>(duration * peaksPerSecond).fill(0);
for (let i = 20; i < 200; i += 1) peaks[i] = 0.5;
for (let i = 350; i < 580; i += 1) peaks[i] = 0.5;

const ctx = {
  getState: () => ({
    items: [{
      id: 'clip-vo-1',
      kind: 'audio',
      src: '/media/uploads/take-1.wav',
      transcript: [
        { text: 'Welcome', start: 0.2, end: 0.6 },
        { text: 'to', start: 0.6, end: 0.8 },
        { text: 'OpenChatCut', start: 0.8, end: 1.5 },
        { text: 'video', start: 3.5, end: 4.0 },
        { text: 'editor', start: 4.0, end: 4.5 },
      ],
    }],
  }),
  getDoc: () => ({
    assets: [{ id: 'asset-vo-1', name: 'take-1.wav', kind: 'audio', src: '/media/uploads/take-1.wav' }],
  }),
} as never;

const result = await execSpeechQaToolWithDeps(
  'inspect_speech_take',
  { itemId: 'clip-vo-1', maxPauseSeconds: 1.0, expectedText: 'Welcome to OpenChatCut pro video editor' },
  ctx,
  { loadWaveform: async () => ({ durationMs: duration * 1000, peaksPerSecond, peaks }) },
) as Record<string, unknown>;

assert.equal(result.ok, true);
assert.equal(result.hasLongPause, true);
assert.equal(result.longPauseCount, 1);
assert.ok(Number(result.maxInternalPauseSec) >= 1.4 && Number(result.maxInternalPauseSec) <= 1.6);
assert.equal(result.wordCount, 5);
assert.ok(Number(result.wordsPerMinute) > 40 && Number(result.wordsPerMinute) < 70);
assert.deepEqual(result.transcriptDiff, { missingWords: ['pro'], extraWords: [] });

// Also works by assetId with expectedText (no attached transcript).
const byAsset = await execSpeechQaToolWithDeps(
  'inspect_speech_take',
  { assetId: 'asset-vo-1', maxPauseSeconds: 2.0, expectedText: 'one two three four five six seven eight nine ten' },
  ctx,
  { loadWaveform: async () => ({ durationMs: duration * 1000, peaksPerSecond, peaks }) },
) as Record<string, unknown>;
assert.equal(byAsset.ok, true);
assert.equal(byAsset.hasLongPause, false, '1.5s pause is below 2.0s threshold');
assert.equal(byAsset.wordCount, 10);
assert.ok(Number(byAsset.wordsPerMinute) > 90);

// Voice provider readiness separates unconfigured vs configured_untested.
const readiness = voiceProviderReadiness((name) => (name === 'ELEVENLABS_API_KEY' ? 'test-key' : ''));
const el = readiness.find((entry) => entry.provider === 'elevenlabs');
const oai = readiness.find((entry) => entry.provider === 'openai');
assert.equal(el?.configured, true);
assert.equal(el?.readiness, 'configured_untested');
assert.equal(oai?.configured, false);
assert.equal(oai?.readiness, 'unconfigured');

console.log('speech-qa-tools.verify: ok');
