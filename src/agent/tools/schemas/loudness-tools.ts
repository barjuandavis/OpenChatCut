import type { AgentToolSchema } from '../../tool-schema';

export const LOUDNESS_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'normalize_loudness',
    description:
      'Normalize audio clip(s) to a target integrated loudness (LUFS) by analyzing each clip offline (WebAudio) and applying the computed gain as the clip volume. Defaults to -14 LUFS (streaming loudness standard). To normalize MANY/all clips, call this ONCE with NO itemId — a single call processes every audio clip on the active timeline and returns per-clip results ({itemId, measuredLufs, gain}). Do NOT call it once per clip. Pass itemId ONLY to normalize a single specific clip.',
    input_schema: {
      type: 'object',
      properties: {
        target: { type: 'number', description: 'Target integrated loudness in LUFS (default -14).' },
        itemId: { type: 'string', description: 'Normalize only this clip (prefix id ok). Omit to normalize all audio clips.' },
      },
    },
  },
  {
    name: 'get_audio_waveform',
    description:
      'Read-only waveform peak envelope extraction for an audio or video clip (or media library asset). Wraps the cached server FFmpeg peak extractor and returns downsampled normalized peak amplitudes (0..1) over the requested source window.',
    input_schema: {
      type: 'object',
      properties: {
        itemId: { type: 'string', description: 'Timeline audio or video clip id (prefix ok). Defaults window to the clip trimmed source range.' },
        assetId: { type: 'string', description: 'Media library asset id (prefix ok), if inspecting an unplaced asset.' },
        src: { type: 'string', description: 'Direct /media/uploads/<name> source path.' },
        startSec: { type: 'number', minimum: 0, description: 'Optional source window start in seconds (defaults to clip sourceStart or 0).' },
        endSec: { type: 'number', minimum: 0, description: 'Optional source window end in seconds (defaults to clip source end or full duration).' },
        maxBins: { type: 'number', minimum: 10, maximum: 2000, description: 'Maximum peak bins to return (default 200; max-pooled to preserve transients).' },
      },
    },
  },
  {
    name: 'measure_loudness',
    description:
      'Read-only broadcast loudness measurement (ITU-R BS.1770 / EBU R128 via FFmpeg ebur128) for audio and video clips or library assets. Returns integrated LUFS, LRA (LU), true peak (dBTP), and max momentary/short-term LUFS without mutating the timeline. A null field means not measurable (no audio, silence, or a window too short: 0.4s for integrated, 3s for LRA/short-term). Omit itemId/assetId/src to measure all audio and video clips on the active timeline.',
    input_schema: {
      type: 'object',
      properties: {
        itemId: { type: 'string', description: 'Measure only this audio or video clip (prefix id ok). Omit to measure all audio and video clips.' },
        assetId: { type: 'string', description: 'Measure a specific media library asset (prefix id ok).' },
        src: { type: 'string', description: 'Measure a direct /media/uploads/<name> source path.' },
        startSec: { type: 'number', minimum: 0, description: 'Optional source window start in seconds (defaults to clip trimmed start or 0).' },
        durationSec: { type: 'number', minimum: 0.05, description: 'Optional source window duration in seconds (defaults to clip trimmed duration or full file).' },
      },
    },
  },
];

export const LOUDNESS_TOOL_NAMES = new Set(LOUDNESS_TOOL_SCHEMAS.map((t) => t.name));
