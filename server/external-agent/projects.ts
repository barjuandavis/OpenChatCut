import { projectMetaPatch } from '../../shared/project-meta-patch.ts';
import { localized } from '../ui-locale.ts';
import { randomUUID } from 'node:crypto';
import { getStoredEntry, setStoredEntry, withSerializedProjectStore } from '../plugins/project-store.ts';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.ts';

interface ProjectMeta {
  id: string;
  name: string;
  updatedAt: number;
  deletedAt?: number;
  description?: string;
}

function projectMetas(value: unknown): ProjectMeta[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is ProjectMeta => (
    !!entry
    && typeof entry === 'object'
    && typeof (entry as ProjectMeta).id === 'string'
    && typeof (entry as ProjectMeta).name === 'string'
    && typeof (entry as ProjectMeta).updatedAt === 'number'
  ));
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : fallback;
}

function emptyProject(args: Record<string, unknown>): unknown {
  const timelineId = `tl_${randomUUID()}`;
  const timeline = {
    id: timelineId,
    name: localized({ en: 'Sequence 1', zh: '序列 1' }),
    order: 0,
    fps: positiveNumber(args.fps, 30),
    width: positiveNumber(args.compositionWidth, 1920),
    height: positiveNumber(args.compositionHeight, 1080),
    items: [],
    selectedId: null,
    trackOrder: ['track_v1'],
    tracks: { track_v1: { kind: 'video' } },
  };
  return {
    version: CURRENT_PROJECT_VERSION,
    assets: [],
    mediaFolders: [],
    timelines: [timeline],
    activeTimelineId: timelineId,
  };
}

export async function listExternalProjects(includeDeleted = false): Promise<ProjectMeta[]> {
  const entry = await getStoredEntry('projects');
  return projectMetas(entry.found ? entry.value : undefined)
    .filter((project) => includeDeleted || !project.deletedAt)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function createExternalProject(
  args: Record<string, unknown>,
): Promise<ProjectMeta> {
  const name = String(args.name ?? '').trim() || 'External MCP Project';
  const description = String(args.description ?? '').trim();
  const meta: ProjectMeta = {
    id: randomUUID(),
    name,
    updatedAt: Date.now(),
    ...(description ? { description } : {}),
  };
  const projects = await listExternalProjects(true);
  await setStoredEntry(`project:${meta.id}`, emptyProject(args));
  await setStoredEntry('projects', [meta, ...projects]);
  return meta;
}

export async function updateExternalProject(projectId: string, args: Record<string, unknown>) {
  const patch = projectMetaPatch(args);
  if ('error' in patch) throw new Error(patch.error);
  return withSerializedProjectStore(async (store) => {
    const { value } = await store.readEntry('projects');
    const meta = projectMetas(value).find((entry) => entry.id === projectId);
    if (!meta || meta.deletedAt) throw new Error('Project missing or deleted');
    if (patch.name !== undefined) meta.name = patch.name;
    if (patch.description === null) delete meta.description;
    else if (patch.description !== undefined) meta.description = patch.description;
    meta.updatedAt = Date.now();
    await store.writeEntry('projects', value);
    return { ok: true, projectId, name: meta.name, description: meta.description ?? null };
  });
}
