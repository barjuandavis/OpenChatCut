import type { CSSProperties } from 'react';
import { theme } from '../../theme';
import type { TemplateCue } from '../../template-host/occMotion';
import { useT } from '../../i18n/locale';

function readCues(raw: unknown): TemplateCue[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const e = entry as Record<string, unknown>;
    const atFrame = typeof e.atFrame === 'number' && Number.isFinite(e.atFrame) ? Math.max(0, Math.round(e.atFrame)) : 0;
    const state = e.state && typeof e.state === 'object' && !Array.isArray(e.state)
      ? { ...(e.state as Record<string, unknown>) }
      : {};
    return [{
      atFrame,
      ...(typeof e.label === 'string' ? { label: e.label } : {}),
      state,
    }];
  });
}

export function TemplateCuesField({ value, onChange, localFrame, onSeekLocal }: {
  value: unknown;
  onChange: (next: TemplateCue[]) => void;
  localFrame?: number;
  onSeekLocal?: (frame: number) => void;
}) {
  const t = useT();
  const cues = readCues(value);
  const inputStyle: CSSProperties = {
    background: theme.bg,
    color: theme.text,
    border: `0.5px solid ${theme.borderLight}`,
    borderRadius: 4,
    padding: '2px 5px',
    fontSize: 11,
  };

  const updateCue = (idx: number, patch: Partial<TemplateCue>) => {
    const next = cues.map((c, i) => (i === idx ? { ...c, ...patch } : c));
    onChange(next);
  };

  const updateStateKey = (idx: number, key: string, rawVal: string, prevVal: unknown) => {
    const cue = cues[idx]!;
    let nextVal: unknown = rawVal;
    if (typeof prevVal === 'number') {
      const n = Number(rawVal);
      if (Number.isFinite(n)) nextVal = n;
    } else if (typeof prevVal === 'boolean') {
      nextVal = rawVal === 'true';
    }
    updateCue(idx, { state: { ...cue.state, [key]: nextVal } });
  };

  const addCueAtPlayhead = () => {
    const frame = Math.max(0, Math.round(localFrame ?? 0));
    const seedState = cues.length ? { ...cues[cues.length - 1]!.state } : {};
    onChange([...cues, { atFrame: frame, label: `Cue ${cues.length + 1}`, state: seedState }]);
  };

  const removeCue = (idx: number) => {
    onChange(cues.filter((_, i) => i !== idx));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
      <button type="button" className="cc-insp-btn" style={{ width: '100%', fontSize: 11 }} onClick={addCueAtPlayhead}>
        + {t('Add cue at playhead')}
      </button>
      {cues.map((cue, idx) => (
        <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 6, borderRadius: 4, border: `0.5px solid ${theme.border}` }}>
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            <input
              aria-label={t('Cue label')}
              type="text"
              placeholder={t('Label')}
              value={cue.label ?? ''}
              onChange={(e) => updateCue(idx, { label: e.target.value })}
              style={{ ...inputStyle, flex: 1 }}
            />
            <input
              aria-label={t('Cue frame')}
              type="number"
              min={0}
              value={cue.atFrame}
              onChange={(e) => updateCue(idx, { atFrame: Math.max(0, Number(e.target.value)) })}
              style={{ ...inputStyle, width: 52 }}
            />
            {onSeekLocal && (
              <button type="button" className="cc-insp-btn" style={{ fontSize: 10, padding: '2px 5px' }} onClick={() => onSeekLocal(cue.atFrame)}>
                {t('Seek')}
              </button>
            )}
            <button type="button" title={t('Remove')} onClick={() => removeCue(idx)} style={{ background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer' }}>×</button>
          </div>
          {Object.entries(cue.state).map(([k, v]) => (
            <label key={k} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 10.5, color: theme.textDim }}>
              <span>{k}</span>
              {typeof v === 'boolean' ? (
                <input type="checkbox" checked={v} onChange={(e) => updateStateKey(idx, k, String(e.target.checked), v)} />
              ) : (
                <input
                  type={typeof v === 'number' ? 'number' : 'text'}
                  value={String(v ?? '')}
                  onChange={(e) => updateStateKey(idx, k, e.target.value, v)}
                  style={{ ...inputStyle, width: 120 }}
                />
              )}
            </label>
          ))}
        </div>
      ))}
    </div>
  );
}
