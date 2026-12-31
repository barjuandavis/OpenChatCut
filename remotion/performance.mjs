import { availableParallelism, freemem, totalmem } from 'node:os';

const MAX_RENDER_CONCURRENCY = 24;
const MAX_WINDOWS_RENDER_CONCURRENCY = 8;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const LOW_MEMORY_THRESHOLD = 8 * GIB;
const DEFAULT_OFFTHREAD_VIDEO_CACHE_BYTES = 512 * MIB;
const LOW_MEM_OFFTHREAD_VIDEO_CACHE_BYTES = 256 * MIB;
const DEFAULT_TOTAL_MEDIA_CACHE_BYTES = 1024 * MIB;
const LOW_MEM_TOTAL_MEDIA_CACHE_BYTES = 512 * MIB;
const MIN_PER_TAB_MEDIA_CACHE_BYTES = 64 * MIB;
const MAX_PER_TAB_MEDIA_CACHE_BYTES = 256 * MIB;

function cpuCount(value) {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function configuredConcurrency(value, cores) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  const percent = raw.match(/^(\d+(?:\.\d+)?)%$/);
  if (percent) {
    const ratio = Math.min(100, Math.max(1, Number(percent[1]))) / 100;
    return Math.max(1, Math.min(cores, Math.floor(cores * ratio)));
  }
  if (/^\d+$/.test(raw)) return Math.max(1, Math.min(cores, Number(raw)));
  return null;
}

/**
 * Use most of the CPU during export while leaving one or two logical cores for
 * Electron and the OS. Remotion's default is 50% (capped at 8), which leaves a
 * lot of performance unused on modern Apple Silicon and Windows workstations.
 */
export function resolveRenderConcurrency({
  cores = availableParallelism(),
  memoryBytes = totalmem(),
  override = process.env.OPENCHATCUT_RENDER_CONCURRENCY,
  platform = process.platform,
  freeMemoryBytes = freemem(),
} = {}) {
  const count = cpuCount(cores);
  const configured = configuredConcurrency(override, count);
  if (configured !== null) return configured;
  if (count <= 2) return 1;
  const cpuTarget = Math.round(count * 0.8);
  // Reserve half of physical RAM for Electron, the OS and other applications;
  // budget the remainder at ~1.25 GiB per headless render tab.
  const memoryTarget = Math.max(1, Math.floor((memoryBytes / GIB * 0.5) / 1.25));
  const target = Math.max(1, Math.min(MAX_RENDER_CONCURRENCY, cpuTarget, memoryTarget));
  if (platform !== 'win32') return target;
  // Windows commits every tab's memory against RAM + pagefile, so size from what is free now
  // (keeping 2 GiB spare) instead of what is installed.
  const freeMemoryTarget = Math.max(1, Math.floor((freeMemoryBytes / GIB - 2) / 1.25));
  return Math.min(target, MAX_WINDOWS_RENDER_CONCURRENCY, freeMemoryTarget);
}

/** OffthreadVideo is memory-heavy; scale it more conservatively than pages. */
export function resolveOffthreadVideoThreads({ cores = availableParallelism() } = {}) {
  const count = cpuCount(cores);
  if (count <= 2) return 1;
  return Math.max(2, Math.min(4, Math.ceil(count / 4)));
}

function parseCacheSizeOverrideBytes(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.max(1, Math.floor(parsed)) * MIB;
}

/**
 * Bound Remotion's Rust offthread video frame cache so long 1080p/4K exports
 * evict decoded BMP frames instead of growing up to 50% of system RAM.
 */
export function resolveOffthreadVideoCacheSizeInBytes({
  memoryBytes = totalmem(),
  override = process.env.OPENCHATCUT_OFFTHREAD_VIDEO_CACHE_MB,
} = {}) {
  const configured = parseCacheSizeOverrideBytes(override);
  if (configured !== null) return configured;
  return memoryBytes <= LOW_MEMORY_THRESHOLD
    ? LOW_MEM_OFFTHREAD_VIDEO_CACHE_BYTES
    : DEFAULT_OFFTHREAD_VIDEO_CACHE_BYTES;
}

/**
 * Bound per-tab WebCodecs media cache so total RAM across concurrent headless
 * tabs stays predictable instead of budgeting 50% of system RAM per tab.
 * A 64 MiB per-tab floor overrides the nominal total budget on very high-core
 * machines so individual tabs still have room to decode GOPs.
 */
