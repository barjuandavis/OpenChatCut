import type { AgentToolSchema } from '../../tool-schema';

export const SPEECH_QA_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'inspect_speech_take',
    description:
      'Inspect a speech audio asset or timeline clip for internal pauses longer than maxPauseSeconds (default 1.0s), speaking rate (wordsPerMinute), and optional transcript comparison against expectedText. Works in browser and offline MCP sessions.',
    input_schema: {
      type: 'object',
      properties: {
        assetId: { type: 'string', description: 'Pool audio/video asset id to inspect.' },
        itemId: { type: 'string', description: 'Timeline audio/video clip id to inspect (also reads attached transcript if present).' },
        src: { type: 'string', description: 'Direct /media/uploads/... source path.' },
        maxPauseSeconds: { type: 'number', minimum: 0.2, maximum: 10, description: 'Flag internal pauses at or above this length in seconds (default 1.0).' },
        thresholdDb: { type: 'number', minimum: -80, maximum: -5, description: 'Silence threshold in dBFS (default -35).' },
        expectedText: { type: 'string', description: 'Expected spoken script text for speaking rate (wordsPerMinute) and word diff against an attached transcript.' },
      },
      additionalProperties: false,
    },
  },
];

export const SPEECH_QA_TOOL_NAMES = new Set(SPEECH_QA_TOOL_SCHEMAS.map((tool) => tool.name));
