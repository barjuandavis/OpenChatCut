import { dirname } from 'node:path';
import {
  codecOfEncoder,
  isEncoderForCodec,
  VIDEO_CODEC_LABELS,
  type Mp4VideoCodec,
  type VideoEncoderId,
} from '../src/export/videoEncoders.ts';
import { ffmpegThreadArgs, killAfterStart, spawnMediaProcess } from './media-process.ts';

// The h264* helpers below predate H.265 and AV1. They now take any VideoEncoderId, and
// those that pick an encoder take a codec that defaults to H.264.

export interface H264EncoderProfile {
  readonly id: VideoEncoderId;
  readonly label: string;
  readonly hardware: boolean;
  readonly transport: 'server';
}

export interface H264EncoderOutcome {
  readonly encoder: H264EncoderProfile;
  readonly encoderFallbackReason?: string;
}

type EncoderProbe = (encoder: VideoEncoderId) => Promise<boolean>;
interface PromiseConstructorWithResolvers {
  withResolvers<T>(): { promise: Promise<T>; resolve(value: T): void };
}

// Node 22+ provides this API; the project TypeScript lib target has not exposed it yet.
const promiseConstructor = Promise as unknown as PromiseConstructorWithResolvers;

const DEFAULT_VAAPI_DEVICE = '/dev/dri/renderD128';
// Blackwell (RTX 50) NVENC rejects frames below 160x160; 64x64 probes made
// every NVIDIA GPU silently fall back to libx264. 160 passes on all known
// NVENC/QSV/AMF generations while staying cheap to encode.
const H264_PROBE_FRAME = { width: 160, height: 160 };
// AMF refuses HEVC below 384 px wide and AV1 below 320 (RDNA 4), so the H.264 probe
// frame would report a working GPU as missing.
const PROBE_FRAME = { width: 640, height: 360 };
const probeFrame = (encoder: VideoEncoderId) => codecOfEncoder(encoder) === 'h264' ? H264_PROBE_FRAME : PROBE_FRAME;
const VAAPI_DEVICE_PATTERN = /^\/dev\/dri\/renderD\d+$/;
const VENDOR_LABELS = {
  videotoolbox: 'Apple VideoToolbox',
  nvenc: 'NVIDIA NVENC',
  qsv: 'Intel Quick Sync Video',
  amf: 'AMD AMF',
  vaapi: 'Linux VA-API',
} as const;
type EncoderVendor = keyof typeof VENDOR_LABELS;
const HARDWARE_ENCODER_PREFIX: Record<Mp4VideoCodec, string> = { h264: 'h264', h265: 'hevc', av1: 'av1' };
const SOFTWARE_ENCODERS = { h264: 'libx264', h265: 'libx265', av1: 'libaom-av1' } as const satisfies Record<Mp4VideoCodec, VideoEncoderId>;
/** The defaults Remotion's own software encodes use, so both export paths match. */
const SOFTWARE_CRF: Record<Mp4VideoCodec, number> = { h264: 18, h265: 23, av1: 30 };

/** The hardware API behind an encoder, or undefined for a software one. */
function encoderVendor(encoder: string): EncoderVendor | undefined {
  const vendor = encoder.slice(encoder.lastIndexOf('_') + 1);
  return Object.hasOwn(VENDOR_LABELS, vendor) ? vendor as EncoderVendor : undefined;
}

export function softwareEncoderFor(encoder: VideoEncoderId): VideoEncoderId {
  return SOFTWARE_ENCODERS[codecOfEncoder(encoder)];
}

function encoderPixelFormat(encoder: VideoEncoderId): string {
  const vendor = encoderVendor(encoder);
  if (vendor === 'vaapi') return 'vaapi';
  return vendor === 'qsv' || vendor === 'amf' ? 'nv12' : 'yuv420p';
}

const encoderCache = new Map<string, Promise<VideoEncoderId>>();
const compiledEncoderCache = new Map<string, Promise<boolean>>();
const hwAccelsCache = new Map<string, Promise<Set<string>>>();

