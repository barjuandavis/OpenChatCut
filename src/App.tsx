
import { Suspense, useState } from 'react';
import { useT } from './i18n/locale';
import {
  useAgentBackendSync,
  useAppRoute,
  useProjects,
} from './app/appShell';
import { AppSplash, DashboardRoute, EditorRoute } from './app/AppViews';
import { SettingsDialog } from './components/dashboard/dashboardDialogs';
import { PerfHudPill } from './components/perf/PerfHudPill';
import { useInferenceWarmup } from './hooks/useInferenceWarmup';
import { useLagMarkShortcut } from './hooks/useLagMarkShortcut';
import { useUiScaleShortcuts } from './hooks/useUiScaleShortcuts';
import { usePerfHudShortcut } from './perf/perfHud';

export default function App() {
  const t = useT();
  const route = useAppRoute();
  useAgentBackendSync();
  // No warmup where the editor can't open (insecure context, see editorAccess).
  useInferenceWarmup(route.name === 'editor' && window.isSecureContext);
  useUiScaleShortcuts();
  useLagMarkShortcut();
  usePerfHudShortcut();
  const [inspecting, setInspecting] = useState(false);
  const { projects, refresh } = useProjects();

  if (!projects) return <AppSplash text={t('Loading…')} />;
  return (
    <>
      {route.name === 'editor'
        ? <EditorRoute route={route} projects={projects} refresh={refresh} />
        : <DashboardRoute projects={projects} refresh={refresh} />}
      <PerfHudPill onInspect={() => setInspecting(true)} />
      {/* The HUD spans both views, so its Inspect opens a settings dialog of its own. */}
      <Suspense fallback={null}>
        {inspecting && <SettingsDialog initialVendor="performance" onClose={() => setInspecting(false)} />}
      </Suspense>
    </>
  );
}
