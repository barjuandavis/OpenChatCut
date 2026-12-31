import assert from 'node:assert/strict';
import {
  h264EncoderAttempts,
  h264EncoderFallbackReason,
  h264EncoderProfile,
  h264EncodingArgs,
  h264FilterChain,
  h264GlobalArgs,
  h264HardwareCandidates,
  h264ProbeArgs,
  hwDecodeArgs,
  isHardwareH264Encoder,
  resolveH264TargetBitrate,
  resolveVaapiDevice,
  selectWorkingH264Encoder,
  shouldFallbackH264Encoder,
  forcedKeyframeArgs,
} from './media-acceleration.ts';
import { ALL_VIDEO_ENCODERS, codecOfEncoder, HARDWARE_FRAME_LIMITS, hardwareFrameBlocker, type VideoEncoderId } from '../src/export/videoEncoders.ts';
import { ffmpegThreadArgs } from './media-process.ts';

assert.deepEqual(h264HardwareCandidates('darwin'), ['h264_videotoolbox']);
assert.deepEqual(h264HardwareCandidates('win32'), ['h264_nvenc', 'h264_qsv', 'h264_amf']);
assert.deepEqual(h264HardwareCandidates('linux'), ['h264_nvenc', 'h264_qsv', 'h264_vaapi']);
assert.equal(isHardwareH264Encoder('h264_videotoolbox'), true);
assert.equal(isHardwareH264Encoder('libx264'), false);
assert.equal(isHardwareH264Encoder('h264_vaapi'), true);
assert.deepEqual(h264EncoderAttempts('h264_nvenc'), ['h264_nvenc', 'libx264']);
assert.deepEqual(h264EncoderAttempts('libx264'), ['libx264']);
assert.deepEqual(hwDecodeArgs('libx264'), [], 'software encoding must keep decoded frames in system memory');

assert.equal(
  h264EncoderFallbackReason('h264_nvenc', new Error('/private/path: No NVENC capable devices found')),
  'h264_nvenc: device-unavailable',
);
assert.equal(
  shouldFallbackH264Encoder('h264_nvenc', new Error('No NVENC capable devices found')),
  true,
);
assert.equal(shouldFallbackH264Encoder('h264_nvenc', new Error('asset returned HTTP 404')), false);
assert.equal(shouldFallbackH264Encoder('h264_nvenc', new DOMException('cancelled', 'AbortError')), false);
assert.equal(resolveVaapiDevice('/dev/dri/renderD129'), '/dev/dri/renderD129');
assert.equal(resolveVaapiDevice('../../tmp/fake-device'), '/dev/dri/renderD128');
assert.deepEqual(h264GlobalArgs('h264_vaapi', '/dev/dri/renderD130'), [
  '-vaapi_device', '/dev/dri/renderD130',
]);
assert.equal(
  h264FilterChain('h264_vaapi', ['fps=30']),
  'fps=30,format=nv12,hwupload',
);
const vaapiProbe = h264ProbeArgs('h264_vaapi', '/dev/dri/renderD130');
assert.equal(vaapiProbe[vaapiProbe.indexOf('-f') + 1], 'rawvideo');
assert.equal(vaapiProbe[vaapiProbe.indexOf('-i') + 1], 'pipe:0');
assert.equal(vaapiProbe[vaapiProbe.indexOf('-frames:v') + 1], '1');
assert.ok(vaapiProbe.indexOf('-vaapi_device') < vaapiProbe.indexOf('-i'));
assert.equal(vaapiProbe[vaapiProbe.indexOf('-c:v') + 1], 'h264_vaapi');

const probeAttempts: VideoEncoderId[] = [];
const selected = await selectWorkingH264Encoder(
  h264HardwareCandidates('linux'),
  async (encoder) => {
    probeAttempts.push(encoder);
    return encoder === 'h264_qsv';
  },
);
assert.equal(selected, 'h264_qsv');
assert.deepEqual(probeAttempts, ['h264_nvenc', 'h264_qsv']);
assert.equal(
  await selectWorkingH264Encoder(['h264_nvenc', 'h264_qsv'], async () => false),
  'libx264',
);
assert.deepEqual(h264EncoderProfile('h264_qsv'), {
  id: 'h264_qsv',
  label: 'Intel Quick Sync Video',
  hardware: true,
  transport: 'server',
});

