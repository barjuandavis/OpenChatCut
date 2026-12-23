import type { CSSProperties } from 'react';
import { theme } from '../../theme';
import type { ClipFocusWindow, TimelineItem } from '../../editor/types';
import { useT } from '../../i18n/locale';

export function FocusWindowsControl({ item, localFrame, fps, onChange }: {
  item: TimelineItem;
  localFrame: number;
  fps: number;
  onChange: (windows: ClipFocusWindow[] | null) => void;
}) {
  const t = useT();
  const windows = item.focusWindows ?? [];
  const inputStyle: CSSProperties = {
    background: theme.bg,
    color: theme.text,
    border: `0.5px solid ${theme.borderLight}`,
    borderRadius: 4,
    padding: '2px 5px',
    fontSize: 11,
  };

  const addAtPlayhead = () => {
    const start = Math.max(0, Math.min(item.durationInFrames - 1, localFrame));
    const end = Math.min(item.durationInFrames, start + Math.max(15, Math.round(fps * 1.5)));
    onChange([...windows, { startFrame: start, endFrame: Math.max(start + 1, end), liftPx: 8, outlineColor: '#2F5BEA', elevation: 'lift' }]);
  };

  const update = (idx: number, patch: Partial<ClipFocusWindow>) => {
    const next = windows.map((w, i) => (i === idx ? { ...w, ...patch } : w));
    onChange(next);
  };

  const remove = (idx: number) => {
    const next = windows.filter((_, i) => i !== idx);
    onChange(next.length ? next : null);
  };

  return (
    <div className="cc-insp-stack" style={{ gap: 6 }}>
      <button type="button" className="cc-insp-btn" style={{ width: '100%', fontSize: 11 }} onClick={addAtPlayhead}>
        + {t('Add focus window at playhead')}
      </button>
      {windows.length === 0 && (
        <div className="cc-insp-muted" style={{ fontSize: 10.5 }}>
          {t('Highlight this clip over specific frame spans without splitting.')}
        </div>
      )}
      {windows.map((w, idx) => (
        <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 5, padding: 6, borderRadius: 4, border: `0.5px solid ${theme.border}` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5, color: theme.textDim }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
              {t('In')}
              <input type="number" min={0} max={item.durationInFrames - 1} value={w.startFrame} onChange={(e) => update(idx, { startFrame: Math.max(0, Number(e.target.value)) })} style={{ ...inputStyle, width: 48 }} />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
              {t('Out')}
              <input type="number" min={w.startFrame + 1} max={item.durationInFrames} value={w.endFrame} onChange={(e) => update(idx, { endFrame: Math.max(w.startFrame + 1, Number(e.target.value)) })} style={{ ...inputStyle, width: 48 }} />
            </label>
            <button type="button" title={t('Remove')} onClick={() => remove(idx)} style={{ marginLeft: 'auto', background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer' }}>×</button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 10.5, color: theme.textDim }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              {t('Lift')}
              <input type="number" min={0} max={64} step={2} value={w.liftPx ?? 8} onChange={(e) => update(idx, { liftPx: Number(e.target.value) })} style={{ ...inputStyle, width: 42 }} />
              px
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              {t('Outline')}
              <input type="color" value={/^#[\da-f]{6}$/i.test(w.outlineColor ?? '') ? w.outlineColor : '#2F5BEA'} onChange={(e) => update(idx, { outlineColor: e.target.value })} />
            </label>
          </div>
        </div>
      ))}
    </div>
  );
}
