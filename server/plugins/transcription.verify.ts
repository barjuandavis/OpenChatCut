import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import {
  assertTranscriptionProviderConfigured,
  transcribeCloudAudio,
} from './transcription-providers.ts';
import type { TranscriptionOptions } from './transcription-types.ts';

const options: TranscriptionOptions = {
  openaiBaseUrl: 'https://api.openai.test',
  openaiApiKey: 'openai-test-key',
  openaiModel: 'gpt-4o-mini-transcribe',
  mistralBaseUrl: 'https://api.mistral.test/v1',
  mistralApiKey: 'mistral-test-key',
  mistralModel: 'voxtral-mini-latest',
  deepgramApiKey: 'deepgram-test-key',
  deepgramModel: 'nova-3',
  groqBaseUrl: 'https://api.groq.test/openai/v1',
  groqApiKey: 'groq-test-key',
  groqModel: 'whisper-large-v3-turbo',
  elevenApiKey: 'elevenlabs-test-key',
  elevenModel: 'scribe_v2',
  cartesiaApiKey: 'cartesia-test-key',
  cartesiaModel: 'ink-whisper',
  geminiBaseUrl: 'https://gemini.test',
  geminiApiKey: 'gemini-test-key',
  geminiModel: 'gemini-transcribe-1',
  language: 'zh',
  diarization: true,
};