assert.deepEqual(h264EncodingArgs({ encoder: 'libx264' }), [
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...ffmpegThreadArgs(),
  '-preset', 'medium', '-crf', '18',
]);
assert.deepEqual(h264EncodingArgs({ encoder: 'h264_qsv', targetBitrate: 8_000_000 }), [
  '-c:v', 'h264_qsv', '-pix_fmt', 'nv12', '-b:v', '8000000',
]);
assert.deepEqual(h264EncodingArgs({
  encoder: 'h264_videotoolbox',
  targetBitrate: 8_000_000,
  maxBitrate: 8_000_000,
  bufferSize: 16_000_000,
}), [
  '-c:v', 'h264_videotoolbox', '-pix_fmt', 'yuv420p',
  '-b:v', '8000000', '-maxrate', '8000000', '-bufsize', '16000000',
]);
assert.deepEqual(h264EncodingArgs({
  encoder: 'h264_vaapi',
  targetBitrate: 8_000_000,
}), [
  '-c:v', 'h264_vaapi', '-pix_fmt', 'vaapi', '-b:v', '8000000',
]);
assert.deepEqual(h264EncodingArgs({
  encoder: 'h264_nvenc',
  targetBitrate: 8_000_000,
  hardwareQuality: 23,
  qualityMode: 'cqp',
}), [
  '-c:v', 'h264_nvenc', '-pix_fmt', 'yuv420p',
  '-rc_mode', 'CQP', '-global_quality', '23',
]);
assert.deepEqual(h264EncodingArgs({
  encoder: 'h264_nvenc',
  targetBitrate: 8_000_000,
  hardwareQuality: 23,
  qualityMode: 'legacy-qp',
}), [
  '-c:v', 'h264_nvenc', '-pix_fmt', 'yuv420p',
  '-rc', 'constqp', '-qp', '23',
]);
assert.equal(resolveH264TargetBitrate({ width: 854, height: 480, fps: 30 }), 4_000_000);
assert.equal(resolveH264TargetBitrate({ width: 1920, height: 1080, fps: 30 }), 10_000_000);
assert.equal(resolveH264TargetBitrate({ width: 1920, height: 1080, fps: 60 }), 20_000_000);
assert.equal(resolveH264TargetBitrate({ width: 3840, height: 2160, fps: 60 }), 60_000_000);

// H.265 and AV1 share the H.264 probing, fallback and argument helpers.
assert.deepEqual(h264HardwareCandidates('win32', 'h265'), ['hevc_nvenc', 'hevc_qsv', 'hevc_amf']);
assert.deepEqual(h264HardwareCandidates('win32', 'av1'), ['av1_nvenc', 'av1_qsv', 'av1_amf']);
assert.deepEqual(h264HardwareCandidates('darwin', 'h265'), ['hevc_videotoolbox']);
assert.deepEqual(h264HardwareCandidates('darwin', 'av1'), [], 'Apple has no AV1 encoder');
assert.equal(await selectWorkingH264Encoder(h264HardwareCandidates('win32', 'av1'), async (encoder) => encoder === 'av1_amf', 'av1'), 'av1_amf');
assert.equal(await selectWorkingH264Encoder(h264HardwareCandidates('win32', 'av1'), async () => false, 'av1'), 'libaom-av1');
assert.equal(await selectWorkingH264Encoder([], async () => false, 'h265'), 'libx265');
assert.deepEqual(h264EncoderAttempts('hevc_amf'), ['hevc_amf', 'libx265']);
assert.deepEqual(h264EncoderAttempts('av1_amf'), ['av1_amf', 'libaom-av1']);
assert.deepEqual(h264EncoderAttempts('libaom-av1'), ['libaom-av1']);
assert.equal(shouldFallbackH264Encoder('av1_amf', new Error('[av1_amf @ 0] encoder->Init() failed with error 5')), true);
assert.deepEqual(h264EncoderProfile('av1_amf'), { id: 'av1_amf', label: 'AMD AMF', hardware: true, transport: 'server' });
assert.equal(h264EncoderProfile('libaom-av1').label, 'Software (libaom-av1)');
assert.deepEqual(hwDecodeArgs('hevc_amf'), ['-hwaccel', 'd3d11va']);
assert.deepEqual(hwDecodeArgs('libaom-av1'), []);

