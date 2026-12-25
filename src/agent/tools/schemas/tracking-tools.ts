import type { AgentToolSchema } from '../../tool-schema';

export const TRACKING_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'track_subject',
    description: [
      'Track a moving subject/region across a video clip using template matching and optionally apply follow or stabilization keyframes (x/y) to a target overlay or the clip itself.',
      'Pass itemId (video clip) and region ({x, y, width, height} in normalized 0..1 source coordinates).',
      'Pass targetItemId to pin an overlay (text/image/motion-graphic/video) to the tracked subject (mode="follow"), or mode="stabilize" to counter-move the clip.',
      'Works in the editor and in offline sessions (server-side FFmpeg frames).',
      'Omit targetItemId with mode="follow" for read-only trajectory inspection.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        itemId: { type: 'string', description: 'Source video clip id to track (prefix id ok).' },
        region: {
          type: 'object',
          description: 'Normalized 0..1 bounding box on the clip first frame: {x, y, width, height}.',
          properties: {
            x: { type: 'number', minimum: 0, maximum: 1 },
            y: { type: 'number', minimum: 0, maximum: 1 },
            width: { type: 'number', minimum: 0.02, maximum: 1 },
            height: { type: 'number', minimum: 0.02, maximum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
        },
        targetItemId: { type: 'string', description: 'Optional clip id to receive x/y tracking keyframes (prefix id ok). Defaults to itemId when mode="stabilize".' },
        mode: {
          type: 'string',
          enum: ['follow', 'stabilize'],
          description: 'Keyframe direction: "follow" pins an overlay to the subject (default); "stabilize" counter-moves the clip.',
        },
        minConfidence: { type: 'number', minimum: 0.1, maximum: 0.99, description: 'Minimum match confidence (0.1..0.99, default 0.68).' },
      },
      required: ['itemId', 'region'],
    },
  },
];

export const TRACKING_TOOL_NAMES = new Set(TRACKING_TOOL_SCHEMAS.map((t) => t.name));
