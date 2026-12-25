import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  formatPerfSummaryMarkdown, markMoment, type PerfEvent, type PerfHotspot, type PerfLayer, type PerfSessionSummary,
} from '../../../shared/perf-profiler';
import { downloadBlob } from '../../export/exportFiles';
import { useT } from '../../i18n/locale';
import { togglePerfHud, usePerfHudVisible } from '../../perf/perfHud';
import {
  STALL_LABELS, describePerfEvent, diagnosePerfSummary, formatPerfClock, formatPerfDuration, formatPerfMs, formatPerfOffset, formatPerfSize,
  overlapsMoment,
} from '../../perf/perfView';
import { markRendererLag } from '../../perf/renderer-profiler';
import { useActionFeedback } from '../../perf/useActionFeedback';
import { theme } from '../../theme';
import { Icon, type IconName } from '../icons';
import { Switch } from './settingsVendorPane';
import { browseBtn, fieldCardBox, input, pane, select, sourceTag } from './settingsVendorPane.styles';

const WINDOW_SEC = 10;
const MAX_NAMED = 3;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);

interface SessionList {
  currentSessionId: string | null;
  enabled: boolean;
  sessions: Array<{ sessionId: string; startedAt: number; durationMs: number; sizeBytes: number; stallCount: number }>;
}

/** GET a profiler endpoint. A new version refetches while the previous answer stays on screen. */
function usePerfData<T>(url: string | null, version = 0): { data: T | null; error: string | null; loading: boolean } {
  const [state, setState] = useState<{ url: string | null; version: number; data: T | null; error: string | null }>(
    { url: null, version: 0, data: null, error: null },
  );
  useEffect(() => {
    if (!url) return;
    let alive = true;
    const settle = (data: T | null, error: string | null) => {
      if (alive) setState({ url, version, data, error });
    };
    void (async () => {
      const response = await fetch(url);
      const body = await response.json() as T & { error?: string };
      if (response.ok) settle(body, null);
      else settle(null, body.error ?? `HTTP ${response.status}`);
    })().catch((error: unknown) => settle(null, error instanceof Error ? error.message : String(error)));
    return () => { alive = false; };
  }, [url, version]);
  const current = state.url === url;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: url !== null && !(current && state.version === version),
  };
}

