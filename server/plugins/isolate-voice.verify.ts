import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import assert from 'node:assert/strict';
import {
  isolateToFile,
  VOICE_ISOLATION_ENGINE_VERSION,
  voiceIsolationArtifactName,
} from './isolate-voice.ts';
import { voiceIsolationMix } from '../../src/audio/voiceMix.ts';

const source = 'interview.master.mp4';
const revision = 'source-v1-a1b2c3d4';
const light = voiceIsolationArtifactName(source, revision, 35);
const strong = voiceIsolationArtifactName(source, revision, 90);
const forcedA = voiceIsolationArtifactName(source, revision, 90, 'force-a');
const forcedB = voiceIsolationArtifactName(source, revision, 90, 'force-b');

assert.notEqual(light, strong, 'strength participates in the immutable artifact identity');
assert.notEqual(forcedA, forcedB, 'force requests always receive a fresh artifact path');
assert.notEqual(strong, forcedA, 'force never overwrites the shared deterministic artifact');
assert.ok(strong.includes(revision));
assert.ok(strong.includes(VOICE_ISOLATION_ENGINE_VERSION));
assert.ok(strong.includes('.s90.'));
assert.notEqual(strong, source, 'a derived artifact can never alias the shared master path');

assert.deepEqual(voiceIsolationMix(0), { dry: 1, wet: 0 });
const fullWet = voiceIsolationMix(100);
assert.ok(Math.abs(fullWet.dry) < 1e-12 && fullWet.wet === 1);
const midpoint = voiceIsolationMix(50);
assert.ok(midpoint.dry > 0 && midpoint.wet > 0, 'intermediate strength renders both master and isolated audio');
assert.ok(Math.abs(midpoint.dry ** 2 + midpoint.wet ** 2 - 1) < 1e-12, 'dry/wet mix is equal-power');

assert.notEqual(VOICE_ISOLATION_ENGINE_VERSION, 'ffmpeg-afftdn-v2');
const directory = await mkdtemp(join(tmpdir(), 'isolate-voice-'));
try {
  const onsets: number[] = [];
  for (const offset of [0, 0.5]) {
    const input = join(directory, `${offset}.mov`);
    const output = join(directory, `${offset}.m4a`);
    execFileSync(ffmpegBin(), ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=16x16:d=2',
      '-itsoffset', String(offset), '-f', 'lavfi', '-i', 'sine=r=48000:d=1',
      '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', input]);
    await isolateToFile(input, output, 50);
    const raw = execFileSync(ffmpegBin(), ['-loglevel', 'error', '-i', output, '-f', 'f32le', '-']);
    const onset = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4).findIndex(v => Math.abs(v) > 0.02);
    assert.ok(Math.abs(onset - offset * 48000) < 48, String(onset));
    onsets.push(onset);
  }
  console.log('Isolated AAC onset samples', onsets);
  assert.ok(Math.abs(onsets[1] - onsets[0] - 24000) < 48);
} finally {
  await rm(directory, { recursive: true, force: true });
}

console.log('isolate-voice.verify: ok');
