// End to end with real FFmpeg and Chromium: moving graphics over a video, through the fast path and,
// for comparison, through a full browser render.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { TimelineItem, TimelineState } from '../../src/editor/types.ts';
import type { GraphicInstance } from '../../src/graphic-host/types.ts';
import { seedKeystore } from '../keystore.ts';
import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { planFfmpegFastExport } from './export-ffmpeg-plan.ts';
import { chunkSegments, runFfmpegFastExport } from './export-ffmpeg-runner.ts';
import { planExport, type ExportRequest } from './export-plan.ts';
import { disposeSharedStillBrowser, renderExportPlan, setUploadsDirProvider } from './export-rendering.ts';

const exec = promisify(execFile);
const CANVAS = { width: 320, height: 180 };
/** The export is rendered at twice the canvas, as 4K is from an HD timeline. */
const SCALE = 2;
const W = CANVAS.width * SCALE;
const H = CANVAS.height * SCALE;
const FRAMES = 630;
/** Straddles output frame 1200, where the first 20 second chunk ends. */
const BOX = { start: 590, length: 20 };
/** A piece from the middle of a split graphic. */
const PIECE = { start: 100, length: 15, offset: 10 };
const directory = await mkdtemp(join(tmpdir(), 'openchatcut-fast-overlay-'));
const media = (name: string) => join(directory, name);
const ffmpeg = async (...args: string[]) => (
  await exec(ffmpegBin(), ['-nostdin', '-v', 'error', '-y', ...args], { encoding: 'buffer', maxBuffer: 1 << 30 })
).stdout;
const leftovers = async () => (await readdir(tmpdir())).filter((name) => name.startsWith(`occ-render-${process.pid}-`));

const base = { name: 'x', srcInFrame: 0, ...CANVAS };
const video: TimelineItem = { ...base, id: 'video', kind: 'video', src: '/media/uploads/gray.mp4', track: 'V1', startFrame: 0, durationInFrames: FRAMES };
const graphicOf = (css: string, animations: GraphicInstance['definition']['animations']): GraphicInstance => ({
  definition: {
    version: 1, html: '<div class="box" data-part="box"></div>', css: `.box { position: absolute; ${css} }`,
    propSchema: {}, props: {}, animations,
  },
});
// Ten canvas pixels per frame, so the left edge names the frame. The last frame before the end is fully drawn.
const slide = (top: number, background: string) => graphicOf(
  `left: 0; top: ${top}px; width: 20px; height: 40px; background: ${background}`,
  [{ id: 'slide', target: 'box', at: 0, duration: 1000, props: { x: [0, 300] } }],
);
const box: TimelineItem = { ...base, id: 'box', kind: 'motion-graphic', track: 'V2', startFrame: BOX.start, durationInFrames: BOX.length, graphic: slide(20, '#ff0000') };
const piece: TimelineItem = {
  ...base, id: 'piece', kind: 'motion-graphic', track: 'V2', startFrame: PIECE.start, durationInFrames: PIECE.length,
  srcInFrame: PIECE.offset, designDurationInFrames: 60, graphic: slide(120, '#0000ff'),
};
// Chromium stores a fully opaque frame without alpha, so the sequence changes pixel format as this turns on and off.
const FLASH = { start: 300, length: 9 };
const flash: TimelineItem = {
  ...base, id: 'flash', kind: 'motion-graphic', track: 'V3', startFrame: FLASH.start, durationInFrames: FLASH.length,
  // Gone on local frames 3 to 5 (100 to 167 ms); both changes fall between two frames.
  graphic: graphicOf('inset: 0; background: #ff0000', [
    { id: 'off', target: 'box', at: 80, duration: 10, props: { opacity: [1, 0] } },
    { id: 'on', target: 'box', at: 180, duration: 10, props: { opacity: [0, 1] } },
  ]),
};
const timeline = (items: TimelineItem[]): TimelineState => ({
  fps: 30, ...CANVAS, items, trackOrder: ['V3', 'V2', 'V1'],
  tracks: { V1: { kind: 'video' }, V2: { kind: 'video' }, V3: { kind: 'video' } }, selectedId: null,
});
const scaled = (request: ExportRequest) => ({ ...planExport(request), scale: SCALE });

