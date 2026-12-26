// Echo reduction / Enhance voice for timeline clips: filter composition, timing with real
// ffmpeg, and the HTTP route. Run: npx tsx server/plugins/voice-cleanup.verify.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'vite';
import { seedKeystore } from '../keystore.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { resolveOrHydrateUploadFile } from '../media-dir.ts';
import { registerUploadRoutes } from './upload-routes.ts';
import { editorFetch, jsonResponse } from './upload-routes.verify-helpers.ts';
import { ECHO_REDUCTION_FILTER, renderVoiceCleanup, voiceCleanupFilter, voiceCleanupPlugin } from './voice-cleanup.ts';
import { VOICEOVER_ENHANCE_FILTER } from './voiceover-enhance.ts';

const echo = { echoReduction: true, enhanceVoice: false };
const enhance = { echoReduction: false, enhanceVoice: true };
const both = { echoReduction: true, enhanceVoice: true };
assert.equal(voiceCleanupFilter(echo), ECHO_REDUCTION_FILTER);
assert.equal(voiceCleanupFilter(enhance), VOICEOVER_ENHANCE_FILTER, 'the very same chain as the Voiceover dialog');
assert.equal(voiceCleanupFilter(both), `${ECHO_REDUCTION_FILTER},${VOICEOVER_ENHANCE_FILTER}`, 'room out before levelling');
assert.equal(voiceCleanupFilter({ echoReduction: false, enhanceVoice: false }), '');
assert.match(await readFile(new URL('./index.ts', import.meta.url), 'utf8'), /voiceCleanupPlugin\(\)/, 'the route is registered');

