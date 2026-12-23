import type { CSSProperties } from 'react';
import { theme } from '../../theme';
import type { TimelineItem } from '../../editor/types';
import { useT } from '../../i18n/locale';

interface HighlightEntry {
  phrase: string;
  startFrame: number;
  durationFrames?: number;
  color?: string;
}

function readHighlights(raw: unknown): HighlightEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const e = entry as Record<string, unknown>;
    return [{
      phrase: typeof e.phrase === 'string' ? e.phrase : '',
      startFrame: typeof e.startFrame === 'number' && Number.isFinite(e.startFrame) ? e.startFrame : 0,
      durationFrames: typeof e.durationFrames === 'number' && e.durationFrames > 0 ? e.durationFrames : 21,
      color: typeof e.color === 'string' && e.color.trim() ? e.color.trim() : '#C3D2FF',
    }];
  });
}

export function TextEditorialControls({ item, onPropChange, getLocalFrame }: {
  item: TimelineItem;
  onPropChange: (key: string, value: unknown) => void;
  getLocalFrame?: () => number;
}) {
  const t = useT();
  const p = item.props ?? {};
  const reveal = p.reveal === 'words' || p.reveal === 'lines' || p.reveal === 'typewriter' ? p.reveal : 'none';
  const staggerMs = Number(p.revealStaggerMs ?? (reveal === 'typewriter' ? 16 : reveal === 'lines' ? 120 : 55));
  const durFrames = Number(p.revealDurationFrames ?? 28);
  const startFrame = Number(p.revealStartFrame ?? 0);
  const caret = Boolean(p.revealCaret ?? true);
  const highlights = readHighlights(p.highlights);
  const strokeWidth = Number(p.strokeWidth ?? 0);
  const strokeColor = typeof p.strokeColor === 'string' && p.strokeColor.trim() ? p.strokeColor : '#2F5BEA';
  const fillTransparent = Boolean(p.fillTransparent ?? false);
  const maxWidth = Number(p.maxWidth ?? 0);

  const inputStyle: CSSProperties = {
    background: theme.bg,
    color: theme.text,
    border: `0.5px solid ${theme.borderLight}`,
    borderRadius: 4,
    padding: '3px 6px',
    fontSize: 11,
  };

  const updateHighlight = (idx: number, patch: Partial<HighlightEntry>) => {
    const next = highlights.map((h, i) => (i === idx ? { ...h, ...patch } : h));
    onPropChange('highlights', next);
  };

  const addHighlight = () => {
    const local = getLocalFrame ? getLocalFrame() : 0;
    onPropChange('highlights', [...highlights, { phrase: '', startFrame: local, durationFrames: 21, color: '#C3D2FF' }]);
  };

  const removeHighlight = (idx: number) => {
    onPropChange('highlights', highlights.filter((_, i) => i !== idx));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4, paddingTop: 8, borderTop: `0.5px solid ${theme.borderLight}` }}>
      {/* Reveal */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: theme.text }}>{t('Text Reveal')}</span>
          <select aria-label={t('Reveal mode')} value={reveal} onChange={(e) => onPropChange('reveal', e.target.value)} style={inputStyle}>
            <option value="none">{t('None@@option')}</option>
            <option value="words">{t('Words')}</option>
            <option value="lines">{t('Lines')}</option>
            <option value="typewriter">{t('Typewriter')}</option>
          </select>
        </div>
        {reveal !== 'none' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ fontSize: 11, color: theme.textDim }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                <span>{t('Stagger')}</span>
                <span style={{ opacity: 0.7 }}>{staggerMs}ms</span>
              </div>
              <input type="range" min={8} max={400} step={5} value={staggerMs} onChange={(e) => onPropChange('revealStaggerMs', Number(e.target.value))} style={{ width: '100%' }} />
            </label>
            {reveal !== 'typewriter' && (
              <label style={{ fontSize: 11, color: theme.textDim }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                  <span>{t('Duration')}</span>
                  <span style={{ opacity: 0.7 }}>{durFrames}f</span>
                </div>
                <input type="range" min={4} max={90} step={1} value={durFrames} onChange={(e) => onPropChange('revealDurationFrames', Number(e.target.value))} style={{ width: '100%' }} />
              </label>
            )}
            <label style={{ fontSize: 11, color: theme.textDim }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                <span>{t('Start offset')}</span>
                <span style={{ opacity: 0.7 }}>{startFrame}f</span>
              </div>
              <input type="range" min={0} max={Math.max(30, item.durationInFrames)} step={1} value={startFrame} onChange={(e) => onPropChange('revealStartFrame', Number(e.target.value))} style={{ width: '100%' }} />
            </label>
            {reveal === 'typewriter' && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: theme.textDim, cursor: 'pointer' }}>
                <input type="checkbox" checked={caret} onChange={(e) => onPropChange('revealCaret', e.target.checked)} />
                {t('Show typing caret')}
              </label>
            )}
          </div>
        )}
      </div>

      {/* Inline Highlights */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8, borderTop: `0.5px solid ${theme.borderLight}` }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: theme.text }}>{t('Highlights')}</span>
          <button type="button" className="cc-insp-btn" style={{ fontSize: 10, padding: '2px 6px' }} onClick={addHighlight}>
            + {t('Add')}
          </button>
        </div>
        {highlights.map((hl, idx) => (
          <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: 6, borderRadius: 4, border: `0.5px solid ${theme.border}` }}>
            <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <input
                aria-label={t('Highlight phrase')}
                type="text"
                placeholder={t('Exact substring…')}
                value={hl.phrase}
                onChange={(e) => updateHighlight(idx, { phrase: e.target.value })}
                style={{ ...inputStyle, flex: 1 }}
              />
              <input
                aria-label={t('Highlight color')}
                type="color"
                value={/^#[\da-f]{6}$/i.test(hl.color ?? '') ? hl.color : '#C3D2FF'}
                onChange={(e) => updateHighlight(idx, { color: e.target.value })}
              />
              <button type="button" title={t('Remove')} onClick={() => removeHighlight(idx)} style={{ background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer' }}>×</button>
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 10.5, color: theme.textDim }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                {t('Start')}
                <input type="number" min={0} value={hl.startFrame} onChange={(e) => updateHighlight(idx, { startFrame: Math.max(0, Number(e.target.value)) })} style={{ ...inputStyle, width: 48 }} />
              </label>
              {getLocalFrame && (
                <button type="button" className="cc-insp-btn" style={{ fontSize: 10, padding: '2px 5px' }} onClick={() => updateHighlight(idx, { startFrame: getLocalFrame() })}>
                  {t('Set to playhead')}
                </button>
              )}
              <label style={{ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 'auto' }}>
                {t('Dur')}
                <input type="number" min={1} max={180} value={hl.durationFrames ?? 21} onChange={(e) => updateHighlight(idx, { durationFrames: Math.max(1, Number(e.target.value)) })} style={{ ...inputStyle, width: 42 }} />
              </label>
            </div>
          </div>
        ))}
      </div>

      {/* Outlined Display Type & Max Width */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8, borderTop: `0.5px solid ${theme.borderLight}` }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: theme.text }}>{t('Outline & Box')}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <label style={{ flex: 1, fontSize: 11, color: theme.textDim }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
              <span>{t('Stroke width')}</span>
              <span style={{ opacity: 0.7 }}>{strokeWidth}px</span>
            </div>
            <input type="range" min={0} max={16} step={0.5} value={strokeWidth} onChange={(e) => onPropChange('strokeWidth', Number(e.target.value))} style={{ width: '100%' }} />
          </label>
          <input
            aria-label={t('Stroke color')}
            type="color"
            value={/^#[\da-f]{6}$/i.test(strokeColor) ? strokeColor : '#2F5BEA'}
            onChange={(e) => onPropChange('strokeColor', e.target.value)}
          />
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: theme.textDim, cursor: 'pointer' }}>
          <input type="checkbox" checked={fillTransparent} onChange={(e) => onPropChange('fillTransparent', e.target.checked)} />
          {t('Outline only (transparent fill)')}
        </label>
        <label style={{ fontSize: 11, color: theme.textDim }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
            <span>{t('Max width')}</span>
            <span style={{ opacity: 0.7 }}>{maxWidth > 0 ? `${maxWidth}px` : t('Auto')}</span>
          </div>
          <input type="range" min={0} max={1800} step={20} value={maxWidth} onChange={(e) => onPropChange('maxWidth', Number(e.target.value) || undefined)} style={{ width: '100%' }} />
        </label>
      </div>
    </div>
  );
}
