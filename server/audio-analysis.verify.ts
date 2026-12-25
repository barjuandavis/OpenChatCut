import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureLoudnessFile, parseEbur128Output } from './audio-analysis.ts';
import { ffmpegBin } from './media-binaries.ts';
import { execLoudnessToolWithDeps, sliceWaveformWindow } from '../src/agent/tools/loudness-tools.ts';
import { detectSilenceSpansFromWaveform, execSilenceToolWithDeps } from '../src/agent/tools/silence-tools.ts';
import type { AgentContext } from '../src/agent/context.ts';
import type { TimelineItem } from '../src/editor/types.ts';

// 1. parseEbur128Output parses frame M/S peaks and Summary block
const sampleStderr = [
  '[Parsed_ebur128_0 @ 0x1] t: 0.4   TARGET:-23 LUFS    M: -21.8 S:-120.7     I: -21.8 LUFS       LRA:   0.0 LU  FTPK: -18.1 dBFS  TPK: -18.1 dBFS',
  '[Parsed_ebur128_0 @ 0x1] t: 3.0   TARGET:-23 LUFS    M: -14.2 S: -15.6     I: -16.4 LUFS       LRA:   5.2 LU  FTPK: -2.3 dBFS  TPK: -1.1 dBFS',
  '[Parsed_ebur128_0 @ 0x1] Summary:',
  '',
  '  Integrated loudness:',
  '    I:         -16.4 LUFS',
  '    Threshold: -26.5 LUFS',
  '',
  '  Loudness range:',
  '    LRA:         5.2 LU',
  '    Threshold: -36.5 LUFS',
  '    LRA low:   -19.1 LUFS',
  '    LRA high:  -13.9 LUFS',
  '',
  '  True peak:',
  '    Peak:       -1.1 dBFS',
].join('\n');

const parsed = parseEbur128Output(sampleStderr);
assert.equal(parsed.integratedLufs, -16.4);
assert.equal(parsed.thresholdLufs, -26.5);
assert.equal(parsed.lraLu, 5.2);
assert.equal(parsed.lraLowLufs, -19.1);
assert.equal(parsed.lraHighLufs, -13.9);
assert.equal(parsed.truePeakDbtp, -1.1);
assert.equal(parsed.momentaryMaxLufs, -14.2);
assert.equal(parsed.shortTermMaxLufs, -15.6);

// 2. sliceWaveformWindow slices and max-pools without losing peaks
const peaks = Array.from({ length: 1000 }, (_, i) => (i === 250 ? 0.9 : 0.1));
const sliced = sliceWaveformWindow(
  { peaks, peaksPerSecond: 100, durationMs: 10_000 },
  { startSec: 2, endSec: 4, maxBins: 20 },
);
assert.equal(sliced.startSec, 2);
assert.equal(sliced.endSec, 4);
assert.equal(sliced.totalBins, 20);
assert.equal(sliced.peakMax, 0.9);
assert.ok(sliced.peaks.includes(0.9), 'max-pooling must preserve transient peak');

// 3. get_audio_waveform and measure_loudness work for both audio and video clips
const items: TimelineItem[] = [
  {
    id: 'vid-1',
    kind: 'video',
    name: 'talk.mp4',
    track: 'video',
    startFrame: 0,
    durationInFrames: 150,
    srcInFrame: 30,
    src: '/media/uploads/talk.mp4',
  } as TimelineItem,
  {
    id: 'aud-1',
    kind: 'audio',
    name: 'bgm.mp3',
    track: 'audio',
    startFrame: 0,
    durationInFrames: 150,
    src: '/media/uploads/bgm.mp3',
  } as TimelineItem,
];

const mockCtx = {
  getState: () => ({ fps: 30, items }),
  getDoc: () => ({ activeTimelineId: 'tl-1', assets: [] }),
  commands: { batch: () => {}, setItemVolume: () => {} },
} as unknown as AgentContext;

const loudnessCalls: Array<{ src: string; startSec?: number; durationSec?: number }> = [];
const measureRes = await execLoudnessToolWithDeps('measure_loudness', {}, mockCtx, {
  measureLoudness: async (src, opts) => {
    loudnessCalls.push({ src, ...opts });
    return {
      hasAudio: true,
      durationMs: 10_000,
      integratedLufs: -16.4,
      thresholdLufs: -26.5,
      lraLu: 5.2,
      lraLowLufs: -19.1,
      lraHighLufs: -13.9,
      truePeakDbtp: -1.1,
      momentaryMaxLufs: -14.2,
      shortTermMaxLufs: -15.6,
    };
  },
}) as { ok: boolean; measurements: Array<{ itemId: string; kind: string; integratedLufs: number }> };

assert.equal(measureRes.ok, true);
assert.equal(measureRes.measurements.length, 2);
assert.deepEqual(measureRes.measurements.map((m) => m.kind), ['video', 'audio']);
assert.equal(loudnessCalls[0]?.startSec, 1);
assert.equal(loudnessCalls[0]?.durationSec, 5);