export function resolveMediaCacheSizeInBytes({
  memoryBytes = totalmem(),
  concurrency = resolveRenderConcurrency({ memoryBytes }),
  override = process.env.OPENCHATCUT_MEDIA_CACHE_MB,
} = {}) {
  const configured = parseCacheSizeOverrideBytes(override);
  if (configured !== null) return configured;
  const tabs = Math.max(1, Math.floor(Number(concurrency)) || 1);
  const totalBudget = memoryBytes <= LOW_MEMORY_THRESHOLD
    ? LOW_MEM_TOTAL_MEDIA_CACHE_BYTES
    : DEFAULT_TOTAL_MEDIA_CACHE_BYTES;
  const perTab = Math.floor(totalBudget / tabs);
  return Math.max(MIN_PER_TAB_MEDIA_CACHE_BYTES, Math.min(MAX_PER_TAB_MEDIA_CACHE_BYTES, perTab));
}

/**
 * Remotion natively maps H.264 and H.265 to VideoToolbox on macOS and NVENC on
 * Windows and Linux. It has no AV1 hardware mode. Other probed engines are selected through a narrow FFmpeg override.
 */
export function remotionHardwareAcceleration(codec, {
  platform = process.platform,
  disabled = /^(?:1|true|yes)$/i.test(process.env.OPENCHATCUT_DISABLE_HARDWARE_ENCODING ?? ''),
  encoder,
} = {}) {
  if (disabled || (codec !== 'h264' && codec !== 'h265') || encoder?.startsWith('lib')) return 'disable';
  if (encoder?.endsWith('_videotoolbox')) return platform === 'darwin' ? 'required' : 'disable';
  if (encoder?.endsWith('_nvenc')) {
    return platform === 'win32' || platform === 'linux' ? 'required' : 'disable';
  }
  if (encoder) return 'disable';
  return platform === 'darwin' || platform === 'win32' || platform === 'linux'
    ? 'required'
    : 'disable';
}

/** Stable, high-quality H.264 bitrate scaled by output pixels and frame rate. */
export function resolveH264VideoBitrate({ width, height, fps, scale = 1 } = {}) {
  const outputWidth = Math.max(2, Number(width) * Number(scale));
  const outputHeight = Math.max(2, Number(height) * Number(scale));
  const frameRate = Math.max(1, Number(fps));
  const raw = Number.isFinite(outputWidth * outputHeight * frameRate)
    ? outputWidth * outputHeight * frameRate * 0.16
    : 10_000_000;
  // Keep Auto aligned with the export UI and server FPS-retiming policy.
  const clamped = Math.max(4_000_000, Math.min(60_000_000, raw));
  return `${Math.ceil(clamped / 500_000) * 500}k`;
}

/**
 * Hardware H.264 encoders cap each frame dimension well below what the codec
 * itself allows: H.264 Level 6.2 permits ~16k pixels wide, but NVENC, Quick
 * Sync, AMF and VideoToolbox all stop at 4096. Verified on this project's
 * reference machine — `h264_nvenc` encodes 3840x2160 fine and fails 5808x2160
 * with "No capable devices found", writing a zero-byte file.
 *
 * 5808x2160 is not exotic: it is what a 2.69:1 scope timeline becomes when the
 * "4k" preset scales the SHORT side to 2160. Such a project could not export
 * H.264 at all — the server render failed on the GPU limit, fell back to the
 * browser, and WebCodecs hit the same GPU.
 *
 * A dimension this large therefore selects software encoding up front instead
 * of discovering the failure mid-render. HEVC and AV1 hardware goes to 8192
 * (measured on AMF: 8192x4352 encodes, 9000x2160 does not).
 */
export const H264_HARDWARE_MAX_DIMENSION = 4096;
/** Mirrors HARDWARE_FRAME_LIMITS in src/export/videoEncoders.ts. */
export const HARDWARE_FRAME_LIMITS = {
  h264: { minWidth: 0, minHeight: 0, max: H264_HARDWARE_MAX_DIMENSION },
  h265: { minWidth: 384, minHeight: 128, max: 8192 },
  av1: { minWidth: 384, minHeight: 128, max: 8192 },
};

