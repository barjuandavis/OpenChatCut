import type { CSSProperties } from 'react';
import { theme } from '../../theme';
import type { TimelineItem } from '../../editor/types';
import { useT } from '../../i18n/locale';

function parseLinearGradient(raw: string): { angle: number; c1: string; c2: string } {
  const m = raw.match(/linear-gradient\(\s*(-?\d+(?:\.\d+)?)deg\s*,\s*(#[0-9a-f]{3,8})\s*,\s*(#[0-9a-f]{3,8})\s*\)/i);
  if (m) return { angle: Number(m[1]), c1: m[2]!, c2: m[3]! };
  return { angle: 180, c1: '#D6E0FF', c2: '#E6ECFF' };
}

export function SolidLayerControl({ item, mixed, onChange }: {
  item: TimelineItem;
  mixed?: boolean;
  onChange: (key: string, value: unknown) => void;
}) {
  const t = useT();
  const p = item.props ?? {};
  const color = String(p.color ?? '#1a1a1a');
  const gradient = typeof p.gradient === 'string' && p.gradient.trim() ? p.gradient.trim() : '';
  const isGradient = Boolean(gradient);
  const grad = parseLinearGradient(gradient);
  const pattern = p.pattern === 'grid' || p.pattern === 'dots' ? p.pattern : 'none';
  const patternColor = typeof p.patternColor === 'string' && p.patternColor.trim() ? p.patternColor : '#2F5BEA';
  const patternSize = Number(p.patternSize ?? (pattern === 'grid' ? 96 : 32));
  const patternOpacity = Number(p.patternOpacity ?? 0.2);

  const selStyle: CSSProperties = {
    background: theme.bg,
    color: theme.text,
    border: `0.5px solid ${theme.borderLight}`,
    borderRadius: 4,
    padding: '3px 6px',
    fontSize: 11,
  };

  const setGrad = (angle: number, c1: string, c2: string) => {
    onChange('gradient', `linear-gradient(${angle}deg, ${c1}, ${c2})`);
  };

  return (
    <div className="cc-insp-stack" style={{ gap: 8 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className={`cc-insp-btn${!isGradient ? ' primary' : ''}`}
            style={{ flex: 1, fontSize: 11 }}
            onClick={() => onChange('gradient', '')}
          >
            {t('Solid')}
          </button>
          <button
            type="button"
            className={`cc-insp-btn${isGradient ? ' primary' : ''}`}
            style={{ flex: 1, fontSize: 11 }}
            onClick={() => { if (!isGradient) setGrad(grad.angle, grad.c1, grad.c2); }}
          >
            {t('Gradient')}
          </button>
        </div>

        {!isGradient ? (
          <label className="cc-insp-mg-field">
            <span>{t('Fill Color')}{mixed ? ' —' : ''}</span>
            <input type="color" value={/^#[\da-f]{6}$/i.test(color) ? color : '#1a1a1a'} onChange={(e) => onChange('color', e.target.value)} />
          </label>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ fontSize: 11, color: theme.textDim }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                <span>{t('Angle')}</span>
                <span style={{ opacity: 0.7 }}>{grad.angle}°</span>
              </div>
              <input type="range" min={0} max={360} step={5} value={grad.angle} onChange={(e) => setGrad(Number(e.target.value), grad.c1, grad.c2)} style={{ width: '100%' }} />
            </label>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
              <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
                {t('Start')}
                <input type="color" value={/^#[\da-f]{6}$/i.test(grad.c1) ? grad.c1 : '#D6E0FF'} onChange={(e) => setGrad(grad.angle, e.target.value, grad.c2)} />
              </label>
              <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
                {t('End')}
                <input type="color" value={/^#[\da-f]{6}$/i.test(grad.c2) ? grad.c2 : '#E6ECFF'} onChange={(e) => setGrad(grad.angle, grad.c1, e.target.value)} />
              </label>
            </div>
          </div>
        )}

        <label className="cc-insp-row">
          <span className="cc-insp-label">{t('Pattern')}</span>
          <select value={pattern} onChange={(e) => onChange('pattern', e.target.value)} style={selStyle}>
            <option value="none">{t('None@@option')}</option>
            <option value="grid">{t('Grid')}</option>
            <option value="dots">{t('Dots')}</option>
          </select>
        </label>

        {pattern !== 'none' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span>{t('Pattern color')}</span>
              <input type="color" value={/^#[\da-f]{6}$/i.test(patternColor) ? patternColor : '#2F5BEA'} onChange={(e) => onChange('patternColor', e.target.value)} />
            </label>
            <label style={{ fontSize: 11, color: theme.textDim }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                <span>{t('Pattern size')}</span>
                <span style={{ opacity: 0.7 }}>{patternSize}px</span>
              </div>
              <input type="range" min={12} max={180} step={4} value={patternSize} onChange={(e) => onChange('patternSize', Number(e.target.value))} style={{ width: '100%' }} />
            </label>
            <label style={{ fontSize: 11, color: theme.textDim }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                <span>{t('Pattern opacity')}</span>
                <span style={{ opacity: 0.7 }}>{Math.round(patternOpacity * 100)}%</span>
              </div>
              <input type="range" min={0} max={1} step={0.05} value={patternOpacity} onChange={(e) => onChange('patternOpacity', Number(e.target.value))} style={{ width: '100%' }} />
            </label>
          </div>
        )}
      </div>
  );
}
