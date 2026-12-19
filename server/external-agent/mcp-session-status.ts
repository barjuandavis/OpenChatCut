import type { SpeechProviderReadiness } from '../key-probes.ts';
import type { ProjectEditLockStatus } from './project-edit-ownership.ts';

export interface McpSessionStatusInput {
  connectedProjectIds: string[];
  editors: unknown[];
  binding: unknown;
  bindingMode: 'browser' | 'offline' | null;
  projectLock?: ProjectEditLockStatus | null;
  toolCount: number;
  exposure: Record<string, unknown>;
  build?: { version: string; uptimeSeconds: number };
  speechCapabilities?: {
    localVoiceToolAvailable: boolean;
    providers: SpeechProviderReadiness[];
  };
}

export function mcpSessionStatus(input: McpSessionStatusInput): Record<string, unknown> {
  const serverDirect = input.bindingMode === 'offline'
    || (!input.bindingMode && !input.connectedProjectIds.length);
  return {
    connectedProjectIds: input.connectedProjectIds,
    editors: input.editors,
    sessionBinding: input.binding,
    bindingMode: input.bindingMode,
    ...(input.projectLock ? { projectLock: input.projectLock } : {}),
    ...(input.build ? { build: input.build } : {}),
    ...(input.speechCapabilities ? { speechCapabilities: input.speechCapabilities } : {}),
    availableToolTier: serverDirect ? 'server-direct' : 'browser',
    offlineFallback: 'Target an existing stored project with no browser owner, then begin with approvalMode="auto".',
    browserRequiredFor: [
      'visual/canvas inspection',
      'generation',
      'upload',
      'network',
      'preset',
      'render',
      'export',
      'manual approval',
    ],
    toolCount: input.toolCount,
    ...input.exposure,
  };
}
