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
 * Remotion natively maps H.264 to VideoToolbox on macOS and NVENC on Windows
 * and Linux. Other probed engines are selected through a narrow FFmpeg override.
 */
export function remotionHardwareAcceleration(codec, {
  platform = process.platform,
  disabled = /^(?:1|true|yes)$/i.test(process.env.OPENCHATCUT_DISABLE_HARDWARE_ENCODING ?? ''),
  encoder,
} = {}) {
  if (disabled || codec !== 'h264' || encoder === 'libx264') return 'disable';
  if (encoder === 'h264_videotoolbox') return platform === 'darwin' ? 'required' : 'disable';
  if (encoder === 'h264_nvenc') {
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
 * of discovering the failure mid-render. HEVC has no such problem (NVENC
 * handles 7680x2160), so an H.265 route would keep hardware speed here.
 */
export const H264_HARDWARE_MAX_DIMENSION = 4096;

/** Whether a hardware H.264 encoder can encode this frame size at all. */
export function h264HardwareSupportsDimensions(width, height, {
  max = H264_HARDWARE_MAX_DIMENSION,
} = {}) {
  const w = Math.ceil(Number(width));
  const h = Math.ceil(Number(height));
  // An unknown size must not silently disable hardware: only a size we can
  // read AND that exceeds the cap rules it out.
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return true;
  return w <= max && h <= max;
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
const DIRECT_H264_ENCODERS = {
  h264_videotoolbox: true,
  h264_nvenc: true,
  h264_qsv: true,
  h264_amf: true,
  h264_vaapi: true,
};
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
  const pixelFormat = encoder === 'h264_vaapi'
    ? 'vaapi'
    : encoder === 'h264_qsv' || encoder === 'h264_amf' ? 'nv12' : 'yuv420p';
  const pixelIndex = next.indexOf('-pix_fmt');
  if (pixelIndex >= 0 && pixelIndex + 1 < next.length) next[pixelIndex + 1] = pixelFormat;
  else next.splice(codecIndex, 0, '-pix_fmt', pixelFormat);
  if (encoder === 'h264_amf') {
    const insertAt = next.indexOf('-c:v') + 2;
    const amfFlags = [];
    if (!next.includes('-usage')) amfFlags.push('-usage', 'transcoding');
    if (!next.includes('-quality')) amfFlags.push('-quality', 'balanced');
    if (amfFlags.length > 0) next.splice(insertAt, 0, ...amfFlags);
    return next;
  }
  if (encoder !== 'h264_vaapi') return next;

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

/** Override only H.264 encoding steps; final copy/mux steps stay untouched. */
export function h264FfmpegOverride(encoder, {
  vaapiDevice = process.env.OPENCHATCUT_VAAPI_DEVICE,
} = {}) {
  if (!Object.hasOwn(DIRECT_H264_ENCODERS, encoder)) {
    throw new Error(`unsupported direct H.264 encoder: ${String(encoder)}`);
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