const wfRes = await execLoudnessToolWithDeps('get_audio_waveform', { itemId: 'vid-1', maxBins: 25 }, mockCtx, {
  loadWaveform: async () => ({ peaks, peaksPerSecond: 100, durationMs: 10_000 }),
}) as { ok: boolean; itemId: string; startSec: number; endSec: number; totalBins: number };
assert.equal(wfRes.ok, true);
assert.equal(wfRes.itemId, 'vid-1');
assert.equal(wfRes.startSec, 1);
assert.equal(wfRes.endSec, 6);
assert.equal(wfRes.totalBins, 25);

// 4. detect_silence and remove_silence({ dryRun: true }) work ungated when VAD is off
const speechWithSilence = [
  ...Array.from({ length: 100 }, () => 0.5),   // 0..1s speech
  ...Array.from({ length: 150 }, () => 0.001), // 1..2.5s silence
  ...Array.from({ length: 150 }, () => 0.5),   // 2.5..4s speech
];
const spans = detectSilenceSpansFromWaveform({
  peaks: speechWithSilence,
  peaksPerSecond: 100,
  durationMs: 4000,
});
assert.equal(spans.length, 1);
assert.ok(spans[0]!.startMs >= 1000 && spans[0]!.endMs <= 2500);

const detectRes = await execSilenceToolWithDeps('detect_silence', { itemId: 'aud-1' }, mockCtx, {
  loadWaveform: async () => ({ peaks: speechWithSilence, peaksPerSecond: 100, durationMs: 4000 }),
}) as { ok: boolean; results: Array<{ itemId: string; spans: unknown[] }> };
assert.equal(detectRes.ok, true);
assert.equal(detectRes.results.length, 1);
assert.equal(detectRes.results[0]!.spans.length, 1);

const dryRunRes = await execSilenceToolWithDeps('remove_silence', { itemId: 'aud-1', dryRun: true }, mockCtx, {
  loadWaveform: async () => ({ peaks: speechWithSilence, peaksPerSecond: 100, durationMs: 4000 }),
}) as { ok: boolean; dryRun: boolean; mode: string; wouldEdit: Array<{ itemId: string; cuts: unknown[] }> };
assert.equal(dryRunRes.ok, true);
assert.equal(dryRunRes.dryRun, true);
assert.equal(dryRunRes.mode, 'waveform_envelope');
assert.equal(dryRunRes.wouldEdit.length, 1);

// 5. Real FFmpeg: a 1 kHz stereo sine at -23 dBFS reads -23 LUFS (EBU Tech 3341) from audio and video files
const dir = mkdtempSync(join(tmpdir(), 'occ-loudness-'));
try {
  const fixture = (name: string, ...args: string[]): string => {
    const file = join(dir, name);
    const made = spawnSync(ffmpegBin(), ['-nostdin', '-v', 'error', ...args, file], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    return file;
  };
  const sine = '0.070795*sin(2*PI*1000*t)';
  const tone = ['-f', 'lavfi', '-i', `aevalsrc='${sine}|${sine}':s=48000:d=4`];
  const picture = ['-f', 'lavfi', '-i', 'color=s=64x64:r=10:d=4'];
  const wav = fixture('tone.wav', ...tone);
  for (const file of [wav, fixture('tone.mp4', ...picture, ...tone, '-c:a', 'aac')]) {
    const measured = await measureLoudnessFile(file);
    for (const key of ['integratedLufs', 'momentaryMaxLufs', 'shortTermMaxLufs'] as const) {
      assert.ok(Math.abs(measured[key]! + 23) <= 0.2, `${file} ${key}: ${measured[key]}`);
    }
    assert.ok(Math.abs(measured.truePeakDbtp! + 23) <= 1.5, `${file} true peak: ${measured.truePeakDbtp}`);
    assert.ok(measured.lraLu! <= 0.2);
  }
  assert.equal((await measureLoudnessFile(fixture('mute.mp4', ...picture))).hasAudio, false);

  // Unmeasurable windows report null, never FFmpeg's -70 / 0 LUFS placeholders
  const tooShort = await measureLoudnessFile(wav, { durationSec: 0.2 });
  assert.equal(tooShort.integratedLufs, null);
  assert.equal(tooShort.thresholdLufs, null);
  assert.ok(tooShort.truePeakDbtp !== null, 'true peak is still measurable');
  const underRangeWindow = await measureLoudnessFile(wav, { durationSec: 2 });
  assert.equal(underRangeWindow.integratedLufs, -23);
  assert.deepEqual([underRangeWindow.lraLu, underRangeWindow.lraLowLufs, underRangeWindow.lraHighLufs], [null, null, null]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('audio-analysis verify: all assertions passed');
