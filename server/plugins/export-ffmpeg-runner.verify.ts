// End to end with real FFmpeg and the real still renderer, on synthetic media.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PerfMetaRecord } from '../../shared/perf-profiler.ts';
import type { TimelineItem, TimelineState } from '../../src/editor/types.ts';
import { seedKeystore } from '../keystore.ts';
import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { planFfmpegFastExport } from './export-ffmpeg-plan.ts';
import { chunkSegments, runFfmpegFastExport } from './export-ffmpeg-runner.ts';
import { planExport } from './export-plan.ts';
import { disposeSharedStillBrowser, renderExportPlan, setUploadsDirProvider } from './export-rendering.ts';

const exec = promisify(execFile);
const W = 640;
const H = 360;
const directory = await mkdtemp(join(tmpdir(), 'openchatcut-fast-runner-'));
const media = (name: string) => join(directory, name);
const ffmpeg = async (...args: string[]) => (
  await exec(ffmpegBin(), ['-nostdin', '-v', 'error', '-y', ...args], { encoding: 'buffer', maxBuffer: 1 << 30 })
).stdout;
const leftovers = async () => (await readdir(tmpdir())).filter((name) => name.startsWith(`occ-render-${process.pid}-`));

const item = (id: string, src: string, startFrame: number, durationInFrames: number, extra: Partial<TimelineItem> = {}): TimelineItem => ({
  id, name: id, kind: 'video', src: `/media/uploads/${src}`, track: 'V1', startFrame, durationInFrames, srcInFrame: 0, width: W, height: H, ...extra,
});
const timeline = (items: TimelineItem[]): TimelineState => ({
  fps: 30, width: W, height: H, items, trackOrder: ['V2', 'V1', 'A1'],
  tracks: { V1: { kind: 'video' }, V2: { kind: 'video' }, A1: { kind: 'audio' } }, selectedId: null,
});

