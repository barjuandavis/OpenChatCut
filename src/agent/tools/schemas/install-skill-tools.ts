import type { AgentToolSchema } from '../../tool-schema';


export const INSTALL_SKILL_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'install_skill',
    description: 'Install a GitHub skill repository, including SKILL.md, references, scripts, assets, and examples, in ~/.openchatcut/skills/<slug>/. Activate it from the library Skills panel or with /skill:<slug>. Pass a GitHub URL or owner/repo. The optional slug defaults to the SKILL.md name or repository name.',
    input_schema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'GitHub repository URL (https://github.com/owner/repo) or owner/repo' },
        slug: { type: 'string', description: 'Optional installation directory in kebab-case. Defaults to the SKILL.md frontmatter name or repository name.' },
      },
      required: ['repo'],
    },
  },
];

export const INSTALL_SKILL_TOOL_NAMES = new Set(INSTALL_SKILL_TOOL_SCHEMAS.map((t) => t.name));
