// Voiceover clean-up: filter chain, timing, HTTP round trip and temp cleanup.
// Run: npx tsx server/plugins/voiceover-enhance.verify.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import { VOICEOVER_ENHANCE_FILTER, handleEnhanceVoiceover, voiceoverEnhanceArgs } from './voiceover-enhance.ts';

assert.deepEqual(VOICEOVER_ENHANCE_FILTER.split(',').map((filter) => filter.split('=')[0]), ['highpass', 'acompressor', 'loudnorm']);
const args = voiceoverEnhanceArgs('in.webm', 'out.wav');
assert.equal(args[args.indexOf('-i') + 1], 'in.webm');
assert.equal(args[args.indexOf('-af') + 1], VOICEOVER_ENHANCE_FILTER);
assert.equal(args[args.indexOf('-ar') + 1], '48000', 'loudnorm must not leave the take at 192 kHz');
assert.equal(args.at(-1), 'out.wav');

const source = await readFile(new URL('./voiceover-enhance.ts', import.meta.url), 'utf8');
assert.doesNotMatch(source, /execFileSync|spawnSync|execSync/, 'enhancement must never block the server');
const index = await readFile(new URL('./index.ts', import.meta.url), 'utf8');
assert.match(index, /voiceoverEnhancePlugin\(\)/, 'the route is registered');

const samplesOf = (file: string): Float32Array => {
  const raw = spawnSync(ffmpegBin(), ['-loglevel', 'error', '-i', file, '-f', 'f32le', '-ac', '1', '-ar', '48000', '-'],
    { maxBuffer: 64 * 1024 * 1024 }).stdout;
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
};

const directory = await mkdtemp(join(tmpdir(), 'voiceover-verify-'));
const scratch = join(directory, 'tmp');
await mkdir(scratch);
const savedTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
Object.assign(process.env, { TEMP: scratch, TMP: scratch, TMPDIR: scratch });
const server = createServer((req, res) => { void handleEnhanceVoiceover(req, res); });
await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
try {
  // A quiet voice-band tone that starts at 0.5 s: louder afterwards, same place, same length.
  for (const seconds of [1, 4]) {
    const input = join(directory, `${seconds}.wav`);
    const made = spawnSync(ffmpegBin(), ['-loglevel', 'error', '-f', 'lavfi', '-i', `sine=f=300:r=48000:d=${seconds}`,
      '-af', "volume='if(lt(t,0.5),0,0.3)':eval=frame", '-ac', '1', '-c:a', 'pcm_s16le', input]);
    assert.equal(made.status, 0, String(made.stderr));
    const response = await fetch(url, { method: 'POST', body: await readFile(input) });
    assert.equal(response.status, 200, response.ok ? '' : await response.text());
    assert.equal(response.headers.get('content-type'), 'audio/wav');
    const output = join(directory, `${seconds}.out.wav`);
    await writeFile(output, Buffer.from(await response.arrayBuffer()));
    const before = samplesOf(input);
    const after = samplesOf(output);
    assert.ok(Math.abs(after.length - before.length) <= 480, `${seconds}s: length ${before.length} -> ${after.length}`);
    const onset = (samples: Float32Array) => {
      const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
      return samples.findIndex((value) => Math.abs(value) > peak * 0.2);
    };
    assert.ok(Math.abs(onset(after) - onset(before)) <= 480, `${seconds}s: onset ${onset(before)} -> ${onset(after)}`);
    const rms = (samples: Float32Array) => Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
    assert.ok(rms(after) > rms(before), `${seconds}s: a quiet take gets louder`);
  }

  const garbage = await fetch(url, { method: 'POST', body: 'this is not audio' });
  assert.equal(garbage.status, 422, 'the client falls back to the raw take on this');
  assert.equal((await fetch(url, { method: 'POST' })).status, 400);
  assert.equal((await fetch(url)).status, 405);
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  assert.deepEqual(await readdir(scratch), [], 'no temp files are left behind');
} finally {
  server.close();
  for (const [key, value] of Object.entries(savedTemp)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(directory, { recursive: true, force: true });
}

console.log('voiceover-enhance.verify: clean-up keeps timing, reports failures and leaves no temp files');
