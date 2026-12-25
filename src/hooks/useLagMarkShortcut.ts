import { useEffect } from 'react';
import { t } from '../i18n/locale';
import { markRendererLag } from '../perf/renderer-profiler';
import { showAppToast } from '../ui/appToast';

/**
 * Ctrl/Cmd + Shift + M marks "it lagged just now" in the performance session.
 * Works while typing too: the chord produces no text and no catalog action uses it.
 */
export function useLagMarkShortcut(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.altKey || !event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'm') return;
      event.preventDefault();
      // Confirm at once: when the app lags, the server may be what is slow to answer.
      showAppToast(t('Lag moment marked'), { ms: 1_800 });
      void markRendererLag('Manual lag mark').then(({ ok }) => {
        if (!ok) showAppToast(t('Lag moment not saved: the performance profiler is off'), { error: true });
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