/** Whether a hardware encoder can encode this frame size at all; H.264 limits by default. */
export function h264HardwareSupportsDimensions(width, height, {
  minWidth = 0, minHeight = 0, max = H264_HARDWARE_MAX_DIMENSION,
} = {}) {
  const w = Math.ceil(Number(width));
  const h = Math.ceil(Number(height));
  // An unknown size must not silently disable hardware: only a size we can
  // read AND that is outside the limits rules it out.
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return true;
  return w >= minWidth && h >= minHeight && w <= max && h <= max;
}

/** Why a hardware encoder cannot take this frame, or null when it can. Mirrors src/export/videoEncoders.ts. */
export function hardwareFrameBlocker(encoder, codec, width, height) {
  const limits = HARDWARE_FRAME_LIMITS[codec];
  const frame = `${encoder}: frame ${Math.round(width)}x${Math.round(height)}`;
  if (!h264HardwareSupportsDimensions(width, height, limits)) {
    return `${frame} is outside the hardware range of ${limits.minWidth}x${limits.minHeight} to ${limits.max}`;
  }
  // It rounds the coded width up and leaves the extra columns visible as a black strip. An unknown width passes.
  if (encoder === 'av1_amf' && Math.round(width) % 8 > 0) return `${frame} needs a width divisible by 8`;
  return null;
}

/** Runtime device/driver failure that an encoder-list probe cannot detect. */
export function isHardwareEncoderFailure(error) {
  const message = error instanceof Error
    ? `${error.message}\n${error.cause instanceof Error ? error.cause.message : String(error.cause ?? '')}`
    : String(error ?? '');
  return /videotoolbox|nvenc|nvcuda|libcuda|qsv|quick sync|mfx|amf|vaapi|va-api|renderD\d+|no (?:nvenc )?capable devices|no device|device setup failed|hardware encoder|hardware acceleration|failed to open encoder|could not open encoder|error while opening encoder|error initializing output stream|incorrect parameters such as|invalid (?:frame )?(?:size|dimensions)|(?:width|height) (?:is )?(?:too large|not supported)/i.test(message);
}

export function hardwareEncoderFailureClass(error) {
  const message = error instanceof Error
    ? `${error.message}\n${error.cause instanceof Error ? error.cause.message : String(error.cause ?? '')}`
    : String(error ?? '');
  if (/no (?:nvenc )?capable devices|no device|device unavailable|renderD\d+|cannot load|not available/i.test(message)) {
    return 'device-unavailable';
  }
  if (/unsupported|unknown encoder|encoder not found|not implemented/i.test(message)) {
    return 'unsupported';
  }
  if (/initializ|failed to open|could not open|device setup/i.test(message)) {
    return 'initialization-failed';
  }
  return 'runtime-failure';
}

export const SOFTWARE_H264_PROFILE = Object.freeze({
  id: 'libx264',
  label: 'Software (libx264)',
  hardware: false,
  transport: 'server',
});
const DIRECT_ENCODER = /^(?:h264|hevc|av1)_(?:videotoolbox|nvenc|qsv|amf|vaapi)$/;
const VAAPI_DEVICE_PATTERN = /^\/dev\/dri\/renderD\d+$/;

const X264_ONLY_VALUE_FLAGS = new Set(['-crf', '-preset', '-tune', '-x264-params', '-x264opts']);

function stripX264OnlyFlags(args) {
  const cleaned = [];
  for (let i = 0; i < args.length; i += 1) {
    if (X264_ONLY_VALUE_FLAGS.has(args[i]) && i + 1 < args.length) {
      i += 1;
      continue;
    }
    cleaned.push(args[i]);
  }
  return cleaned;
}

