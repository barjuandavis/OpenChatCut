import { lazy, startTransition, Suspense, useEffect, useState } from 'react';
import { Dashboard } from '../components/Dashboard';
import type { ProjectDoc } from '../editor/types';
import { useT } from '../i18n/locale';
import { loadProjectForEditing, renameProject } from '../persist/projectStore';
import type { ProjectMeta } from '../persist/projectStoreCoordinators';
import { recordRendererProject, startRendererSpan } from '../perf/renderer-profiler';
import { theme } from '../theme';
import { AppToastHost } from '../ui/AppToastHost';
import { emptyProjectDoc, navigateTo, type AppRoute } from './appShell';
import { editorAccess } from './editorAccess';
import { EditorErrorBoundary, SecureContextRequiredView } from './EditorGuards';
import { useDashboardActions } from './useDashboardActions';

const loadEditorChunk = () => import('../Editor');
const Editor = lazy(loadEditorChunk);

export function AppSplash({ text }: { text: string }) {
  return (
    <div style={{
      height: '100vh', display: 'grid', placeItems: 'center', background: theme.bg,
      color: theme.textDim, fontFamily: 'Geist, system-ui, sans-serif', fontSize: 13,
    }}>
      {text}
    </div>
  );
}

interface EditorLoaderProps {
  meta: ProjectMeta;
  onHome: () => void;
  onRename: (name: string) => void;
}

type EditorLoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; doc: ProjectDoc; onReady: () => void }
  | { kind: 'unreadable' };

/** Sits next to the lazy Editor, so its effect runs once the editor itself has mounted. */
function EditorReady({ onReady }: { onReady: () => void }) {
  useEffect(() => { onReady(); }, [onReady]);
  return null;
}

function EditorLoader({ meta, onHome, onRename }: EditorLoaderProps) {
  const t = useT();
  const [load, setLoad] = useState<EditorLoadState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    recordRendererProject(meta.id);
    return () => recordRendererProject(null);
  }, [meta.id]);
  useEffect(() => {
    let alive = true;
    const endSpan = startRendererSpan('project', 'open');
    setLoad({ kind: 'loading' });
    // Fetch the lazy Editor bundle concurrently with project hydration instead of waiting for a waterfall.
    void loadEditorChunk();
    void loadProjectForEditing(meta.id).then((result) => {
      if (!alive) return;
      // "missing" opens a legitimately empty project; "unreadable" must block
      // the editor — opening it empty would let autosave overwrite real data.
      if (result.status !== 'unreadable') {
        const doc = result.status === 'ok' ? result.doc : emptyProjectDoc();
        // A transition renders the editor tree in short slices; the splash stays up and
        // responsive meanwhile instead of freezing for one long mount task.
        startTransition(() => setLoad({ kind: 'ready', doc, onReady: endSpan }));
      } else {
        endSpan(false);
        setLoad({ kind: 'unreadable' });
      }
    });
    return () => { alive = false; };
  }, [meta.id, attempt]);
  if (load.kind === 'loading') return <AppSplash text={t('Loading project…')} />;
  if (load.kind === 'unreadable') {
    return (
      <div style={{
        height: '100vh', display: 'grid', placeItems: 'center', background: theme.bg,
        fontFamily: 'Geist, system-ui, sans-serif',
      }}>
        <div style={{ display: 'grid', gap: 10, justifyItems: 'center', maxWidth: 420, textAlign: 'center' }}>
          <b style={{ color: theme.text, fontSize: 14 }}>{t('Project data is temporarily unreadable')}</b>
          <span style={{ color: theme.textDim, fontSize: 12.5, lineHeight: 1.6 }}>
            {t('Opening was stopped to avoid overwriting your saved work. The data is still in local storage — try again shortly.')}
          </span>
          <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              style={{
                padding: '6px 14px', borderRadius: 6, border: `0.5px solid ${theme.border}`,
                background: theme.accent, color: theme.bg, fontSize: 12.5, cursor: 'pointer',
              }}
            >
              {t('Retry')}
            </button>
            <button
              type="button"
              onClick={onHome}
              style={{
                padding: '6px 14px', borderRadius: 6, border: `0.5px solid ${theme.border}`,
                background: 'transparent', color: theme.text, fontSize: 12.5, cursor: 'pointer',
              }}
            >
              {t('Back to projects')}
            </button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <EditorErrorBoundary translate={t} onHome={onHome}>
      <Suspense fallback={<AppSplash text={t('Loading editor…')} />}>
        <Editor initial={load.doc} project={meta} onHome={onHome} onRename={onRename} />
        <EditorReady onReady={load.onReady} />
      </Suspense>
    </EditorErrorBoundary>
  );
}

interface EditorRouteProps {
  route: Extract<AppRoute, { name: 'editor' }>;
  projects: ProjectMeta[];
  refresh: () => Promise<void>;
}

export function EditorRoute({ route, projects, refresh }: EditorRouteProps) {
  const t = useT();
  const meta = projects.find((project) => project.id === route.id);
  if (!meta) {
    navigateTo('#/');
    return <AppSplash text={t('Project not found, going back…')} />;
  }
  // Decide before the editor chunk is requested: outside a secure context it cannot run.
  const access = editorAccess(window.isSecureContext, window.location.origin);
  if (access.kind === 'insecure-context') {
    return <SecureContextRequiredView origin={access.origin} translate={t} onHome={() => navigateTo('#/')} />;
  }
  return (
    <EditorLoader
      key={meta.id}
      meta={meta}
      onHome={() => navigateTo('#/')}
      onRename={async (name) => { await renameProject(meta.id, name); refresh(); }}
    />
  );
}

export function DashboardRoute({
  projects,
  refresh,
}: {
  projects: ProjectMeta[];
  refresh: () => Promise<void>;
}) {
  useEffect(() => {
    const idleWindow = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (idleWindow.requestIdleCallback) {
      const id = idleWindow.requestIdleCallback(() => { void loadEditorChunk(); }, { timeout: 2_000 });
      return () => idleWindow.cancelIdleCallback?.(id);
    }
    const timer = setTimeout(() => { void loadEditorChunk(); }, 1_200);
    return () => clearTimeout(timer);
  }, []);
  const actions = useDashboardActions(refresh);
  return (
    <>
      <Dashboard projects={projects} {...actions} />
      <AppToastHost />
    </>
  );
}