export function PerformanceSettingsTab() {
  const t = useT();
  const [version, setVersion] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const hudVisible = usePerfHudVisible();
  const list = usePerfData<SessionList>('/api/perf/sessions', version);
  const sessions = list.data?.sessions ?? [];
  const liveId = list.data?.currentSessionId ?? null;
  const sessionId = picked ?? liveId ?? sessions[0]?.sessionId ?? null;
  const summary = usePerfData<PerfSessionSummary>(
    sessionId && `/api/perf/summary?sessionId=${encodeURIComponent(sessionId)}`, version,
  );
  const refresh = () => setVersion((value) => value + 1);

  const mark = async (): Promise<boolean> => {
    const { ok } = await markRendererLag(note.trim() || undefined);
    if (ok) {
      setNote('');
      // A bookmark always goes to the running session, so show it there.
      setPicked(null);
      refresh();
    }
    return ok;
  };
  const copyReport = async (): Promise<boolean> => {
    if (!summary.data) return false;
    await navigator.clipboard.writeText(formatPerfSummaryMarkdown(summary.data));
    return true;
  };
  const exportTrace = async (): Promise<boolean> => {
    if (!sessionId) return false;
    const response = await fetch(`/api/perf/export?sessionId=${encodeURIComponent(sessionId)}&format=perfetto`);
    if (!response.ok) return false;
    downloadBlob(await response.blob(), `openchatcut-trace-${sessionId}.json`);
    return true;
  };
  const [marking, runMark] = useActionFeedback(mark);

  const error = list.error ?? summary.error;
  const recording = list.data?.enabled ?? true;
  return (
    <div style={{ ...pane, gap: 16 }}>
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon name="clock" size={16} />
          <b style={{ fontSize: 13 }}>{t('Performance')}</b>
          {list.data && (
            <span style={{ fontSize: 11, color: recording ? theme.success : theme.textDim }}>
              {recording ? t('Recording is on') : t('Recording is off')}
            </span>
          )}
        </div>
        <div style={{ fontSize: 11.5, color: theme.textDim, marginTop: 3, paddingLeft: 24 }}>
          {recording
            ? t('Every session is timed on this computer, so you can see what was running when the app froze.')
            : t('Remove OPENCHATCUT_PROFILER=0 from the environment and restart to record new sessions.')}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={toolbar}>
          <select aria-label={t('Session')} value={sessionId ?? ''} disabled={!sessions.length}
            onChange={(event) => setPicked(event.target.value)} style={{ ...select, cursor: sessions.length ? 'pointer' : 'default', outline: undefined, flex: '1 1 220px', width: 0 }}>
            {!sessions.length && <option value="">{t('No recorded sessions')}</option>}
            {sessions.map((session) => (
              <option key={session.sessionId} value={session.sessionId}>
                {[
                  ...(session.sessionId === liveId ? [t('Current session')] : []),
                  new Date(session.startedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }),
                  formatPerfDuration(session.durationMs),
                  session.stallCount === 1 ? t('1 stall') : t('{n} stalls', { n: session.stallCount }),
                  formatPerfSize(session.sizeBytes),
                ].join(' · ')}
              </option>
            ))}
          </select>
          <button type="button" onClick={refresh} style={browseBtn} aria-busy={list.loading || summary.loading}>
            {list.loading || summary.loading ? t('Refreshing…') : t('Refresh')}
          </button>
          <ActionButton icon="copy" label={t('Copy agent report')} done={t('Copied')} failed={t('Copy failed')}
            disabled={!summary.data} action={copyReport} />
          <ActionButton icon="download" label={t('Export Perfetto trace')} done={t('Exported')} failed={t('Export failed')}
            disabled={!summary.data} action={exportTrace} />
        </div>
        <form style={toolbar} onSubmit={(event) => { event.preventDefault(); runMark(); }}>
          <input value={note} onChange={(event) => setNote(event.target.value)} maxLength={160} disabled={!recording}
            aria-label={t('Bookmark note')} placeholder={t('What were you doing? (optional)')}
            style={{ ...input, outline: undefined, flex: '1 1 180px', width: 0 }} />
          <button type="submit" disabled={!recording} aria-busy={marking === 'busy'}
            style={{ ...actionBtn, ...pressable(recording), minWidth: 116 }}>
            <Icon name={marking === 'done' ? 'check' : 'bookmark'} size={12} />
            <span aria-live="polite">{marking === 'done' ? t('Marked') : marking === 'failed' ? t('Not saved') : t('Mark lag now')}</span>
          </button>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Switch on={hudVisible} onToggle={togglePerfHud}>{t('Live HUD')}</Switch>
            <kbd style={sourceTag}>{IS_MAC ? '⌘⇧P' : 'Ctrl+Shift+P'}</kbd>
          </span>
        </form>
      </div>

      {error ? <p role="alert" style={{ ...quiet, color: theme.danger }}>{t('Could not load the performance data: {error}', { error })}</p>
        : summary.data ? <SessionReport key={summary.data.sessionId} summary={summary.data} />
          : <p style={quiet}>{list.data && !sessionId ? t('Nothing has been recorded yet.') : t('Loading…')}</p>}
    </div>
  );
}

function ActionButton({ icon, label, done, failed, disabled, action }: {
  icon: IconName; label: string; done: string; failed: string; disabled: boolean; action: () => Promise<boolean>;
}) {
  const [state, run] = useActionFeedback(action);
  return (
    <button type="button" onClick={run} disabled={disabled} aria-busy={state === 'busy'}
      style={{ ...actionBtn, ...pressable(!disabled) }}>
      <Icon name={state === 'done' ? 'check' : icon} size={12} />
      {/* The idle label keeps its room, so the feedback does not move the toolbar. */}
      <span aria-live="polite" style={{ display: 'grid', textAlign: 'left' }}>
        <span style={{ gridArea: '1 / 1', visibility: state === 'done' || state === 'failed' ? 'hidden' : 'visible' }}>{label}</span>
        {(state === 'done' || state === 'failed') && <span style={{ gridArea: '1 / 1' }}>{state === 'done' ? done : failed}</span>}
      </span>
    </button>
  );
}