function overrideH264Args(args, encoder, vaapiDevice) {
  const hasVideoCodec = args.some((arg, index) => arg === '-c:v' && index + 1 < args.length && args[index + 1] !== 'copy');
  if (!hasVideoCodec) return [...args];
  const next = stripX264OnlyFlags(args);
  const codecIndex = next.findIndex((arg, index) => arg === '-c:v' && index + 1 < next.length);
  if (codecIndex < 0 || next[codecIndex + 1] === 'copy') return next;
  next[codecIndex + 1] = encoder;
  if (encoder.startsWith('hevc_')) next.splice(codecIndex + 2, 0, ...CODEC_ARGS.h265());
  const pixelFormat = encoder.endsWith('_vaapi')
    ? 'vaapi'
    : encoder.endsWith('_qsv') || encoder.endsWith('_amf') ? 'nv12' : 'yuv420p';
  const pixelIndex = next.indexOf('-pix_fmt');
  if (pixelIndex >= 0 && pixelIndex + 1 < next.length) next[pixelIndex + 1] = pixelFormat;
  else next.splice(codecIndex, 0, '-pix_fmt', pixelFormat);
  if (encoder.endsWith('_amf')) {
    const insertAt = next.indexOf('-c:v') + 2;
    const amfFlags = [];
    if (!next.includes('-usage')) amfFlags.push('-usage', 'transcoding');
    if (!next.includes('-quality')) amfFlags.push('-quality', 'balanced');
    if (amfFlags.length > 0) next.splice(insertAt, 0, ...amfFlags);
    return next;
  }
  if (!encoder.endsWith('_vaapi')) return next;

  const deviceIndex = next.indexOf('-i');
  next.splice(Math.max(0, deviceIndex), 0, '-vaapi_device', vaapiDevice);
  const filterIndex = next.indexOf('-vf');
  if (filterIndex >= 0 && filterIndex + 1 < next.length) {
    next[filterIndex + 1] = `${next[filterIndex + 1]},format=nv12,hwupload`;
  } else {
    const outputCodecIndex = next.indexOf('-c:v');
    next.splice(outputCodecIndex, 0, '-vf', 'format=nv12,hwupload');
  }
  return next;
}

const CODEC_ARGS = {
  // FFmpeg tags HEVC in MP4 as hev1, which Apple players and phone galleries refuse.
  h265: () => ['-tag:v', 'hvc1'],
  // libaom's default speed takes minutes per second of 1080p.
  av1: (encoder) => encoder === 'libaom-av1' ? ['-cpu-used', '6', '-row-mt', '1'] : [],
};

/** Arguments Remotion has no option for, on its own encoders; undefined when the codec needs none. */
export function codecFfmpegOverride(codec) {
  if (!Object.hasOwn(CODEC_ARGS, codec)) return undefined;
  return ({ args }) => {
    const index = args.indexOf('-c:v');
    return index < 0 ? args : args.toSpliced(index + 2, 0, ...CODEC_ARGS[codec](args[index + 1]));
  };
}

/** Override only the video encoding steps; final copy/mux steps stay untouched. */
export function h264FfmpegOverride(encoder, {
  vaapiDevice = process.env.OPENCHATCUT_VAAPI_DEVICE,
} = {}) {
  if (!DIRECT_ENCODER.test(encoder)) {
    throw new Error(`unsupported direct hardware encoder: ${String(encoder)}`);
  }
  const rawDevice = String(vaapiDevice ?? '').trim();
  const device = VAAPI_DEVICE_PATTERN.test(rawDevice) ? rawDevice : '/dev/dri/renderD128';
  return ({ args }) => overrideH264Args(args, encoder, device);
}

/** A declared hardware attempt always reports the profile that actually completed. */
export async function withEncoderProfileFallback({
  render,
  hardwareOptions,
  softwareOptions,
  hardwareProfile,
  softwareProfile = SOFTWARE_H264_PROFILE,
  cleanup = async () => {},
  onFallback = () => {},
}) {
  try {
    return { result: await render(hardwareOptions), encoder: hardwareProfile };
  } catch (error) {
    if (!hardwareProfile.hardware || !isHardwareEncoderFailure(error)) throw error;
    const encoderFallbackReason = `${hardwareProfile.id}: ${hardwareEncoderFailureClass(error)}`;
    await cleanup();
    onFallback(error);
    const result = await render(softwareOptions);
    return { result, encoder: softwareProfile, encoderFallbackReason };
  }
}

/** Backward-compatible fallback helper for Remotion's native hardware mode. */
export async function withHardwareEncoderFallback({
  render,
  hardwareOptions,
  softwareOptions,
  cleanup = async () => {},
  onFallback = () => {},
}) {
  try {
    return await render(hardwareOptions);
  } catch (error) {
    if (hardwareOptions.hardwareAcceleration === 'disable' || !isHardwareEncoderFailure(error)) throw error;
    await cleanup();
    onFallback(error);
    return render(softwareOptions);
  }
}
