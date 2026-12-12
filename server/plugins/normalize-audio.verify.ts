import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import { normalizeAudioFile, vst3InputWav } from './isolate-voice.ts';

const directory = await mkdtemp(join(tmpdir(), 'normalize-audio-'));
try {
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
    assert.ok((await readFile(output)).length > 0);
    const samples = execFileSync(ffmpegBin(), ['-loglevel', 'error', '-i', output, '-ac', '1', '-ar', '44100', '-f', 'f32le', '-']);
    const data = new Float32Array(samples.buffer, samples.byteOffset, samples.length / 4);
    assert.ok(data.length >= 2 * 44100);
    const peak = data.slice(48510, 83790).reduce((max, value) => Math.max(max, Math.abs(value)), 0);
    if (!silent) {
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
      const vstInput = await vst3InputWav(input);
    assert.equal(vstInput.toString('ascii', 0, 4), 'RIFF');
    assert.equal(vstInput.readUInt16LE(22), 2);
    assert.equal(vstInput.readUInt32LE(24), 48000);
    assert.equal(vstInput.readUInt16LE(34), 16);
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
