import type { AgentToolSchema } from '../../tool-schema';
import { ALL_VIDEO_ENCODERS } from '../../../export/videoEncoders';

const MAX_WAIT_SECONDS = 3600;

/** Server-executed export tool for headless external agents.
 *
 * The browser catalog already has submit_render_job/track_export, which run in
 * the editor tab. An external agent connected over MCP may have no tab, so this
 * tool drives the same server export pipeline in-process and returns the
 * finished file's absolute path. Only the offline (server-direct) MCP catalog
 * exposes it; see server/external-agent/offline-tools.ts. */
export const EXPORT_VIDEO_TOOL_NAME = 'export_video';

export const EXPORT_VIDEO_TOOL_SCHEMA: AgentToolSchema = {
  name: EXPORT_VIDEO_TOOL_NAME,
  description: [
    'Render the current timeline of this edit session to a video file in the app media folder and return its absolute path, so you can inspect the result with your own tools.',
    'Uses the server export pipeline (no browser editor needed), so this works in a headless MCP session.',
    'Blocks until the render finishes or timeoutSeconds elapses; on timeout, call again with the returned renderId to resume polling without starting a second render.',
    'Multiple exports queue automatically in the app. Polling and list:true report queuePosition and queuedSeconds while queued, elapsedSeconds and frame counts while running, steady-state estimatedRemainingSeconds once frame rendering is underway, and busy/activeCount across all projects.',
    'To rename an existing export label without re-rendering, pass both renderId and name.',
    'If the response or renderId is lost, call with list:true to find recent exports (name, state, absolute path) instead of rendering again.',
    'MP4/H.264 by default; codec h265 or av1 also writes MP4. Optional frame boundaries use a half-open [startFrame, endFrameExclusive) range.',
  ].join(' '),
  input_schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Label for this export, returned as `name` and shown by list. It is not the file on disk: read the absolute path from `filePath`. Defaults to the timeline name.' },
      list: { type: 'boolean', description: 'List recent export jobs on this machine (all projects) with renderId, name, status and filePath. Starts no render; other arguments are ignored.' },
      format: { type: 'string', enum: ['video', 'audio'], description: 'Defaults to video.' },
      codec: { type: 'string', enum: ['h264', 'h265', 'av1', 'vp8', 'prores', 'mp3', 'wav'], description: 'Video: h264 (default, plays everywhere), h265 (HEVC) or av1 in MP4, vp8, or prores. Audio: mp3 (default) or wav.' },
      encoder: {
        type: 'string',
        enum: [...ALL_VIDEO_ENCODERS],
        description: 'Optional encoder override for h264, h265 or av1; it must match codec (e.g. h264_amf, hevc_amf or av1_amf for an AMD GPU). Omit to use the auto-detected hardware GPU encoder.',
      },
      resolution: { type: 'string', enum: ['480p', '720p', '1080p', '4k'], description: 'Video only. Scale by the short side; omit to use the timeline size.' },
      fps: { type: 'integer', description: 'Video only. Target frame rate, one of 24/25/30/50/60; omit to use the timeline fps.' },
      videoBitrate: { type: 'integer', minimum: 1_000_000, maximum: 80_000_000, description: 'Video only. Exact output bitrate in bits per second; omit for the renderer default.' },
      startFrame: { type: 'integer', minimum: 0 },
      endFrameExclusive: { type: 'integer', minimum: 1 },
      startSeconds: { type: 'number', minimum: 0, description: 'Legacy; prefer startFrame.' },
      endSeconds: { type: 'number', minimum: 0, description: 'Legacy; prefer endFrameExclusive.' },
      renderId: { type: 'string', description: 'Resume waiting for an export job returned by an earlier call instead of starting a new render.' },
      timeoutSeconds: {
        type: 'number',
        minimum: 0,
        maximum: MAX_WAIT_SECONDS,
        description: 'Maximum seconds to wait for the render (default 120). 0 waits until the render is terminal. Use a bounded wait so a background job can be reported instead of ending with no status.',
      },
    },
    additionalProperties: false,
  },
};