/** 平台感知的解码硬加速参数。软件编码必须使用系统内存帧；
 * 硬件编码器已知时使用匹配 API，否则按平台选择通用解码器。 */
export function hwDecodeArgs(encoder?: VideoEncoderId): string[] {
  if (encoder) {
    const vendor = encoderVendor(encoder);
    if (!vendor) return [];
    return ['-hwaccel', vendor === 'nvenc' ? 'cuda' : vendor === 'amf' ? 'd3d11va' : vendor];
  }
  switch (process.platform) {
    case 'darwin': return ['-hwaccel', 'videotoolbox'];
    case 'win32': return ['-hwaccel', 'd3d11va'];
    case 'linux': return ['-hwaccel', 'vaapi'];
    default: return [];
  }
}

async function availableHwAccels(ffmpeg: string): Promise<Set<string>> {
  const key = ffmpeg;
  const cached = hwAccelsCache.get(key);
  if (cached) return cached;
  const { promise, resolve } = promiseConstructor.withResolvers<Set<string>>();
  const child = spawnMediaProcess(ffmpeg, ['-hide_banner', '-hwaccels'], {
    cwd: dirname(ffmpeg),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output = `${output}${chunk}`.slice(0, 8192); });
  killAfterStart(child, 5_000);
  child.once('error', () => { resolve(new Set()); });
  child.once('close', () => {
    resolve(new Set(output.split(/\s+/).filter(Boolean)));
  });
  hwAccelsCache.set(key, promise);
  return promise;
}

const qualityModeCache = new Map<string, Promise<H264QualityMode | false>>();

/** How a hardware encoder build exposes constant-quality mode:
 * modern NVENC API (`-rc_mode CQP -global_quality`) vs the legacy SDK
 * (`-rc constqp -qp`) shipped by e.g. ffmpeg-static 6.x essentials builds. */
export type H264QualityMode = 'cqp' | 'legacy-qp';

/** Whether the ffmpeg build's hardware encoder accepts constant-quality mode
 * and, when it does, which argument style it speaks. Cached per encoder. */