// AMF refuses HEVC and AV1 at the 160x160 the H.264 probe uses (RX 9060 XT), hiding a working GPU.
const probeSize = (encoder: VideoEncoderId) => { const args = h264ProbeArgs(encoder); return args[args.indexOf('-video_size') + 1]; };
assert.equal(probeSize('h264_amf'), '160x160');
assert.equal(probeSize('hevc_amf'), '640x360');
assert.equal(probeSize('av1_amf'), '640x360');

assert.deepEqual(h264EncodingArgs({ encoder: 'hevc_amf', targetBitrate: 8_000_000 }), [
  '-c:v', 'hevc_amf', '-pix_fmt', 'nv12', '-tag:v', 'hvc1', '-quality', 'balanced', '-b:v', '8000000',
]);
assert.deepEqual(h264EncodingArgs({ encoder: 'av1_amf', targetBitrate: 8_000_000 }), [
  '-c:v', 'av1_amf', '-pix_fmt', 'nv12', '-quality', 'balanced', '-b:v', '8000000',
]);
assert.deepEqual(h264EncodingArgs({ encoder: 'libx265' }), [
  '-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-preset', 'medium', '-x265-params', 'log-level=error', '-crf', '23',
]);
assert.deepEqual(h264EncodingArgs({ encoder: 'libaom-av1' }), [
  '-c:v', 'libaom-av1', '-pix_fmt', 'yuv420p', ...ffmpegThreadArgs(), '-cpu-used', '6', '-row-mt', '1', '-crf', '30',
]);
for (const encoder of ALL_VIDEO_ENCODERS) {
  assert.equal(h264EncodingArgs({ encoder }).includes('hvc1'), codecOfEncoder(encoder) === 'h265', `${encoder} MP4 tag`);
}
assert.deepEqual(forcedKeyframeArgs('av1_nvenc', 30, 2).slice(2), ['-forced-idr', '1']);
assert.deepEqual(forcedKeyframeArgs('hevc_qsv', 30, 2).slice(2), ['-forced_idr', '1']);
assert.deepEqual(forcedKeyframeArgs('av1_amf', 30, 2).slice(2), ['-g', '60']);

assert.equal(hardwareFrameBlocker('h264_amf', 5808, 2160), 'h264_amf: frame 5808x2160 exceeds the hardware H.264 limit of 4096');
assert.equal(hardwareFrameBlocker('av1_amf', 5808, 2160), undefined);
assert.match(hardwareFrameBlocker('hevc_amf', 256, 256) ?? '', /below the hardware H\.265 minimum of 384x128/);
// @ts-expect-error — plain .mjs has no .d.ts
const { HARDWARE_FRAME_LIMITS: remotionLimits, hardwareFrameBlocker: remotionBlocker } = await import('../remotion/performance.mjs');
assert.deepEqual(remotionLimits, HARDWARE_FRAME_LIMITS, 'both export paths apply the same limits');
// av1_amf leaves a black strip unless the width divides by 8 (RX 9060 XT); heights and hevc_amf are fine.
assert.equal(hardwareFrameBlocker('av1_amf', 486, 864), 'av1_amf: frame 486x864 needs a width divisible by 8');
for (const [width, height] of [[486, 864], [854, 480], [1366, 768], [864, 486], [1920, 1080], [256, 256], [5808, 2160], [9000, 2160]] as const) {
  for (const encoder of ['h264_amf', 'hevc_amf', 'av1_amf', 'av1_nvenc'] as const) {
    assert.equal(!!remotionBlocker(encoder, codecOfEncoder(encoder), width, height), !!hardwareFrameBlocker(encoder, width, height), `${encoder} ${width}x${height}`);
    if (width % 8 && encoder !== 'av1_amf') assert.equal(hardwareFrameBlocker(encoder, width, height), undefined);
  }
}
assert.equal(remotionBlocker('av1_amf', 'av1', NaN, NaN), null, 'an unknown size keeps hardware');
console.log('media acceleration verification passed');
