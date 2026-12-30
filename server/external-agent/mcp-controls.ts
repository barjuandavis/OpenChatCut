import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { PERFORMANCE_PROFILE_TOOL } from './perf-profile.ts';

export const MCP_CONTROL_TOOLS: Tool[] = [
  {
    name: 'openchatcut_status',
    description: 'Show connected OpenChatCut editors, this transport session binding, active project lock holder/lease TTL, and capability status.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Optional project id to inspect lock ownership and remaining lease TTL.' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_projects',
    description: 'List OpenChatCut projects, newest first. Large libraries are paged: when truncated is true, call again with offset=nextOffset. Long names and descriptions are shortened.',
    inputSchema: {
      type: 'object',
      properties: {
        includeDeleted: { type: 'boolean' },
        limit: { type: 'number', description: 'Maximum projects to return. A page may hold fewer to stay within the result size limit.' },
        offset: { type: 'number', description: 'Projects to skip; use nextOffset from the previous page.' },
        editorBaseUrl: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'create_project',
    description: 'Create an empty OpenChatCut project with one active timeline and one video track. To rename an existing project use edit_project action=update with name.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        compositionWidth: { type: 'number' },
        compositionHeight: { type: 'number' },
        fps: { type: 'number' },
        editorBaseUrl: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'edit_project',
    description: 'Rename an existing project or change its description immediately without creating a duplicate. Use action=update with name or description, or json containing those fields. Defaults to the bound project.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['update'] },
        projectId: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        json: { type: 'string' },
      },
      required: ['action'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'target_project',
    description: 'Bind this MCP transport to a live browser editor, or to an existing stored project through the offline fallback.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, editorBaseUrl: { type: 'string' } },
      required: ['projectId'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'untarget_project',
    description: 'Release this MCP transport session project binding and any held offline project ownership or run leases without closing the connection.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_editor_url',
    description: 'Return the OpenChatCut editor URL for this session project or an explicitly named project.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, editorBaseUrl: { type: 'string' } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  PERFORMANCE_PROFILE_TOOL,
];

export const MCP_CONTROL_TOOL_NAMES: Record<string, true> = Object.fromEntries(
  MCP_CONTROL_TOOLS.map((tool) => [tool.name, true]),
);