export async function probeEncoderQualityMode(
  ffmpeg: string,
  encoder: VideoEncoderId,
): Promise<H264QualityMode | false> {
  if (!isHardwareH264Encoder(encoder)) return false;
  const key = `${ffmpeg}\0${encoder}`;
  const cached = qualityModeCache.get(key);
  if (cached) return cached;
  const { promise, resolve } = promiseConstructor.withResolvers<H264QualityMode | false>();
  const child = spawnMediaProcess(ffmpeg, ['-hide_banner', '-h', `encoder=${encoder}`], {
    cwd: dirname(ffmpeg),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const collect = (chunk: Buffer) => { output = `${output}${chunk}`.slice(0, 16_384); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  killAfterStart(child, 5_000);
  child.once('error', () => { resolve(false); });
  child.once('close', () => {
    const supported = /\b(?:q:v|global_quality|rc_mode|qp_i| -qp |qp)\b/i.test(output);
    const mode = !supported ? false
      : encoderVendor(encoder) === 'nvenc' && /\brc_mode\b/i.test(output) ? 'cqp'
        : encoderVendor(encoder) === 'nvenc' ? 'legacy-qp'
          : 'cqp';
    resolve(mode);
  });
  qualityModeCache.set(key, promise);
  return promise;
}

/** 探测 ffmpeg 编译支持后返回解码硬加速参数；不支持时为空数组（软解）。 */
export async function resolveHwDecodeArgs(ffmpeg: string, encoder?: VideoEncoderId): Promise<string[]> {
  const candidate = hwDecodeArgs(encoder);
  if (!candidate.length) return [];
  const available = await availableHwAccels(ffmpeg);
  return available.has(candidate[1]!) ? candidate : [];
}

export function h264HardwareCandidates(
  platform: NodeJS.Platform = process.platform,
  codec: Mp4VideoCodec = 'h264',
): VideoEncoderId[] {
  const vendors: EncoderVendor[] = platform === 'darwin' ? ['videotoolbox']
    : platform === 'win32' ? ['nvenc', 'qsv', 'amf']
      : platform === 'linux' ? ['nvenc', 'qsv', 'vaapi'] : [];
  // Filtered because Apple has no AV1 encoder.
  return vendors.map((vendor) => `${HARDWARE_ENCODER_PREFIX[codec]}_${vendor}`)
    .filter((encoder): encoder is VideoEncoderId => isEncoderForCodec(codec, encoder));
}

export function isHardwareH264Encoder(encoder: VideoEncoderId): boolean {
  return encoderVendor(encoder) !== undefined;
}
export function shouldFallbackH264Encoder(encoder: VideoEncoderId, error: unknown): boolean {
  if (!isHardwareH264Encoder(encoder)) return false;
  const message = error instanceof Error
    ? `${error.message}\n${error.cause instanceof Error ? error.cause.message : String(error.cause ?? '')}`
    : String(error ?? '');
  return /videotoolbox|nvenc|nvcuda|libcuda|qsv|quick sync|mfx|amf|vaapi|va-api|renderD\d+|no (?:nvenc )?capable devices|no device|device setup failed|hardware encoder|failed to open encoder|could not open encoder|error initializing output stream/i.test(message);
}


export function h264EncoderFallbackReason(encoder: VideoEncoderId, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  let failureClass = 'runtime-failure';
  if (/no (?:nvenc )?capable devices|no device|device unavailable|renderD\d+|cannot load|not available/i.test(message)) {
    failureClass = 'device-unavailable';
  } else if (/unsupported|unknown encoder|encoder not found|not implemented/i.test(message)) {
    failureClass = 'unsupported';
  } else if (/initializ|failed to open|could not open|device setup/i.test(message)) {
    failureClass = 'initialization-failed';
  }
  return `${encoder}: ${failureClass}`;
}

export function resolveVaapiDevice(
  value = process.env.OPENCHATCUT_VAAPI_DEVICE,
): string {
  const candidate = typeof value === 'string' ? value.trim() : '';
  return VAAPI_DEVICE_PATTERN.test(candidate) ? candidate : DEFAULT_VAAPI_DEVICE;
}

export function h264EncoderProfile(encoder: VideoEncoderId): H264EncoderProfile {
  const vendor = encoderVendor(encoder);
  return {
    id: encoder,
    label: vendor ? VENDOR_LABELS[vendor] : `Software (${encoder})`,
    hardware: vendor !== undefined,
    transport: 'server',
  };
}

export function h264GlobalArgs(
  encoder: VideoEncoderId,
  vaapiDevice = resolveVaapiDevice(),
): string[] {
  return encoderVendor(encoder) === 'vaapi' ? ['-vaapi_device', vaapiDevice] : [];
}

export function h264FilterChain(encoder: VideoEncoderId, filters: readonly string[]): string {
  const chain = filters.filter((filter) => filter.length > 0);
  return encoderVendor(encoder) === 'vaapi'
    ? [...chain, 'format=nv12', 'hwupload'].join(',')
    : chain.join(',');
}

export function h264ProbeArgs(
  encoder: VideoEncoderId,
  vaapiDevice = resolveVaapiDevice(),
): string[] {
  const { width, height } = probeFrame(encoder);
  const filter = h264FilterChain(encoder, []);
  return [
    '-hide_banner', '-loglevel', 'error',
    ...h264GlobalArgs(encoder, vaapiDevice),
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p',
    '-video_size', `${width}x${height}`, '-framerate', '1', '-i', 'pipe:0',
    ...(filter ? ['-vf', filter] : []),
    '-frames:v', '1', '-an',
    '-c:v', encoder, '-pix_fmt', encoderPixelFormat(encoder),
    '-f', 'null', '-',
  ];
}

function disabledByEnvironment(): boolean {
  return /^(?:1|true|yes)$/i.test(process.env.OPENCHATCUT_DISABLE_HARDWARE_ENCODING ?? '');
}

function probeEncoder(
  ffmpeg: string,
  encoder: VideoEncoderId,
  vaapiDevice: string,
): Promise<boolean> {
  const { promise, resolve } = promiseConstructor.withResolvers<boolean>();
  const { width, height } = probeFrame(encoder);
  const child = spawnMediaProcess(ffmpeg, h264ProbeArgs(encoder, vaapiDevice), {
    cwd: dirname(ffmpeg),
    stdio: ['pipe', 'ignore', 'ignore'],
    input: Buffer.alloc(width * height * 3 / 2),
  });
  killAfterStart(child, 12_000);
  child.once('error', () => {
    resolve(false);
  });
  child.once('close', (code) => {
    resolve(code === 0);
  });
  return promise;
}
function probeCompiledEncoder(ffmpeg: string, encoder: VideoEncoderId): Promise<boolean> {
  const key = `${ffmpeg}\0${encoder}`;
  const cached = compiledEncoderCache.get(key);
  if (cached) return cached;
  const { promise, resolve } = promiseConstructor.withResolvers<boolean>();
  const child = spawnMediaProcess(ffmpeg, ['-hide_banner', '-h', `encoder=${encoder}`], {
    cwd: dirname(ffmpeg),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const collect = (chunk: Buffer) => { output = `${output}${chunk}`.slice(0, 16_384); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  killAfterStart(child, 5_000);
  child.once('error', () => { resolve(false); });
  child.once('close', (code) => {
    resolve(code === 0 && output.includes(`Encoder ${encoder} `));
  });
  compiledEncoderCache.set(key, promise);
  return promise;
}

export async function selectWorkingH264Encoder(
  candidates: readonly VideoEncoderId[],
  probe: EncoderProbe,
  codec: Mp4VideoCodec = 'h264',
): Promise<VideoEncoderId> {
  for (const encoder of candidates) {
    if (!isHardwareH264Encoder(encoder) || await probe(encoder)) return encoder;
  }
  return SOFTWARE_ENCODERS[codec];
}

/**
 * Encoder-list checks cannot prove that a GPU and driver are usable. Encode one
 * small frame once per process and cache the first working encoder.
 */
export function resolveH264Encoder(
  ffmpeg: string,
  platform: NodeJS.Platform = process.platform,
  codec: Mp4VideoCodec = 'h264',
): Promise<VideoEncoderId> {
  const forcedValue = codec === 'h264' ? process.env.OPENCHATCUT_H264_ENCODER?.trim() : undefined;
  const forced = isEncoderForCodec(codec, forcedValue) ? forcedValue : undefined;
  const disabled = disabledByEnvironment();
  const vaapiDevice = resolveVaapiDevice();
  const key = `${ffmpeg}\0${codec}\0${platform}\0${forcedValue ?? ''}\0${disabled}\0${vaapiDevice}`;
  const existing = encoderCache.get(key);
  if (existing) return existing;

  const software = SOFTWARE_ENCODERS[codec];
  const candidates: VideoEncoderId[] = disabled
    ? [software]
    : forced ? [forced] : h264HardwareCandidates(platform, codec);
  const resolving = selectWorkingH264Encoder(
    candidates,
    (encoder) => probeEncoder(ffmpeg, encoder, vaapiDevice),
    codec,
  ).then((encoder) => {
    if (encoder === software && candidates.some(isHardwareH264Encoder)) {
      console.warn(
        `[media-acceleration] no working hardware ${VIDEO_CODEC_LABELS[codec]} encoder (probed: ${candidates.join(', ')}); ` +
        `${codec === 'h264' ? 'import normalization and export' : 'export'} will use ${software} software encoding`,
      );
    }
    return encoder;
  });
  encoderCache.set(key, resolving);
  return resolving;
}

export async function resolveH264EncoderProfile(
  ffmpeg: string,
  platform: NodeJS.Platform = process.platform,
  codec: Mp4VideoCodec = 'h264',
): Promise<H264EncoderProfile> {
  return h264EncoderProfile(await resolveH264Encoder(ffmpeg, platform, codec));
}

export interface H264RenderOptions {
  readonly h264Profile: H264EncoderProfile;
  readonly vaapiDevice: string;
}

const workingEncodersCache = new Map<string, Promise<H264EncoderProfile[]>>();

export function resolveWorkingH264Encoders(
  probeFfmpeg: string,
  rendererFfmpeg = probeFfmpeg,
  platform: NodeJS.Platform = process.platform,
  codec: Mp4VideoCodec = 'h264',
): Promise<H264EncoderProfile[]> {
  const disabled = disabledByEnvironment();
  const vaapiDevice = resolveVaapiDevice();
  const key = `${probeFfmpeg}\0${rendererFfmpeg}\0${codec}\0${platform}\0${disabled}\0${vaapiDevice}`;
  const existing = workingEncodersCache.get(key);
  if (existing) return existing;

  const resolving = (async () => {
    const profiles: H264EncoderProfile[] = [];
    if (!disabled) {
      for (const candidate of h264HardwareCandidates(platform, codec)) {
        if (await probeEncoder(probeFfmpeg, candidate, vaapiDevice)
          && await probeCompiledEncoder(rendererFfmpeg, candidate)) {
          profiles.push(h264EncoderProfile(candidate));
        }
      }
    }
    profiles.push(h264EncoderProfile(SOFTWARE_ENCODERS[codec]));
    return profiles;
  })();
  workingEncodersCache.set(key, resolving);
  return resolving;
}

export async function resolveH264RenderOptions(
  probeFfmpeg: string,
  rendererFfmpeg = probeFfmpeg,
  platform: NodeJS.Platform = process.platform,
  preferredEncoder?: VideoEncoderId,
  codec: Mp4VideoCodec = 'h264',
): Promise<H264RenderOptions> {
  const vaapiDevice = resolveVaapiDevice();
  const software = SOFTWARE_ENCODERS[codec];
  if (preferredEncoder === software || disabledByEnvironment()) {
    return { h264Profile: h264EncoderProfile(software), vaapiDevice };
  }
  if (isEncoderForCodec(codec, preferredEncoder)) {
    const works = await probeEncoder(probeFfmpeg, preferredEncoder, vaapiDevice)
      && await probeCompiledEncoder(rendererFfmpeg, preferredEncoder);
    if (works) {
      return { h264Profile: h264EncoderProfile(preferredEncoder), vaapiDevice };
    }
  }
  const detected = await resolveH264EncoderProfile(probeFfmpeg, platform, codec);
  const rendererSupportsDetected = !detected.hardware
    || await probeCompiledEncoder(rendererFfmpeg, detected.id);
  return {
    h264Profile: rendererSupportsDetected ? detected : h264EncoderProfile(software),
    vaapiDevice,
  };
}

export function h264EncoderAttempts(preferred: VideoEncoderId): VideoEncoderId[] {
  return isHardwareH264Encoder(preferred) ? [preferred, softwareEncoderFor(preferred)] : [preferred];
}

export interface H264EncodingOptions {
  encoder: VideoEncoderId;
  /** Average target bitrate. Hardware encoders require a bitrate target. */
  targetBitrate?: number;
  /** Optional VBV ceiling. Import normalization uses this to preserve its cap. */
  maxBitrate?: number;
  bufferSize?: number;
  softwareCrf?: number;
  softwarePreset?: 'ultrafast' | 'superfast' | 'veryfast' | 'faster' | 'fast' | 'medium' | 'slow';
  /** Hardware constant-quality value (CQP / -q:v). When set and supported by
   * the encoder build, replaces bitrate mode for proxy transcodes: same
   * perceptual quality at lower bitrate and less rate-control CPU. */
  hardwareQuality?: number;
  /** Argument style reported by probeEncoderQualityMode; defaults to the
   * modern NVENC API when omitted. */
  qualityMode?: H264QualityMode;
}

/** High-quality average bitrate scaled by output pixels and frame rate (4K headroom up to 60 Mbps). */
export function resolveH264TargetBitrate({
  width,
  height,
  fps,
}: {
  width: number;
  height: number;
  fps: number;
}): number {
  const raw = Number(width) * Number(height) * Number(fps) * 0.16;
  const clamped = Number.isFinite(raw)
    ? Math.max(4_000_000, Math.min(60_000_000, raw))
    : 10_000_000;
  return Math.ceil(clamped / 500_000) * 500_000;
}

/** Build conservative arguments shared by import normalization and FPS retiming. */
export function h264EncodingArgs({
  encoder,
  targetBitrate,
  maxBitrate,
  bufferSize,
  softwareCrf = SOFTWARE_CRF[codecOfEncoder(encoder)],
  softwarePreset = 'medium',
  hardwareQuality,
  qualityMode,
}: H264EncodingOptions): string[] {
  const vendor = encoderVendor(encoder);
  const args = ['-c:v', encoder, '-pix_fmt', encoderPixelFormat(encoder)];
  // FFmpeg tags HEVC in MP4 as hev1, which Apple players and phone galleries refuse.
  if (codecOfEncoder(encoder) === 'h265') args.push('-tag:v', 'hvc1');
  if (!vendor) {
    // libaom has no presets, and its default speed (1) takes minutes per second of 1080p.
    if (encoder === 'libaom-av1') args.push(...ffmpegThreadArgs(), '-cpu-used', '6', '-row-mt', '1');
    else if (encoder === 'libx265') args.push('-preset', softwarePreset, '-x265-params', 'log-level=error');
    else args.push(...ffmpegThreadArgs(), '-preset', softwarePreset);
    if (!targetBitrate) return [...args, '-crf', String(softwareCrf)];
    const ceiling = maxBitrate ?? targetBitrate;
    return [...args,
      '-b:v', String(targetBitrate),
      '-maxrate', String(ceiling),
      '-bufsize', String(bufferSize ?? ceiling * 2),
    ];
  }
  // The AMF HEVC and AV1 encoders default to their fastest, lowest-quality preset.
  if (encoder === 'hevc_amf' || encoder === 'av1_amf') args.push('-quality', 'balanced');
  if (hardwareQuality !== undefined) {
    const q = String(hardwareQuality);
    if (vendor === 'nvenc') {
      return qualityMode === 'legacy-qp'
        ? [...args, '-rc', 'constqp', '-qp', q]
        : [...args, '-rc_mode', 'CQP', '-global_quality', q];
    }
    if (vendor === 'qsv') return [...args, '-global_quality', q];
    if (vendor === 'videotoolbox') return [...args, '-q:v', q];
    if (vendor === 'amf') return [...args, '-rc', 'cqp', '-qp_i', q, '-qp_p', q];
    if (vendor === 'vaapi') return [...args, '-qp', q];
    // fall through to bitrate mode for unknown hardware encoders
  }
  args.push('-b:v', String(targetBitrate ?? 12_000_000));
  if (maxBitrate) args.push('-maxrate', String(maxBitrate));
  if (bufferSize) args.push('-bufsize', String(bufferSize));
  return args;
}

/**
 * Seekable keyframes every `seconds`. libx264 and VideoToolbox turn -force_key_frames
 * into IDR frames. NVENC and QSV emit plain I frames unless told otherwise, and AMF (no
 * such switch in FFmpeg 6.1) only yields IDRs on its GOP boundary, so those need the
 * extra flag or players still cannot seek to the forced frames.
 */
export function forcedKeyframeArgs(encoder: string, fps: number, seconds: number): string[] {
  const args = ['-force_key_frames', `expr:gte(t,n_forced*${seconds})`];
  const vendor = encoderVendor(encoder);
  if (vendor === 'nvenc') return [...args, '-forced-idr', '1'];
  if (vendor === 'qsv') return [...args, '-forced_idr', '1'];
  if (vendor === 'amf') return [...args, '-g', String(Math.max(1, Math.round(fps * seconds)))];
  return args;
}
