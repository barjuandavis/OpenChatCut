import type { AgentToolSchema } from '../../tool-schema';

export const RUN_SKILL_SCRIPT_TOOL_NAMES = new Set(['run_skill_script']);

export const RUN_SKILL_SCRIPT_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'run_skill_script',
    description: 'Run a bundled script locally inside the installed skill directory. The working directory is fixed to that directory. Allowed commands: bash/sh/node/npm/npx/python3/python/uv/uvx/ffmpeg/ffprobe/mkdir/cp/chmod. Use for deterministic scripts such as render.mjs or check-deps.sh when the cloud sandbox cannot access local files. Default timeout 60s, maximum 120s. Output limit 512KB.',
    input_schema: {
      type: 'object',
      properties: {
        skill: { type: 'string', description: 'Skill slug (the skill field returned by load_skill)' },
        command: { type: 'string', description: 'Command starting with an allowed executable, e.g. bash scripts/check-deps.sh or node scripts/render.mjs' },
        timeout: { type: 'number', description: 'Optional timeout in milliseconds. Default 60000, maximum 120000.' },
      },
      required: ['skill', 'command'],
    },
  },
];
