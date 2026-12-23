import type { CSSProperties } from 'react';
import { theme } from '../../theme';
import type { ClipCaptionAnchor, TimelineItem } from '../../editor/types';
import { useT } from '../../i18n/locale';

export interface CaptionCueOption {
  trackId: string;
  cueIndex: number;
  text: string;
  startFrame: number;
}

export function CaptionAnchorControl({ item, captionCues, onChange, onResync }: {
  item: TimelineItem;
  captionCues: readonly CaptionCueOption[];
  onChange: (anchor: ClipCaptionAnchor | null) => void;
  onResync?: () => void;
}) {
  const t = useT();
  const anchor = item.anchor;
  const selStyle: CSSProperties = {
    background: theme.bg,
    color: theme.text,
    border: `0.5px solid ${theme.borderLight}`,
    borderRadius: 4,
    padding: '3px 6px',
    fontSize: 11,
  };
  const selectedKey = anchor && anchor.cueIndex !== undefined
    ? `${anchor.captionTrackId ?? captionCues[0]?.trackId ?? ''}:${anchor.cueIndex}`
    : '';

  return (
    <div className="cc-insp-stack" style={{ gap: 6 }}>
      <label className="cc-insp-row">
        <span className="cc-insp-label">{t('Caption cue')}</span>
        <select
          className="cc-insp-select"
          value={selectedKey}
          onChange={(e) => {
            const v = e.target.value;
            if (!v) { onChange(null); return; }
            const [trackId, idxStr] = v.split(':');
            const cueIndex = Number(idxStr);
            const hit = captionCues.find((c) => c.trackId === trackId && c.cueIndex === cueIndex);
            onChange({
              captionTrackId: trackId || undefined,
              cueIndex,
              phrase: hit?.text.slice(0, 48),
              offsetFrames: anchor?.offsetFrames ?? 0,
            });
          }}
        >
          <option value="">{t('None@@option')}</option>
          {captionCues.map((c) => (
            <option key={`${c.trackId}:${c.cueIndex}`} value={`${c.trackId}:${c.cueIndex}`}>
              #{c.cueIndex + 1} · {c.text.slice(0, 36)}
            </option>
          ))}
        </select>
      </label>

      {anchor && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 11, color: theme.textDim }}>
            <span>{t('Phrase')}</span>
            <input
              type="text"
              value={anchor.phrase ?? ''}
              placeholder={t('Match caption text…')}
              onChange={(e) => onChange({ ...anchor, phrase: e.target.value || undefined })}
              style={{ ...selStyle, flex: 1 }}
            />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, fontSize: 11, color: theme.textDim }}>
            <span>{t('Offset (frames)')}</span>
            <input
              type="number"
              value={anchor.offsetFrames ?? 0}
              onChange={(e) => onChange({ ...anchor, offsetFrames: Number(e.target.value) || 0 })}
              style={{ ...selStyle, width: 64 }}
            />
          </label>
          {onResync && (
            <button type="button" className="cc-insp-btn" style={{ width: '100%', fontSize: 11 }} onClick={onResync}>
              {t('Re-sync to captions')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