/** Selected output frames as planar 4:4:4. */
async function framesOf(file: string, from: number, to: number): Promise<{ count: number; pixel: (frame: number, x: number, y: number) => number[]; raw: Buffer }> {
  const raw = await ffmpeg('-i', file, '-vf', `trim=start_frame=${from}:end_frame=${to}`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-');
  return {
    raw,
    count: raw.length / (W * H * 3),
    pixel: (frame, x, y) => [0, 1, 2].map((plane) => raw[((frame - from) * 3 + plane) * W * H + y * W + x]!),
  };
}

try {
  process.env.OPENCHATCUT_DISABLE_HARDWARE_ENCODING = '1';
  seedKeystore({ MEDIA_DIR: directory });
  setUploadsDirProvider(() => directory);
  await ffmpeg('-f', 'lavfi', '-i', `color=gray:s=${CANVAS.width}x${CANVAS.height}:r=30:d=${FRAMES / 30},format=yuv420p`, '-c:v', 'libx264', '-qp', '4',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', media('gray.mp4'));

  const state = timeline([video, box, piece, flash]);
  const plan = scaled({ state, fps: 60 });
  const fast = planFfmpegFastExport(plan);
  assert.ok(fast.eligible, fast.eligible ? '' : fast.reason);
  assert.equal(fast.overlayFrames.length, BOX.length + PIECE.length + FLASH.length);
  assert.equal(chunkSegments(fast).length, 2, 'the overlay must cross a chunk boundary');

  // Through the real export entry point, which would hide a failure behind its Remotion fallback.
  const output = media('out.mp4');
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  await renderExportPlan(plan, output, async () => undefined).finally(() => { console.warn = warn; });
  assert.deepEqual(warnings.filter((line) => /fast FFmpeg/.test(line)), []);
  assert.deepEqual(await leftovers(), [], 'the rendered frames are removed');

  const { streams, format } = JSON.parse((await exec(ffprobeBin(), [
    '-v', 'error', '-count_packets', '-show_streams', '-show_format', '-of', 'json', output,
  ])).stdout) as { streams: Array<Record<string, string | number>>; format: { duration: string } };
  const picture = streams.find((stream) => stream.codec_type === 'video')!;
  assert.deepEqual([picture.width, picture.height, picture.r_frame_rate, Number(picture.nb_read_packets)], [W, H, '60/1', FRAMES * 2]);
  assert.ok(Math.abs(Number(format.duration) - FRAMES / 30) < 0.05, `duration ${format.duration}`);

  /** On every output frame around a graphic, its left edge is where that timeline frame puts it, or it is absent. */
  const assertTrack = async (name: string, start: number, length: number, offset: number, y: number, plane: number) => {
    const from = (start - 3) * 2;
    const to = (start + length + 3) * 2;
    const { count, pixel } = await framesOf(output, from, to);
    assert.equal(count, to - from);
    for (let frame = from; frame < to; frame += 1) {
      const local = Math.floor(frame / 2) - start;
      const row = Array.from({ length: W }, (_, x) => pixel(frame, x, y)[plane]! > 180);
      const label = `${name} at output frame ${frame}`;
      if (local < 0 || local >= length) {
        assert.equal(row.includes(true), false, `${label} should be gone`);
        continue;
      }
      const left = (local + offset) * 10 * SCALE;
      assert.ok(Math.abs(row.indexOf(true) - left) <= 1, `${label} starts at ${row.indexOf(true)}, wanted ${left}`);
      assert.ok(Math.abs(row.filter(Boolean).length - 20 * SCALE) <= 2, `${label} is ${row.filter(Boolean).length} wide`);
      assert.ok(Math.abs(pixel(frame, W - 4, 4)[0]! - 126) <= 2, `${label}: the video around it is untouched, got ${pixel(frame, W - 4, 4)}`);
    }
  };
  await assertTrack('graphic', BOX.start, BOX.length, 0, 40 * SCALE, 2);
  await assertTrack('split graphic', PIECE.start, PIECE.length, PIECE.offset, 140 * SCALE, 1);

  const flashes = await framesOf(output, (FLASH.start - 1) * 2, (FLASH.start + FLASH.length + 1) * 2);
  for (let frame = (FLASH.start - 1) * 2; frame < (FLASH.start + FLASH.length + 1) * 2; frame += 1) {
    const local = Math.floor(frame / 2) - FLASH.start;
    const red = local >= 0 && local < FLASH.length && Math.floor(local / 3) !== 1;
    assert.equal(flashes.pixel(frame, W / 2, H / 2)[2]! > 180, red, `opaque flash at output frame ${frame}`);
  }

  // The same picture as a full browser render, for everything the clip wrapper and the text layer animate.
  const short = 12;
  const styled = timeline([
    { ...video, durationInFrames: 120 },
    {
      ...box, startFrame: 5, durationInFrames: short, fadeInFrames: 6, transform: { rotation: 20, scale: 1.5, x: 10, opacity: 0.8 },
      keyframes: { y: [{ frame: 0, value: 0 }, { frame: short, value: 30 }] },
    },
    {
      ...base, id: 'title', kind: 'text', track: 'V3', startFrame: 8, durationInFrames: short,
      props: { text: 'Two words', fontSize: 30, reveal: 'words', revealDurationFrames: 8 }, fadeOutFrames: 4,
    },
  ]);
  const compared = scaled({ state: styled, startFrame: 2, endFrameExclusive: 110 });
  const styledFast = planFfmpegFastExport(compared);
  assert.ok(styledFast.eligible && styledFast.overlayFrames.length === short * 2, 'both clips are overlays');
  await runFfmpegFastExport({ plan: styledFast, state: styled, output: media('fast.mp4'), encoder: 'libx264' });
  process.env.OPENCHATCUT_DISABLE_FFMPEG_FAST_EXPORT = '1';
  await renderExportPlan(compared, media('browser.mp4'), async () => undefined);
  delete process.env.OPENCHATCUT_DISABLE_FFMPEG_FAST_EXPORT;
  const [fastFrames, browserFrames] = [await framesOf(media('fast.mp4'), 0, 24), await framesOf(media('browser.mp4'), 0, 24)];
  assert.deepEqual([fastFrames.count, browserFrames.count], [24, 24]);
  const plane = W * H;
  for (let frame = 0; frame < 24; frame += 1) {
    const luma = (raw: Buffer) => raw.subarray(frame * 3 * plane, (frame * 3 + 1) * plane);
    const [a, b] = [luma(fastFrames.raw), luma(browserFrames.raw)];
    let off = 0;
    for (let index = 0; index < plane; index += 1) if (Math.abs(a[index]! - b[index]!) > 24) off += 1;
    assert.ok(off / plane < 0.002, `frame ${frame}: ${off} pixels differ from the browser render`);
  }

  // Cancelling while Chromium is still drawing leaves nothing behind.
  const controller = new AbortController();
  await assert.rejects(runFfmpegFastExport({
    plan: fast, state, output: media('cancelled.mp4'), encoder: 'libx264', signal: controller.signal, onProgress: () => controller.abort(),
  }));
  assert.equal(existsSync(media('cancelled.mp4')), false);
  assert.deepEqual(await leftovers(), []);
} finally {
  await disposeSharedStillBrowser?.();
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log('export-ffmpeg-overlay.verify: frame-exact overlays, chunk boundary, re-timing, browser parity and cleanup OK');
process.exit(0);
