import { useEffect, useRef, useState, useSyncExternalStore, type ChangeEvent, type RefObject } from 'react';
import { observePoster } from './posterQueue';
import { thumbKey } from './thumbKey';
import { getAgentModelSnapshot, subscribeAgentModels, type AgentModelSnapshot } from '../../agent/model-selection';
import { useT } from '../../i18n/locale';
import { loadProjectThumb, saveProjectThumb } from '../../persist/projectStore';
import type { ProjectMeta } from '../../persist/projectStoreCoordinators';

export interface DashboardProps {
  projects: ProjectMeta[];
  onOpen: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, name: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => Promise<void>;
  onExport: (id: string, name: string) => Promise<string>;
  onImport: (file: File) => Promise<string>;
}

export type DashboardDialog = 'settings' | 'shortcuts' | 'mcp' | 'cleanup';

interface RenameModel {
  editingId: string | null;
  draft: string;
  confirmId: string | null;
  setDraft: (value: string) => void;
  setConfirmId: (value: string | null) => void;
  start: (project: ProjectMeta) => void;
  commit: () => void;
  cancel: () => void;
}

interface TransferModel {
  note: string | null;
  busy: boolean;
  fileRef: RefObject<HTMLInputElement | null>;
  run: (work: Promise<string>) => Promise<void>;
  pickImport: (event: ChangeEvent<HTMLInputElement>) => void;
}

export interface DashboardModel {
  modelSnapshot: AgentModelSnapshot;
  query: string;
  normalizedQuery: string;
  visibleProjects: ProjectMeta[];
  setQuery: (value: string) => void;
  dialogs: Readonly<Record<DashboardDialog, boolean>>;
  setDialog: (dialog: DashboardDialog, open: boolean) => void;
  rename: RenameModel;
  transfer: TransferModel;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

const failedPosterKeys = new Set<string>();

export function relativeProjectTime(ms: number, translate: Translate): string {
  const seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (seconds < 60) return translate('Just now');
  if (seconds < 3600) return translate('{n} min ago', { n: Math.floor(seconds / 60) });
  if (seconds < 86400) return translate('{n} hr ago', { n: Math.floor(seconds / 3600) });
  return translate('{n} d ago', { n: Math.floor(seconds / 86400) });
}

async function renderProjectPoster(id: string, signal: AbortSignal): Promise<string | null> {
  const response = await fetch('/api/project-poster', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: id }),
    signal,
  });
  if (!response.ok) return null;
  const json = (await response.json()) as { dataUrl?: string | null };
  return typeof json.dataUrl === 'string' && json.dataUrl ? json.dataUrl : null;
}

export function useProjectPoster(project: ProjectMeta) {
  const card = useRef<HTMLDivElement>(null);
  const [poster, setPoster] = useState<string>();
  const { id, deletedAt } = project;
  const key = thumbKey(project.updatedAt);
  useEffect(() => {
    if (!card.current || deletedAt) return;
    let alive = true;
    const controller = new AbortController();
    const cancel = observePoster(card.current, async () => {
      try {
        const cached = await loadProjectThumb(id);
        if (!alive || controller.signal.aborted) return;
        if (cached?.key === key) {
          setPoster(cached.dataUrl);
          return;
        }
        const failKey = `${id}:${key}`;
        if (failedPosterKeys.has(failKey)) return;
        const dataUrl = await renderProjectPoster(id, controller.signal);
        if (!alive || controller.signal.aborted) return;
        if (!dataUrl) {
          failedPosterKeys.add(failKey);
          return;
        }
        setPoster(dataUrl);
        await saveProjectThumb(id, key, dataUrl);
      } catch {
        if (alive && !controller.signal.aborted) {
          failedPosterKeys.add(`${id}:${key}`);
        }
      }
    });
    return () => {
      alive = false;
      controller.abort();
      cancel();
    };
  }, [id, key, deletedAt]);
  return { card, poster };
}

function useProjectRename(onRename: DashboardProps['onRename']): RenameModel {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const start = (project: ProjectMeta) => {
    setEditingId(project.id);
    setDraft(project.name);
    setConfirmId(null);
  };
  const commit = () => {
    if (editingId && draft.trim()) onRename(editingId, draft.trim());
    setEditingId(null);
  };
  return { editingId, draft, confirmId, setDraft, setConfirmId, start, commit, cancel: () => setEditingId(null) };
}

function useProjectTransfer(onImport: DashboardProps['onImport']): TransferModel {
  const translate = useT();
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const run = async (work: Promise<string>) => {
    setBusy(true);
    setNote(translate('Processing…'));
    try { setNote(await work); }
    catch (error) { setNote(translate('Failed: {error}', { error: error instanceof Error ? error.message : String(error) })); }
    finally { setBusy(false); }
  };
  const pickImport = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) void run(onImport(file));
  };
  return { note, busy, fileRef, run, pickImport };
}

function useDashboardDialogs() {
  const [dialogs, setDialogs] = useState<Record<DashboardDialog, boolean>>({ settings: false, shortcuts: false, mcp: false, cleanup: false });
  const setDialog = (dialog: DashboardDialog, open: boolean) => {
    setDialogs((current) => ({ ...current, [dialog]: open }));
  };
  return { dialogs, setDialog };
}

export function useDashboardModel(props: DashboardProps): DashboardModel {
  const modelSnapshot = useSyncExternalStore(subscribeAgentModels, getAgentModelSnapshot);
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleProjects = normalizedQuery
    ? props.projects.filter((project) => project.name.toLocaleLowerCase().includes(normalizedQuery))
    : props.projects;
  const { dialogs, setDialog } = useDashboardDialogs();
  const rename = useProjectRename(props.onRename);
  const transfer = useProjectTransfer(props.onImport);
  return {
    modelSnapshot,
    query,
    normalizedQuery,
    visibleProjects,
    setQuery,
    dialogs,
    setDialog,
    rename,
    transfer,
  };
}
