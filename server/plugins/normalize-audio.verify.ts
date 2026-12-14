import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import { createServer } from 'vite';
import { seedKeystore } from '../keystore.ts';
import { resolveOrHydrateUploadFile } from '../media-dir.ts';
import { registerUploadRoutes } from './upload-routes.ts';
import { editorFetch, jsonResponse } from './upload-routes.verify-helpers.ts';
import { isolateVoicePlugin, normalizeAudioFile, vst3InputWav } from './isolate-voice.ts';

const directory = await mkdtemp(join(tmpdir(), 'normalize-audio-'));
try {
  for (const offset of [0, 0.5]) {
    const input = join(directory, `${offset}.mov`);
    execFileSync(ffmpegBin(), ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=16x16:d=2',
      '-itsoffset', String(offset), '-f', 'lavfi', '-i', 'sine=r=48000:d=1',
      '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', input]);
    const wav = await vst3InputWav(input);
    const start = wav.indexOf('data') + 8;
    const pcm = new Int16Array(wav.buffer, wav.byteOffset + start, (wav.length - start) / 2);
    assert.equal(pcm.findIndex(v => v !== 0), (offset * 48000 + 1) * 2);
    for (const mixed of [false, true]) {
      const output = join(directory, `${offset}-${mixed}.wav`);
      await normalizeAudioFile(input, output, 0.05, 0.25, mixed ? input : undefined, 50);
      const raw = execFileSync(ffmpegBin(), ['-loglevel', 'error', '-i', output, '-f', 'f32le', '-']);
      const frames = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
      // Trimmed output covers only [0.05, 0.25] (0.2s @ 48kHz = 9600 samples).
      assert.ok(Math.abs(frames.length - 9600) <= 64, `expected ~9600 trimmed samples, got ${frames.length}`);
      const peak = frames.reduce((max, v) => Math.max(max, Math.abs(v)), 0);
      // Measuring the leading silence (offset 0.5s) trims to silence at unity gain.
      if (offset) assert.equal(peak, 0, String(peak));
      else assert.ok(Math.abs(20 * Math.log10(peak) + 1) < 0.01, String(peak));
    }
  }

  seedKeystore({ MEDIA_DIR: directory, R2_ENABLED: '0' });
  const server = await createServer({
    root: directory, configFile: false, appType: 'custom', logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 },
    plugins: [isolateVoicePlugin(), {
      name: 'verify-upload',
      configureServer(dev) {
        registerUploadRoutes(dev, { resolveUpload: resolveOrHydrateUploadFile, syncLegacy: async () => undefined });
      },
    }],
  });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    assert.ok(address && typeof address === 'object');
    const origin = `http://127.0.0.1:${address.port}`;
    const result = await jsonResponse(await editorFetch(origin + '/api/normalize-audio', {
      method: 'POST', body: JSON.stringify({ src: '/media/uploads/0.5.mov', start: 0, end: 1 }),
    }));
    assert.equal(typeof result.rollbackToken, 'string');
    const name = basename(String(result.path));
    assert.ok(/^normalized-[0-9a-f-]{36}\.m4a$/i.test(name), `expected compact .m4a normalized output, got ${name}`);
    const remove = (suffix: string) => editorFetch(`${origin}/upload?name=${name}${suffix}`, { method: 'DELETE' });
    assert.equal((await jsonResponse(await remove('&rollbackToken=wrong'))).ownershipMatched, false);
    assert.equal((await remove('')).status, 403);
    assert.ok((await readFile(join(directory, name))).length);
    assert.equal((await jsonResponse(await remove('&rollbackToken=' + result.rollbackToken))).ownershipMatched, true);
    await assert.rejects(readFile(join(directory, name)), { code: 'ENOENT' });
  } finally {
    await server.close();
  }

  for (const silent of [false, true]) {
    const input = join(directory, String(silent) + '.mp4');
    const output = join(directory, String(silent) + '.wav');
    execFileSync(ffmpegBin(), ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=size=16x16:duration=2',
      '-f', 'lavfi', '-i', silent ? 'anullsrc' : 'sine=frequency=440',
      '-af', "volume='if(lt(t,1),6,0.5)':eval=frame", '-t', '2', '-c:v', 'mpeg4', '-c:a', 'aac', input]);
    const vstInput = await vst3InputWav(input);
    assert.equal(vstInput.toString('ascii', 0, 4), 'RIFF');
    assert.equal(vstInput.readUInt16LE(22), 2);
    assert.equal(vstInput.readUInt32LE(24), 48000);
    assert.equal(vstInput.readUInt16LE(34), 16);
    await normalizeAudioFile(input, output, 1.1, 1.9);
    const wavBytes = (await readFile(output)).length;
    assert.ok(wavBytes > 0);
    const samples = execFileSync(ffmpegBin(), ['-loglevel', 'error', '-i', output, '-ac', '1', '-ar', '44100', '-f', 'f32le', '-']);
    const data = new Float32Array(samples.buffer, samples.byteOffset, samples.length / 4);
    // Trimmed output covers [1.1, 1.9] (0.8s @ 44.1kHz = 35280 samples), not full 2s source.
    assert.ok(data.length >= 34000 && data.length <= 37000, `expected trimmed 0.8s output, got ${data.length} samples`);
    const peak = data.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
    if (!silent) {
      const m4aOut = join(directory, 'trimmed.m4a');
      await normalizeAudioFile(input, m4aOut, 1.1, 1.9);
      const m4aBytes = (await readFile(m4aOut)).length;
      assert.ok(m4aBytes > 0 && m4aBytes < wavBytes / 2, `expected compact .m4a (${m4aBytes}) << wav (${wavBytes})`);
      const m4aSamples = execFileSync(ffmpegBin(), ['-loglevel', 'error', '-i', m4aOut, '-ac', '1', '-ar', '44100', '-f', 'f32le', '-']);
      const m4aData = new Float32Array(m4aSamples.buffer, m4aSamples.byteOffset, m4aSamples.length / 4);
      assert.ok(m4aData.length >= 33000 && m4aData.length <= 38000, `expected trimmed .m4a ~0.8s, got ${m4aData.length} samples`);
      const m4aPeak = m4aData.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
      assert.ok(Math.abs(20 * Math.log10(m4aPeak) + 1) < 0.35, `m4a peak ${20 * Math.log10(m4aPeak)} dB`);
      const edited = join(directory, 'edited.wav');
      const middle = join(directory, 'middle.wav');
      execFileSync(ffmpegBin(), ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-af', "volume='if(between(t,0.5,1),6,if(lt(t,0.5),0.1,0.5))':eval=frame", middle]);
      await normalizeAudioFile(middle, edited, 0, 2, undefined, undefined, [[0, 0.4], [1.2, 2]]);
      const raw = execFileSync(ffmpegBin(), ['-loglevel', 'error', '-i', edited, '-f', 'f32le', '-']);
      const retained = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
      assert.equal(retained.length, 88200);
      const retainedPeak = retained.slice(52920).reduce((max, value) => Math.max(max, Math.abs(value)), 0);
      assert.ok(Math.abs(20 * Math.log10(retainedPeak) + 1) < 0.01, String(retainedPeak));
      const full = join(directory, 'full.wav');
      await normalizeAudioFile(input, full, 0, 2, input, 50);
      const pcm = execFileSync(ffmpegBin(), ['-loglevel', 'error', '-i', full, '-ac', '1', '-ar', '44100', '-f', 'f32le', '-']);
      const frames = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
      const rms = (start: number) => Math.sqrt(frames.slice(start, start + 22050)
        .reduce((sum, value) => sum + value ** 2, 0) / 22050);
      const ratio = rms(11025) / rms(55125);
      assert.ok(ratio > 1 && ratio < 8, 'compressor reduces the original 12:1 amplitude ratio');
    }
    if (silent) assert.equal(peak, 0);
    else assert.ok(Math.abs(20 * Math.log10(peak) + 1) < 0.01, String(peak));
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
