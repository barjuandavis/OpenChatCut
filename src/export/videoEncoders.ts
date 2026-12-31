import { H264_HARDWARE_MAX_DIMENSION } from './mediaSettings.ts';

/** MP4 delivery codecs and the FFmpeg encoders behind each; the software encoder comes last. */
export const VIDEO_ENCODERS = {
  h264: ['h264_amf', 'h264_nvenc', 'h264_qsv', 'h264_videotoolbox', 'h264_vaapi', 'libx264'],
  h265: ['hevc_amf', 'hevc_nvenc', 'hevc_qsv', 'hevc_videotoolbox', 'hevc_vaapi', 'libx265'],
  av1: ['av1_amf', 'av1_nvenc', 'av1_qsv', 'av1_vaapi', 'libaom-av1'],
} as const;

export type Mp4VideoCodec = keyof typeof VIDEO_ENCODERS;
export type VideoEncoderId = (typeof VIDEO_ENCODERS)[Mp4VideoCodec][number];
export type ExportVideoCodec = Mp4VideoCodec | 'vp8' | 'prores';

export const ALL_VIDEO_ENCODERS: readonly VideoEncoderId[] = Object.values(VIDEO_ENCODERS).flat();
export const VIDEO_CODEC_LABELS: Record<Mp4VideoCodec, string> = { h264: 'H.264', h265: 'H.265', av1: 'AV1' };

/**
 * Frame sizes a hardware encoder takes, measured on AMF (RX 9060 XT) where NVENC had not
 * already set the limit. An encoder that refuses its frame mid-render can take the whole
 * process down with it, so sizes are checked first. Mirrored in remotion/performance.mjs.
 */
export const HARDWARE_FRAME_LIMITS: Record<Mp4VideoCodec, { minWidth: number; minHeight: number; max: number }> = {
  h264: { minWidth: 0, minHeight: 0, max: H264_HARDWARE_MAX_DIMENSION },
  h265: { minWidth: 384, minHeight: 128, max: 8192 },
  av1: { minWidth: 384, minHeight: 128, max: 8192 },
};

/** Why a hardware encoder cannot take this frame, or undefined when it can. */
export function hardwareFrameBlocker(encoder: VideoEncoderId, width: number, height: number): string | undefined {
  const codec = codecOfEncoder(encoder);
  const { minWidth, minHeight, max } = HARDWARE_FRAME_LIMITS[codec];
  if (width > max || height > max) return `${encoder}: frame ${width}x${height} exceeds the hardware ${VIDEO_CODEC_LABELS[codec]} limit of ${max}`;
  if (width < minWidth || height < minHeight) return `${encoder}: frame ${width}x${height} is below the hardware ${VIDEO_CODEC_LABELS[codec]} minimum of ${minWidth}x${minHeight}`;
  // It rounds the coded width up and leaves the extra columns visible as a black strip. Heights are cropped correctly.
  if (encoder === 'av1_amf' && width % 8 !== 0) return `${encoder}: frame ${width}x${height} needs a width divisible by 8`;
  return undefined;
}

/** Codecs WebCodecs can write here; the rest are encoded by the local renderer only. */
export function isBrowserVideoCodec(codec: string): codec is 'h264' | 'vp8' {
  return codec === 'h264' || codec === 'vp8';
}

export function isMp4VideoCodec(value: unknown): value is Mp4VideoCodec {
  return typeof value === 'string' && Object.hasOwn(VIDEO_ENCODERS, value);
}

export function isEncoderForCodec(codec: Mp4VideoCodec, value: unknown): value is VideoEncoderId {
  return (VIDEO_ENCODERS[codec] as readonly unknown[]).includes(value);
}

export function codecOfEncoder(encoder: VideoEncoderId): Mp4VideoCodec {
  return isEncoderForCodec('h265', encoder) ? 'h265' : isEncoderForCodec('av1', encoder) ? 'av1' : 'h264';
}
