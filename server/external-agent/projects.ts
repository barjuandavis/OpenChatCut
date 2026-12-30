import { projectMetaPatch } from '../../shared/project-meta-patch.ts';
import { localized } from '../ui-locale.ts';
import { randomUUID } from 'node:crypto';
import { getStoredEntry, setStoredEntry, withSerializedProjectStore } from '../plugins/project-store.ts';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.ts';
import { TOOL_ARTIFACT_THRESHOLD } from '../../src/agent/runtime-ledger.ts';

/** Row budget for one list_projects page; the slack covers the page metadata. */
const PROJECT_PAGE_CHARS = TOOL_ARTIFACT_THRESHOLD - 500;
const PROJECT_TEXT_CHARS = 200;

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

function clipText(text: string): string {
  return text.length > PROJECT_TEXT_CHARS ? `${text.slice(0, PROJECT_TEXT_CHARS)}…` : text;
}

/** One list_projects page, cut by `limit` or by the MCP result size, whichever comes first. */
export async function listExternalProjectPage(
  args: Record<string, unknown>,
  editorUrl: (projectId: string) => string,
) {
  const projects = await listExternalProjects(args.includeDeleted === true);
  const offset = positiveNumber(args.offset, 0);
  const limit = Math.max(1, positiveNumber(args.limit, projects.length));
  const result: Array<ProjectMeta & { editorUrl: string }> = [];
  let chars = 0;
  for (const project of projects.slice(offset, offset + limit)) {
    const row = {
      ...project,
      name: clipText(project.name),
      ...(typeof project.description === 'string' ? { description: clipText(project.description) } : {}),
      editorUrl: editorUrl(project.id),
    };
    chars += JSON.stringify(row).length + 1;
    if (result.length && chars > PROJECT_PAGE_CHARS) break;
    result.push(row);
  }
  const end = offset + result.length;
  const truncated = end < projects.length;
  return { result, totalCount: projects.length, offset, truncated, nextOffset: truncated ? end : null };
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