const originalFetch = globalThis.fetch;
// A private temp folder, so leftovers can be counted while other verifies run.
const privateTemp = mkdtempSync(join(tmpdir(), 'occ-stt-verify-'));
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = privateTemp;
try {
  let requestSeen = false;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, 'https://api.mistral.test/v1/audio/transcriptions');
    const body = init?.body;
    assert.ok(body instanceof FormData, 'Mistral transcription must use multipart audio upload');
    assert.equal(body.get('model'), 'voxtral-mini-latest');
    assert.equal(body.get('language'), 'en');
    requestSeen = true;
    return Response.json({
      text: 'hello world',
      language: 'en',
      duration: 0.5,
      words: [
        { word: 'hello', start: 0, end: 0.24 },
        { word: 'world', start: 0.25, end: 0.5 },
      ],
    });
  };

  const result = await transcribeCloudAudio(options, {
    provider: 'mistral',
    audio: new TextEncoder().encode('audio-bytes'),
    language: 'en',
    diarize: false,
  });
  assert.equal(requestSeen, true);
  assert.deepEqual(result.words, [
    { text: 'hello', start: 0, end: 240, speaker: null },
    { text: 'world', start: 250, end: 500, speaker: null },
  ]);
  assert.deepEqual(result.utterances, []);

  // Deepgram probabilities and ElevenLabs log probabilities both land as 0..1 confidence.
  const confidenceOf = async (provider: 'deepgram' | 'elevenlabs', body: unknown) => {
    globalThis.fetch = async () => Response.json(body);
    const { words, utterances } = await transcribeCloudAudio(options, {
      provider, audio: new TextEncoder().encode('audio-bytes'), language: 'en', diarize: true,
    });
    assert.deepEqual(utterances.flatMap((item) => item.words), words, 'utterance words keep confidence too');
    return words.map((item) => item.confidence);
  };
  assert.deepEqual(await confidenceOf('deepgram', {
    metadata: { duration: 1 },
    results: { channels: [{ alternatives: [{ transcript: 'hello world', words: [
      { word: 'hello', start: 0, end: 0.4, confidence: 0.98765, speaker: 0 },
      { word: 'world', start: 0.5, end: 1, confidence: 7, speaker: 0 },
    ] }] }] },
  }), [0.988, undefined], 'out-of-range confidence is dropped');
  assert.deepEqual(await confidenceOf('elevenlabs', {
    language_code: 'en', language_probability: 1, text: 'hello world', words: [
      { type: 'word', text: 'hello', start: 0, end: 0.4, logprob: 0, speaker_id: 'a' },
      { type: 'word', text: 'world', start: 0.5, end: 1, logprob: Math.log(0.5), speaker_id: 'a' },
    ],
  }), [1, 0.5]);

  // Real WAV bytes, so the duration is probed the way it is in production.
  const silentWav = (seconds: number): Uint8Array => {
    const rate = 1000;
    const wav = Buffer.alloc(44 + seconds * rate, 128);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34);
    wav.write('data', 36); wav.writeUInt32LE(seconds * rate, 40);
    return wav;
  };
  const geminiBodies: Array<Record<string, any>> = [];
  const failures: number[] = [];
  let status = 'completed';
  let lastEnd = '1.350s';
  let annotate = true;
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), 'https://gemini.test/v1beta/interactions');
    assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'gemini-test-key');
    const body = JSON.parse(String(init?.body));
    geminiBodies.push(body);
    const failure = failures.shift();
    if (failure) {
      return Response.json({ error: { code: failure, message: 'refused', status: 'REFUSED' } },
        { status: failure, headers: { 'retry-after-ms': '1' } });
    }
    const diarized = body.generation_config.transcription_config.mode.diarization_mode === 'speaker';
    const word = (text: string, speaker: string, start_offset: string, end_offset: string) => (
      { type: 'word_info', text, start_offset, end_offset, ...(diarized ? { speaker } : {}) });
    return Response.json({ status, steps: [{ type: 'model_output', content: [{
      type: 'text', text: 'halo dunia ya',
      annotations: annotate ? [word('halo', 'spk:0', '0.100s', '0.400s'), word('dunia', 'spk:0', '0.5s', '1s'),
        word('ya', 'spk:1', '1.200s', lastEnd)] : [],
    }] }] });
  };
  const gemini = (language: string, audio = silentWav(2)) => transcribeCloudAudio(options, {
    provider: 'gemini', audio, language, diarize: true,
  });
  const lastConfig = () => geminiBodies.at(-1)!.generation_config.transcription_config;
  const spoken = await gemini('id');
  assert.deepEqual(spoken.words, [
    { text: 'halo', start: 100, end: 400, speaker: 'spk:0' },
    { text: 'dunia', start: 500, end: 1000, speaker: 'spk:0' },
    { text: 'ya', start: 1200, end: 1350, speaker: 'spk:1' },
  ]);
  assert.equal(geminiBodies[0]!.input[0].mime_type, 'audio/ogg', 'every upload is sent in a documented format');
  assert.deepEqual(readdirSync(privateTemp), [], 'temp audio is removed');
  assert.deepEqual(spoken.utterances.map((turn) => turn.text), ['halo dunia', 'ya']);
  assert.equal(geminiBodies[0]!.model, 'gemini-transcribe-1');
  assert.deepEqual(lastConfig(), {
    language_codes: ['id-ID'],
    mode: { type: 'verbatim', diarization_mode: 'speaker', timestamp_granularities: ['word'] },
  });
  for (const [language, codes] of [
    ['zh', ['cmn-Hans-CN']], ['zh-TW', undefined], ['yue', ['yue-Hant-HK']], ['auto', undefined],
    ['en', ['en-US']], ['en-GB', ['en-GB']], ['pt', ['pt-BR']],
  ] as const) {
    await gemini(language);
    assert.deepEqual(lastConfig().language_codes, codes, `language hint for ${language}`);
  }

  // Gemini answers "success" with most of the text missing when speaker labels
  // are requested past 15 minutes, so the request itself must leave them out.
  let before = geminiBodies.length;
  lastEnd = '960s';
  const long = await gemini('id', silentWav(961));
  assert.equal(geminiBodies.length - before, 1);
  assert.equal(lastConfig().mode.diarization_mode, undefined, 'no speaker labels past 15 minutes');
  assert.deepEqual(long.words.map((item) => item.speaker), [null, null, null]);
  // Raw AAC has no stored duration: its header estimate reads far below the real
  // length after a loud start, which would let speaker labels through.
  const aac = execFileSync(ffmpegBin(), ['-v', 'error',
    '-f', 'lavfi', '-i', 'anoisesrc=r=16000:d=20', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=941',
    '-filter_complex', '[0][1]concat=n=2:v=0:a=1', '-c:a', 'aac', '-b:a', '64k', '-f', 'adts', 'pipe:1'],
  { maxBuffer: 1 << 26 });
  await gemini('id', aac);
  assert.equal(lastConfig().mode.diarization_mode, undefined, 'length comes from the audio, not a header estimate');
  lastEnd = '899s';
  await gemini('id', silentWav(900));
  assert.equal(lastConfig().mode.diarization_mode, 'speaker', 'exactly 15 minutes still gets speaker labels');
  lastEnd = '1.350s';
  before = geminiBodies.length;
  await assert.rejects(gemini('id', new TextEncoder().encode('not audio')), /Could not read the audio/);
  assert.equal(geminiBodies.length, before, 'unreadable audio is never sent');

  for (const refusals of [[400], [503, 400]]) {
    before = geminiBodies.length;
    failures.push(...refusals);
    const plain = await gemini('id');
    assert.equal(geminiBodies.length - before, refusals.length + 1, 'refused speaker labels are dropped once');
    assert.deepEqual(plain.words.map((item) => item.speaker), [null, null, null]);
  }

  lastEnd = '740s';
  await assert.rejects(gemini('id', silentWav(961)), /only part of the transcript/, 'a transcript that stops early is refused');
  lastEnd = '850s';
  await gemini('id', silentWav(961));
  lastEnd = '1.350s';
  annotate = false;
  await assert.rejects(gemini('id'), /only part of the transcript/, 'text without word timing is refused');
  annotate = true;
  for (status of ['failed', 'incomplete']) await assert.rejects(gemini('id'), /did not finish/);

  // Google refuses long audio with 503 while it still accepts short audio, so the
  // recording goes in pieces and every word keeps its place in the whole.
  status = 'completed';
  before = geminiBodies.length;
  failures.push(503, 503, 503); // twice for the whole recording, once for a piece
  const split = await gemini('id', silentWav(300));
  assert.equal(geminiBodies.length - before, 6, 'two whole attempts, three pieces, one retried piece');
  assert.equal(lastConfig().mode.diarization_mode, undefined, 'labels do not match between pieces');
  assert.equal(split.text, 'halo dunia ya halo dunia ya halo dunia ya');
  const offsets = split.words.filter((item) => item.text === 'halo').map((item) => item.start - 100);
  assert.equal(offsets.length, 3);
  offsets.forEach((offset, index) => assert.ok(index === 0 ? offset === 0
    : offset - offsets[index - 1]! > 0 && offset - offsets[index - 1]! <= 120_000, `piece ${index} starts at ${offset}`));
  assert.ok(300_000 - offsets[2]! <= 120_000, 'the pieces reach the end');
  // 40 s of tone and 1 s of quiet, repeated: the cuts belong in the quiet, 0.5 s into it.
  const tones = execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i',
    "aevalsrc='0.5*sin(2*PI*440*t)*lt(mod(t,41),40)':s=16000:d=250", '-f', 'wav', 'pipe:1'], { maxBuffer: 1 << 26 });
  lastEnd = '110s';
  failures.push(503, 503);
  const paused = (await gemini('id', tones)).words.filter((item) => item.text === 'halo').map((item) => item.start - 100);
  assert.equal(paused.length, 3);
  [0, 81_500, 163_500].forEach((at, index) => assert.ok(Math.abs(paused[index]! - at) < 100, `cut ${index} at ${paused[index]} is in the pause at ${at}`));
  lastEnd = '1.350s';
  before = geminiBodies.length;
  failures.push(503, 503);
  await assert.rejects(gemini('id', tones), /only part of the transcript/, 'a piece that stops early is refused');
  assert.ok(geminiBodies.length - before <= 4, 'one lost piece stops the rest');
  failures.push(503, 503);
  assert.equal((await gemini('id', silentWav(120))).words.length, 3, 'padding past 2:00 is not a piece of its own');

  before = geminiBodies.length;
  failures.push(403);
  await assert.rejects(gemini('id', silentWav(300)));
  assert.equal(geminiBodies.length - before, 1, 'only an unavailable provider triggers splitting');
  assert.deepEqual(readdirSync(privateTemp), [], 'pieces are removed');

  assert.throws(
    () => assertTranscriptionProviderConfigured({ ...options, geminiApiKey: '' }, 'gemini'),
    /Gemini API key is not configured/,
  );
  assert.throws(
    () => assertTranscriptionProviderConfigured({ ...options, mistralApiKey: '' }, 'mistral'),
    /Mistral API key is not configured/,
  );
  assert.throws(
    () => assertTranscriptionProviderConfigured({ ...options, cartesiaModel: 'ink-2' }, 'cartesia'),
    /streaming-only/,
  );
} finally {
  globalThis.fetch = originalFetch;
  rmSync(privateTemp, { recursive: true, force: true });
}

console.log('transcription.verify: ok (Mistral compatibility route, Gemini word timing/speakers + provider guards)');
