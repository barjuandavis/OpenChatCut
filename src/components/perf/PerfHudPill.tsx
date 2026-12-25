import { useSyncExternalStore, type CSSProperties } from 'react';
import { useT } from '../../i18n/locale';
import { togglePerfHud, usePerfHudVisible } from '../../perf/perfHud';
import { formatPerfMs, fpsHealth } from '../../perf/perfView';
import { getLivePerfSnapshot, markRendererLag, subscribeLivePerfSnapshot } from '../../perf/renderer-profiler';
import { useActionFeedback } from '../../perf/useActionFeedback';
import { theme, themeAlpha } from '../../theme';
import { showAppToast } from '../../ui/appToast';
import { Icon } from '../icons';

const HEALTH_COLOR = {
  unknown: theme.textDim, healthy: theme.success, warn: theme.gold, lag: theme.danger,
} as const;
const HEALTH_LABEL = {
  unknown: 'Measuring frame rate', healthy: 'Frame rate is healthy', warn: 'Frame rate is low', lag: 'Frame rate is very low',
} as const;

/** Live performance readout. Hidden, it neither renders nor listens to the profiler. */
export function PerfHudPill({ onInspect }: { onInspect: () => void }) {
  return usePerfHudVisible() ? <Pill onInspect={onInspect} /> : null;
}

function Pill({ onInspect }: { onInspect: () => void }) {
  const t = useT();
  const { fps, recentStalls, lastStallMs, jsHeapMB } = useSyncExternalStore(subscribeLivePerfSnapshot, getLivePerfSnapshot);
  const [mark, markLag] = useActionFeedback(async () => {
    const { ok } = await markRendererLag('HUD lag mark');
    // The button only has room for "Not saved", and its tooltip never reaches keyboard users.
    if (!ok) showAppToast(t('Lag moment not saved: the performance profiler is off'), { error: true });
    return ok;
  });
  const health = fpsHealth(fps);
  const stalls = recentStalls === 1 ? t('1 stall') : t('{n} stalls', { n: recentStalls });
  return (
    // Clicking here must not take the focus: Space would then repeat the click instead of playing.
    <div role="group" aria-label={t('Live performance')} style={pill} onMouseDown={(event) => event.preventDefault()}>
      <span style={readout} title={t(HEALTH_LABEL[health])}>
        <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: HEALTH_COLOR[health] }} />
        <span style={{ minWidth: '7ch' }}>{fps ?? '–'} fps</span>
      </span>
      <span style={{ ...readout, color: recentStalls ? theme.text : theme.textDim }} title={t('Stalls during the last minute')}>
        {stalls}{recentStalls > 0 && lastStallMs !== null && ` (${t('last {time}', { time: formatPerfMs(lastStallMs) })})`}
      </span>
      {jsHeapMB !== null && <span style={{ ...readout, color: theme.textDim }} title={t('JS heap')}>{jsHeapMB} MB</span>}
      <span style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        <button type="button" className="cc-perf-hud-btn" onClick={markLag} aria-busy={mark === 'busy'}
          title={mark === 'failed' ? t('Lag moment not saved: the performance profiler is off') : t('Bookmark this moment in the performance session')}
          style={{ minWidth: 84 }}>
          <Icon name={mark === 'done' ? 'check' : 'bookmark'} size={11} />
          <span aria-live="polite">{mark === 'done' ? t('Marked') : mark === 'failed' ? t('Not saved') : t('Mark lag')}</span>
        </button>
        <button type="button" className="cc-perf-hud-btn" onClick={onInspect}
          title={t('Open performance inspector')}>{t('Inspect')}</button>
        <button type="button" className="cc-perf-hud-btn" onClick={togglePerfHud}
          title={t('Hide live performance')} aria-label={t('Hide live performance')}>
          <Icon name="x" size={12} />
        </button>
      </span>
    </div>
  );
}

const pill: CSSProperties = {
  // Under every dialog and its backdrop; those start at 60.
  position: 'fixed', right: 14, bottom: 14, zIndex: 50, pointerEvents: 'auto',
  maxWidth: 'calc(100vw - 28px)', overflowX: 'auto',
  display: 'flex', alignItems: 'center', gap: 12, padding: '3px 4px 3px 11px', borderRadius: 999,
  background: theme.panelAlt, color: theme.text, border: `0.5px solid ${theme.borderLight}`,
  boxShadow: `0 4px 14px ${themeAlpha.shadow(0.3)}`,
  fontFamily: 'Geist Mono, ui-monospace, monospace', fontSize: 11, fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap', userSelect: 'none',
};
const readout: CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 6 };
