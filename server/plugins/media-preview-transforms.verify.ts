import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ffmpegBin } from '../media-binaries.ts';
import { computePeaks } from './media-preview-transforms.ts';

const sampleRate = 8_000;
const headerSize = 44;

async function writePulseWave(file: string, sampleCount: number, pulses: number[]): Promise<void> {
  const pcmBytes = sampleCount * 2;
  const wave = Buffer.alloc(headerSize + pcmBytes);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20); // PCM
  wave.writeUInt16LE(1, 22); // mono
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(pcmBytes, 40);
  for (const sample of pulses) wave.writeInt16LE(24_576, headerSize + sample * 2);
  await writeFile(file, wave);
}

const ffmpeg = (...args: string[]) => promisify(execFile)(ffmpegBin(), ['-nostdin', '-loglevel', 'error', '-y', ...args]);

/** Seconds at which the waveform shows a pulse, to the 10 ms bin. */
async function pulseTimes(file: string, durationMs: number): Promise<number[]> {
  const { peaks, peaksPerSecond } = await computePeaks(file, durationMs, new AbortController().signal);
  return peaks.flatMap((peak, index) => peak > 0.5 ? [index / peaksPerSecond] : []);
}

const temp = await mkdtemp(join(tmpdir(), 'openchatcut-waveform-verify-'));
try {
  const file = join(temp, 'pulses.wav');
  const signal = new AbortController().signal;
  // 121 seconds exceeds the old point cap. 1,201 seconds triggers downsampling with the new cap.
  for (const [duration, samplesPerBin] of [[121, 80], [1_201, 81]] as const) {
    const sampleCount = duration * sampleRate;
    const pulseSamples = [12_345, Math.floor(sampleCount / 2) + 789, sampleCount - 13];
    await writePulseWave(file, sampleCount, pulseSamples);
    const { peaks, peaksPerSecond } = await computePeaks(file, duration * 1000, signal);
    assert.equal(peaksPerSecond, sampleRate / samplesPerBin);
    assert.equal(peaks.length, Math.ceil(sampleCount / samplesPerBin));
    assert.deepEqual(
      peaks.flatMap((peak, index) => peak > 0.7 ? [index] : []),
      pulseSamples.map((sample) => Math.floor(sample / samplesPerBin)),
    );
  }

  // Containers: a 4 s picture from time 0 plus audio whose timestamps or tracks are not trivial.
  const video = ['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=10:d=4'];
  const early = join(temp, 'early.wav');
  const late = join(temp, 'late.wav');
  await writePulseWave(early, 2 * sampleRate, [0.5 * sampleRate, 1.5 * sampleRate]);
  await writePulseWave(late, 2 * sampleRate, [1.25 * sampleRate]);
  const [lateStart, gap, multiTrack] = ['late-start.mkv', 'gap.mkv', 'multi-track.mkv'].map((name) => join(temp, name));
  await Promise.all([
    ffmpeg(...video, '-itsoffset', '1', '-i', early, '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', lateStart!),
    ffmpeg(...video, '-i', early, '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le',
      '-af', "asetnsamples=800,asetpts='PTS+gte(T,1)/TB'", gap!),
    ffmpeg(...video, '-i', early, '-i', late, '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le',
      '-ac:a:0', '1', '-ac:a:1', '2', multiTrack!),
  ]);
  assert.deepEqual(await pulseTimes(lateStart!, 4_000), [1.5, 2.5], 'audio that starts late keeps its lead-in silence');
  assert.deepEqual(await pulseTimes(gap!, 4_000), [0.5, 2.5], 'a hole in the audio timestamps stays a hole');
  assert.deepEqual(await pulseTimes(multiTrack!, 4_000), [0.5, 1.5], 'the first audio track is drawn, not the one with most channels');
} finally {
  await rm(temp, { recursive: true, force: true });
}

console.log('media-preview-transforms.verify: waveform peak timestamps follow the decoded PCM, source timestamps and first track');