function SessionReport({ summary }: { summary: PerfSessionSummary }) {
  const t = useT();
  const { fps, jsHeapMB, rssMB } = summary.resources;
  const diagnosis = diagnosePerfSummary(summary, t);
  const mb = (value: number | undefined) => (value === undefined ? '–' : Math.round(value).toLocaleString());
  return (
    <>
      <Section title={t('Diagnosis')}>
        <div style={fieldCardBox}>
          {!diagnosis.length ? (
            <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12 }}>
              <span style={{ color: theme.success, display: 'inline-flex' }}><Icon name="check" size={14} /></span>
              {t('No bottlenecks recorded in this session.')}
            </span>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, lineHeight: 1.65, overflowWrap: 'anywhere' }}>
              {diagnosis.map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
        </div>
      </Section>

      <dl style={kpis}>
        <Kpi label={t('Duration')} value={formatPerfDuration(summary.durationMs)} />
        <Kpi label={t('Total stalls')} value={summary.stalls.total.toLocaleString()} />
        <Kpi label={t('Peak JS heap / RSS')}
          title={t('Most memory used by the editor page (JS heap) and by the main app process (RSS)')}
          value={`${mb(jsHeapMB?.peak)} / ${mb(rssMB?.peak)} MB`} />
        <Kpi label={t('Average / lowest FPS')} value={fps ? `${Math.round(fps.avg)} / ${Math.round(fps.min)}` : '–'} />
        <Kpi label={t('Bookmarks')} value={summary.marks.length.toLocaleString()} />
      </dl>

      <Section title={t('Slowest operations')}>
        {summary.hotspots.length ? <HotspotTable hotspots={summary.hotspots} />
          : <p style={quiet}>{t('No timed operations in this session.')}</p>}
      </Section>

      <Moments summary={summary} />
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 7, minWidth: 0 }}>
      <h3 style={{ margin: 0, fontSize: 12, fontWeight: 600 }}>{title}</h3>
      {children}
    </section>
  );
}

