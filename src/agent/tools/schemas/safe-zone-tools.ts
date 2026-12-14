import type { AgentToolSchema } from '../../tool-schema';
import { SAFE_ZONE_PRESET_IDS } from '../../../geometry/safeZones';

export const GET_SAFE_ZONE_TOOL_SCHEMA: AgentToolSchema = {
  name: 'get_safe_zone',
  description:
    'Read-only query for broadcast and social platform safe-zone bounds (broadcast, tiktok, instagram-reels, youtube-shorts) mapped to the active timeline canvas dimensions (normalized 0..1 and pixel rect). Omit platform to list all presets.',
  input_schema: {
    type: 'object',
    properties: {
      platform: {
        type: 'string',
        enum: [...SAFE_ZONE_PRESET_IDS],
        description: 'Optional platform preset (broadcast, tiktok, instagram-reels, youtube-shorts). Omit to return all presets.',
      },
    },
  },
};