try {
  process.env.OPENCHATCUT_DISABLE_HARDWARE_ENCODING = '1';
  seedKeystore({ MEDIA_DIR: directory });
  setUploadsDirProvider(() => directory);
  const bt709 = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
  await Promise.all([
    // Every source frame is one flat luma, so an output pixel says which source frame it shows.
    ffmpeg('-f', 'lavfi', '-i', `color=black:s=${W}x${H}:r=30:d=2,format=yuv420p,geq=lum='40+3*N':cb=128:cr=128`,
      '-c:v', 'libx264', '-qp', '4', '-g', '25', ...bt709, media('ramp.mp4')),
    ffmpeg('-f', 'lavfi', '-i', 'color=red:s=64x36', '-frames:v', '1', media('red.png')),
    ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3', media('tone.wav')),
    ffmpeg('-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=30:d=1`, '-vf', 'setsar=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', media('anamorphic.mp4')),
  ]);

  // Full-frame clip, then a half-size clip sliding right for 12 frames, a still on top across the cut,
  // and a tone under the first 20 frames only.
  const slide = Array.from({ length: 13 }, (_, index) => ({ frame: 5 + index, value: index }));
  const state = timeline([
    item('full', 'ramp.mp4', 0, 20, { srcInFrame: 5 }),
    item('small', 'ramp.mp4', 20, 25, { srcInFrame: 30, transform: { scale: 0.5 }, keyframes: { x: slide } }),
    item('badge', 'red.png', 10, 20, { kind: 'image', track: 'V2', transform: { scale: 0.25, x: 37.5, y: -37.5 } }),
    item('tone', 'tone.wav', 0, 20, { kind: 'audio', track: 'A1', volume: 0.5 }),
  ]);
  const plan = planExport({ state, fps: 60 });
  const fast = planFfmpegFastExport(plan);
  assert.ok(fast.eligible, fast.eligible ? '' : fast.reason);
  assert.ok(chunkSegments(fast).length > 1, 'the fixture must exercise the stream-copy join');
  const output = media('out.mp4');
  const progress: number[] = [];
  await runFfmpegFastExport({ plan: fast, state, output, encoder: 'libx264', onProgress: (value) => progress.push(value) });

  const probe = async (file: string) => JSON.parse((await exec(ffprobeBin(), [
    '-v', 'error', '-count_packets', '-show_streams', '-show_format', '-of', 'json', file,
  ])).stdout) as { streams: Array<Record<string, string | number>>; format: { duration: string } };
  const { streams, format } = await probe(output);
  const video = streams.find((stream) => stream.codec_type === 'video')!;
  const audio = streams.find((stream) => stream.codec_type === 'audio')!;
  assert.deepEqual(
    [video.codec_name, video.width, video.height, video.r_frame_rate, video.avg_frame_rate, Number(video.nb_read_packets), video.color_space, video.color_range],
    ['h264', W, H, '60/1', '60/1', 90, 'bt709', 'tv'],
  );
  assert.equal(audio.codec_name, 'aac');
  assert.ok(Math.abs(Number(format.duration) - 1.5) < 0.03, `duration ${format.duration}`);
  assert.ok(Math.abs(Number(audio.duration) - Number(video.duration)) < 0.03, 'audio and video end together');
  assert.equal(progress.at(-1), 1);
  assert.ok(progress.every((value, index) => index === 0 || value >= progress[index - 1]!), 'progress only grows');
  const pts = (await exec(ffprobeBin(), ['-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', output])).stdout
    .split(/\r?\n/).filter((line) => line.trim()).map((line) => Number.parseFloat(line));
  assert.equal(pts.length, 90);
  pts.forEach((time, index) => assert.ok(Math.abs(time - index / 60) < 0.002, `frame ${index} is at ${time}s`));

  const yuv = await ffmpeg('-i', output, '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-');
  assert.equal(yuv.length, 90 * W * H * 3);
  const pixel = (frame: number, x: number, y: number) => [0, 1, 2].map((plane) => yuv[(frame * 3 + plane) * W * H + y * W + x]!);
  for (let frame = 0; frame < 90; frame += 1) {
    const local = Math.floor(frame / 2);
    const source = local < 20 ? 5 + local : 30 + local - 20;
    const [luma] = pixel(frame, W / 2, H / 2);
    assert.ok(Math.abs(luma! - (40 + 3 * source)) <= 1, `output frame ${frame} shows luma ${luma}, wanted source frame ${source}`);
    const badge = pixel(frame, W - 40, 20);
    assert.equal(badge[2]! > 200, local >= 10 && local < 30, `still visibility at output frame ${frame}: ${badge}`);
  }
  // The small clip ends 12% further right than it started, and the canvas around it is the editor's dark grid.
  assert.ok(pixel(45, 165, H / 2)[0]! > 100 && pixel(88, 165, H / 2)[0]! < 60);
  assert.ok(pixel(45, 495, H / 2)[0]! < 60 && pixel(88, 495, H / 2)[0]! > 100);
  assert.ok([40, 47].some((luma) => Math.abs(pixel(88, 10, H - 10)[0]! - luma) <= 2), `uncovered canvas ${pixel(88, 10, H - 10)}`);

  const pcm = await ffmpeg('-i', output, '-map', '0:a', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-');
  const samples = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
  const rms = (from: number, to: number) => {
    const part = samples.subarray(Math.round(from * 48_000), Math.round(to * 48_000));
    return Math.sqrt(part.reduce((sum, value) => sum + value * value, 0) / part.length);
  };
  // lavfi's sine peaks at 1/8; half volume makes its RMS 0.0442.
  assert.ok(Math.abs(rms(0.1, 0.6) - 0.0442) < 0.004, `tone RMS ${rms(0.1, 0.6)}`);
  assert.ok(rms(0.72, 1.4) < 0.001, 'silence after the tone clip ends');
  assert.deepEqual(await leftovers(), [], 'the work directory is removed');

  // The other MP4 codecs keep every frame through the stream-copy join, and HEVC keeps the tag phones need.
  await Promise.all(([['libx265', 'hevc', 'hvc1'], ['libaom-av1', 'av1', 'av01']] as const).map(async ([encoder, name, tag]) => {
    const file = media(`${encoder}.mp4`);
    const outcome = await runFfmpegFastExport({ plan: fast, state, output: file, encoder });
    assert.equal(outcome.encoder.id, encoder);
    const stream = (await probe(file)).streams.find(({ codec_type }) => codec_type === 'video')!;
    assert.deepEqual([stream.codec_name, stream.codec_tag_string, Number(stream.nb_read_packets), stream.color_space], [name, tag, 90, 'bt709']);
    const picture = await ffmpeg('-i', file, '-vf', `crop=2:2:${W / 2}:${H / 2}`, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-');
    assert.equal(picture.length, 90 * 6, `${encoder} decodes every frame`);
    // libaom smooths a lone frame at a cut now and then; a picture one frame out of sync would miss on half of them.
    const misses = Array.from({ length: 90 }, (_, frame) => {
      const local = Math.floor(frame / 2);
      return Math.abs(picture[frame * 6]! - (40 + 3 * (local < 20 ? 5 + local : 30 + local - 20)));
    }).filter((difference) => difference > 1);
    assert.ok(misses.length <= 5 && misses.every((difference) => difference <= 3), `${encoder} luma misses: ${misses}`);
  }));

  // Cancelling stops the work, reports the abort and leaves nothing behind.
  const controller = new AbortController();
  await assert.rejects(runFfmpegFastExport({
    plan: fast, state, output: media('cancelled.mp4'), encoder: 'libx264', signal: controller.signal,
    renderStills: async () => { controller.abort(); return []; },
  }));
  assert.equal(existsSync(media('cancelled.mp4')), false);
  assert.deepEqual(await leftovers(), []);

  // Through the real export entry point: a source only the runner can refuse still exports, with Remotion.
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    const fallback = media('fallback.mp4');
    const jobMeta: PerfMetaRecord = {};
    await renderExportPlan(planExport({ state: timeline([item('wide', 'anamorphic.mp4', 0, 6)]) }), fallback, () => undefined, undefined, jobMeta);
    assert.equal(jobMeta.route, 'remotion', 'the profiler names the route that finished');
    assert.ok(warnings.some((line) => /rendering with Remotion instead: non-square pixels/.test(line)), warnings.join('\n'));
    assert.ok((await probe(fallback)).streams.some((stream) => stream.codec_type === 'video'));
    warnings.length = 0;
    const direct = media('direct.mp4');
    await renderExportPlan(planExport({ state: timeline([item('full', 'ramp.mp4', 0, 30)]), fps: 60 }), direct, () => undefined, undefined, jobMeta);
    assert.deepEqual([jobMeta.route, jobMeta.encoder], ['ffmpeg-fastpath', 'libx264']);
    assert.deepEqual(warnings.filter((line) => /fast FFmpeg/.test(line)), []);
    const directVideo = (await probe(direct)).streams.find((stream) => stream.codec_type === 'video')!;
    assert.deepEqual([directVideo.r_frame_rate, Number(directVideo.nb_read_packets)], ['60/1', 60], 'already at the target rate, no retime pass');
  } finally {
    console.warn = warn;
  }
} finally {
  await disposeSharedStillBrowser?.();
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log('export-ffmpeg-runner.verify: frames, stills, join, audio, cancel and Remotion fallback OK');
process.exit(0);