function Kpi({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div title={title}>
      <dt style={{ fontSize: 10.5, color: theme.textDim }}>{label}</dt>
      <dd style={{ margin: '2px 0 0', fontSize: 13.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{value}</dd>
    </div>
  );
}

function LayerBadge({ layer }: { layer: PerfLayer | null }) {
  return layer ? <span style={{ ...sourceTag, color: theme.textMuted }}>{layer}</span> : null;
}

function HotspotTable({ hotspots }: { hotspots: PerfHotspot[] }) {
  const t = useT();
  const numeric: Array<[label: string, title?: string]> = [
    [t('Count')], [t('Errors')],
    ['p50', t('Median: half of the runs finished within this time')],
    ['p95', t('95% of the runs finished within this time')],
    [t('Max')], [t('Total')],
  ];
  return (
    <div role="region" aria-label={t('Slowest operations')} tabIndex={0} style={{ ...scrollBox, maxHeight: 264 }}>
      <table style={{ ...table, minWidth: 620 }}>
        <thead><tr>
          <th scope="col" style={th}>{t('Layer')}</th>
          <th scope="col" style={th}>{t('Operation')}</th>
          {numeric.map(([label, title]) => <th key={label} scope="col" title={title} style={{ ...th, textAlign: 'right' }}>{label}</th>)}
        </tr></thead>
        <tbody>
          {hotspots.map((spot) => (
            <tr key={`${spot.layer}/${spot.cat}/${spot.op}`}>
              <td style={td}><LayerBadge layer={spot.layer} /></td>
              <td style={{ ...td, ...clipped, maxWidth: 230 }} title={`${spot.cat} ${spot.op}`}>
                <span style={{ color: theme.textDim }}>{spot.cat}</span> {spot.op}
              </td>
              <td style={num}>{spot.count.toLocaleString()}</td>
              <td style={{ ...num, color: spot.errorCount ? theme.danger : theme.textDim }}>{spot.errorCount}</td>
              <td style={num}>{formatPerfMs(spot.p50Ms)}</td>
              <td style={num}>{formatPerfMs(spot.p95Ms)}</td>
              <td style={num}>{formatPerfMs(spot.maxMs)}</td>
              <td style={{ ...num, fontWeight: 600 }}>{formatPerfMs(spot.totalMs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface Moment { id: string; at: number; durMs?: number; title: string; layer: PerfLayer | null; icon?: IconName }

function Moments({ summary }: { summary: PerfSessionSummary }) {
  const t = useT();
  const [open, setOpen] = useState<string | null>(null);
  const marks: Moment[] = summary.marks.map((mark) => ({
    id: `mark-${mark.index}`, at: markMoment(mark), title: mark.note ?? t('No note'), layer: null, icon: 'bookmark',
  }));
  const stalls: Moment[] = summary.stalls.worst.map(({ t: at, layer, kind, durMs }, index) => ({
    id: `stall-${at}-${layer}-${kind}-${index}`, at, durMs, title: t(STALL_LABELS[kind]), layer,
  }));
  const rows = (moments: Moment[]) => (
    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
      {moments.map((moment) => (
        <li key={moment.id}>
          <button type="button" className="cc-perf-moment" aria-expanded={open === moment.id}
            onClick={() => setOpen(open === moment.id ? null : moment.id)} style={momentRow}>
            <span style={{ display: 'inline-flex', color: theme.textDim, transform: open === moment.id ? 'none' : 'rotate(-90deg)' }}>
              <Icon name="chevronDown" size={12} />
            </span>
            {moment.icon && <span style={{ display: 'inline-flex', color: theme.textMuted }}><Icon name={moment.icon} size={12} /></span>}
            <span style={{ ...clipped, flex: 1 }}>{moment.title}</span>
            <LayerBadge layer={moment.layer} />
            <span style={{ color: theme.textDim }}>{formatPerfClock(moment.at)}</span>
            {!moment.icon && <span style={{ minWidth: 58, textAlign: 'right' }}>{moment.durMs === undefined ? '–' : formatPerfMs(moment.durMs)}</span>}
          </button>
          {open === moment.id && <MomentTimeline sessionId={summary.sessionId} from={moment.at} durMs={moment.durMs ?? 0} />}
        </li>
      ))}
    </ul>
  );
  return (
    <>
      <Section title={t('Lag bookmarks')}>
        {marks.length ? rows(marks) : <p style={quiet}>{t('When the app lags, press {keys} to bookmark the moment.', { keys: IS_MAC ? '⌘⇧M' : 'Ctrl+Shift+M' })}</p>}
      </Section>
      <Section title={t('Worst stalls')}>
        {stalls.length ? rows(stalls) : <p style={quiet}>{t('No stalls in this session.')}</p>}
      </Section>
    </>
  );
}

/** Everything every layer recorded around one moment, opened at that moment. */
function MomentTimeline({ sessionId, from, durMs }: { sessionId: string; from: number; durMs: number }) {
  const t = useT();
  const scroller = useRef<HTMLDivElement>(null);
  const { data, error } = usePerfData<{ events: PerfEvent[] }>(
    `/api/perf/window?sessionId=${encodeURIComponent(sessionId)}&aroundTs=${from}&windowSec=${WINDOW_SEC}`,
  );
  useLayoutEffect(() => {
    const row = scroller.current?.querySelector<HTMLElement>('[data-anchor]');
    if (scroller.current && row) scroller.current.scrollTop = row.offsetTop - 84;
  }, [data]);
  if (error) return <p role="alert" style={{ ...quiet, ...timelineNote, color: theme.danger }}>{t('Could not load the performance data: {error}', { error })}</p>;
  if (!data) return <p style={{ ...quiet, ...timelineNote }}>{t('Loading…')}</p>;
  const anchor = data.events.findIndex((event) => event.t >= from);
  const during = data.events.map((event) => overlapsMoment(event, from, from + durMs));
  // Named above the list: the longest ones often began far above the row it opens at.
  const running = data.events.filter((event, index) => event.type === 'span' && during[index])
    .map(describePerfEvent).sort((a, b) => (b.durMs ?? 0) - (a.durMs ?? 0));
  const names = running.slice(0, MAX_NAMED).map((view) => `${view.layer} ${view.label} (${formatPerfMs(view.durMs ?? 0)})`).join(', ');
  return (
    <div style={{ padding: '4px 0 10px' }}>
      <p style={{ ...quiet, ...timelineNote }}>
        {!running.length ? t('No timed operation was running at this moment.')
          : running.length > MAX_NAMED ? t('Running at this moment: {names} and {n} more', { names, n: running.length - MAX_NAMED })
            : t('Running at this moment: {names}', { names })}
      </p>
      <div ref={scroller} role="region" aria-label={t('Events around this moment')} tabIndex={0}
        style={{ ...scrollBox, position: 'relative', maxHeight: 260 }}>
        <table style={{ ...table, tableLayout: 'fixed', minWidth: 620 }}>
          <thead><tr>
            <th scope="col" style={{ ...th, width: 74, textAlign: 'right' }}>{t('Offset')}</th>
            <th scope="col" style={{ ...th, width: 76 }}>{t('Layer')}</th>
            <th scope="col" style={th}>{t('Event')}</th>
            <th scope="col" style={{ ...th, width: 74, textAlign: 'right' }}>{t('Duration')}</th>
            <th scope="col" style={th}>{t('Details')}</th>
          </tr></thead>
          <tbody>
            {data.events.map((event, index) => {
              const view = describePerfEvent(event);
              return (
                <tr key={index} data-anchor={index === anchor || undefined}
                  style={{ background: during[index] ? theme.hover : undefined, color: during[index] ? theme.text : theme.textMuted }}>
                  <td style={num}>{formatPerfOffset(event.t - from)}</td>
                  <td style={td}><LayerBadge layer={view.layer} /></td>
                  <td style={{ ...td, ...clipped, fontWeight: event.type === 'stall' ? 600 : undefined }} title={event.type === 'span' ? view.label : t(view.label)}>
                    {view.failed && <span style={{ color: theme.danger }}>{t('Failed')} </span>}{event.type === 'span' ? view.label : t(view.label)}
                  </td>
                  <td style={num}>{view.durMs === undefined ? '' : formatPerfMs(view.durMs)}</td>
                  <td style={{ ...td, ...clipped }} title={view.detail}>{view.detail}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const toolbar: CSSProperties = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 };
const actionBtn: CSSProperties = {
  ...browseBtn, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
};
const pressable = (enabled: boolean): CSSProperties => ({ cursor: enabled ? 'pointer' : 'default', opacity: enabled ? 1 : 0.5 });
const quiet: CSSProperties = { margin: 0, fontSize: 11.5, color: theme.textDim };
const timelineNote: CSSProperties = { padding: '4px 8px 6px', color: theme.textMuted, overflowWrap: 'anywhere' };
const kpis: CSSProperties = {
  margin: 0, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))', gap: '10px 16px',
  padding: '10px 0', borderTop: `0.5px solid ${theme.border}`, borderBottom: `0.5px solid ${theme.border}`,
};
const scrollBox: CSSProperties = {
  overflow: 'auto', background: theme.bg, border: `0.5px solid ${theme.border}`, borderRadius: 4,
};
const table: CSSProperties = { width: '100%', borderCollapse: 'separate', borderSpacing: 0, fontSize: 11 };
const th: CSSProperties = {
  position: 'sticky', top: 0, background: theme.panelAlt, color: theme.textMuted, fontWeight: 500,
  textAlign: 'left', padding: '5px 9px', whiteSpace: 'nowrap', borderBottom: `0.5px solid ${theme.border}`,
};
const td: CSSProperties = { padding: '4px 9px', whiteSpace: 'nowrap' };
const num: CSSProperties = { ...td, textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
const clipped: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };
const momentRow: CSSProperties = {
  font: 'inherit', fontSize: 11.5, fontVariantNumeric: 'tabular-nums', display: 'flex', alignItems: 'center', gap: 8,
  width: '100%', padding: '5px 8px', border: 'none', borderRadius: 4, color: theme.text, cursor: 'pointer', textAlign: 'left',
};