const directory = await mkdtemp(join(tmpdir(), 'voice-cleanup-'));
const ffmpeg = (...args: string[]) => execFileSync(ffmpegBin(), ['-loglevel', 'error', ...args], { maxBuffer: 64 * 1024 * 1024 });
const samplesOf = (file: string): Float32Array => {
  // Same alignment as playback: a late audio track starts late.
  const raw = ffmpeg('-i', file, '-af', 'aresample=48000:async=1:first_pts=0', '-ac', '1', '-f', 'f32le', '-');
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
};
const rms = (samples: Float32Array) => Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
const onset = (samples: Float32Array) => {
  const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  return samples.findIndex((value) => Math.abs(value) > peak * 0.2);
};
try {
  // Half a second of faint room noise, then half a second of voice-band tone, repeated.
  const tone = "aevalsrc='0.2*sin(2*PI*300*t)*gt(mod(t,1),0.5)+0.004*(random(0)-0.5)'";
  ffmpeg('-f', 'lavfi', '-i', `${tone}:s=44100:d=4.37`, '-ac', '2', join(directory, 'talk.wav'));
  ffmpeg('-f', 'lavfi', '-i', 'color=s=16x16:d=4', '-itsoffset', '0.5', '-f', 'lavfi', '-i', `${tone}:s=48000:d=3`,
    '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', join(directory, 'late.mov'));
  ffmpeg('-f', 'lavfi', '-i', 'color=s=16x16:d=1', '-c:v', 'mpeg4', join(directory, 'silent.mp4'));

  for (const name of ['talk.wav', 'late.mov']) {
    const input = join(directory, name);
    const before = samplesOf(input);
    for (const cleanup of [echo, enhance, both]) {
      const label = `${name} ${JSON.stringify(cleanup)}`;
      const output = join(directory, `${name}.${Number(cleanup.echoReduction)}${Number(cleanup.enhanceVoice)}.wav`);
      await renderVoiceCleanup(input, output, cleanup);
      const after = samplesOf(output);
      assert.ok(Math.abs(after.length - before.length) <= 48, `${label}: length ${before.length} -> ${after.length}`);
      assert.ok(Math.abs(onset(after) - onset(before)) <= 48, `${label}: onset ${onset(before)} -> ${onset(after)}`);
      if (name === 'late.mov') continue;
      // 1.2–1.45 s is noise only, 1.6–1.9 s is voice.
      const noise = (samples: Float32Array) => rms(samples.slice(57_600, 69_600));
      const voice = (samples: Float32Array) => rms(samples.slice(76_800, 91_200));
      if (cleanup.echoReduction) {
        assert.ok(noise(after) / voice(after) < 0.5 * noise(before) / voice(before), `${label}: the room drops against the voice`);
      }
      if (cleanup === echo) assert.ok(Math.abs(20 * Math.log10(voice(after) / voice(before))) < 1.5, `${label}: the voice keeps its level`);
      if (cleanup.enhanceVoice) assert.ok(voice(after) > voice(before) * 1.1, `${label}: a quiet voice gets louder`);
    }
  }
  // Strength 0 of an isolated voice is all dry: the wet file must not be heard.
  ffmpeg('-f', 'lavfi', '-i', 'anullsrc=d=4.37', join(directory, 'wet.wav'));
  for (const [strength, audible] of [[0, true], [100, false]] as const) {
    const output = join(directory, `isolated-${strength}.wav`);
    await renderVoiceCleanup(join(directory, 'talk.wav'), output, echo, { wet: join(directory, 'wet.wav'), strength });
    assert.equal(rms(samplesOf(output)) > 0.01, audible, `isolation strength ${strength} is part of the render`);
  }

  seedKeystore({ MEDIA_DIR: directory, R2_ENABLED: '0' });
  const server = await createServer({
    root: directory, configFile: false, appType: 'custom', logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 },
    plugins: [voiceCleanupPlugin(), {
      name: 'verify-upload',
      configureServer(dev) {
        registerUploadRoutes(dev, { resolveUpload: resolveOrHydrateUploadFile, syncLegacy: async () => undefined });
      },
    }],
  });
  const logError = console.error;
  try {
    await server.listen();
    const address = server.httpServer?.address();
    assert.ok(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}`;
    const post = (body: unknown) => editorFetch(`${origin}/api/voice-cleanup`, { method: 'POST', body: JSON.stringify(body) });
    const request = { src: '/media/uploads/talk.wav', sourceRevision: 'rev-1', ...both };
    const original = await readFile(join(directory, 'talk.wav'));

    const result = await jsonResponse(await post(request));
    assert.equal(result.sourceRevision, 'rev-1', 'the revision comes back for the stale guard');
    const name = basename(String(result.path));
    assert.match(name, /^voice-cleanup-[0-9a-f-]{36}\.wav$/);
    assert.equal(samplesOf(join(directory, name)).length, samplesOf(join(directory, 'talk.wav')).length);
    assert.deepEqual(await readFile(join(directory, 'talk.wav')), original, 'the source is never changed');
    const removed = await jsonResponse(await editorFetch(`${origin}/upload?name=${name}&rollbackToken=${String(result.rollbackToken)}`, { method: 'DELETE' }));
    assert.equal(removed.ownershipMatched, true, 'an unused render can be deleted');

    assert.equal((await post({ ...request, echoReduction: false, enhanceVoice: false })).status, 400);
    assert.equal((await post({ ...request, sourceRevision: undefined })).status, 400);
    assert.equal((await post({ ...request, src: '/media/uploads/../secret.wav' })).status, 400);
    assert.equal((await post({ ...request, wet: '/media/uploads/gone.m4a' })).status, 400);
    assert.equal((await editorFetch(`${origin}/api/voice-cleanup`)).status, 405);

    // The client goes away in the middle of a long render: ffmpeg stops and nothing is kept.
    const seconds = 600;
    ffmpeg('-f', 'lavfi', '-i', `sine=f=300:r=48000:d=${seconds}`, '-c:a', 'pcm_s16le', join(directory, 'long.wav'));
    const listed = await readdir(directory);
    const added = async () => (await readdir(directory)).filter((file) => !listed.includes(file));
    const client = new AbortController();
    const dropped = editorFetch(`${origin}/api/voice-cleanup`, {
      method: 'POST', signal: client.signal, body: JSON.stringify({ ...request, src: '/media/uploads/long.wav' }),
    });
    const refused = assert.rejects(dropped, { name: 'AbortError' });
    const deadline = Date.now() + 30_000;
    const partSize = async () => {
      const part = (await added()).find((file) => file.endsWith('.part.wav'));
      return part ? (await stat(join(directory, part)).catch(() => null))?.size ?? 0 : 0;
    };
    while (await partSize() === 0) { assert.ok(Date.now() < deadline, 'the render starts'); await sleep(10); }
    client.abort();
    await refused;
    let rendered = 0;
    while ((await added()).length) {
      rendered = Math.max(rendered, await partSize());
      assert.ok(Date.now() < deadline, `left behind: ${(await added()).join()}`);
      await sleep(10);
    }
    assert.ok(rendered < seconds * 96_000 * 0.9, `ffmpeg was stopped, not left to finish (${rendered} bytes)`);
    await sleep(300);
    assert.deepEqual(await added(), [], 'no orphan appears later');

    console.error = () => undefined;
    assert.equal((await post({ ...request, src: '/media/uploads/silent.mp4' })).status, 422, 'a clip without sound');
    assert.deepEqual((await readdir(directory)).filter((file) => file.includes('.part.') || file.startsWith('voice-cleanup-')), [],
      'failures leave nothing in the uploads');
  } finally {
    console.error = logError;
    await server.close();
  }
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
}

console.log('voice-cleanup.verify: filters compose, timing holds, the route keeps the source and cleans up');
