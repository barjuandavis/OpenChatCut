import { useState, type CSSProperties } from 'react';
import { FontFamilyPicker } from './FontFamilyPicker';
import { TextEditorialControls } from './TextEditorialControls';
import { textBackdropBorder, textBackdropColor, textBackdropRgba } from './textBackdrop';
import { isNormalizeAudioOn } from '../../audio/normalizeAudio';
import { theme } from '../../theme';
import type { TimelineItem, TransitionItem, TransitionType, ZoomEffect, ZoomShape } from '../../editor/types';
import { AUDIO_TRANSITION_ORDER, TRANSITION_LABELS, TRANSITION_ORDER, ZOOM_SHAPE_LABELS, ZOOM_SHAPE_ORDER } from '../../editor/types';
import type { SelectedPreviewStatus } from '../../gl/previewAdapter';
import { useT } from '../../i18n/locale';
import { showAppToast } from '../../ui/appToast';
import { Icon } from '../icons';
import { SliderRow } from './InspectorKeyframeControls';
import type { FadePatch } from './InspectorTypes';
import { PreviewFidelityStatus } from './PreviewFidelityStatus';

const compactNumber = (value: number) => String(Number(value.toFixed(2)));

const SPEED_PRESETS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4] as const;

export function IsolateVoiceControl({
  item,
  onIsolate,
}: {
  item: TimelineItem;
  onIsolate: (action: 'apply' | 'clear', strength?: number) => void | Promise<void>;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [strength, setStrength] = useState(item.denoiseStrength ?? 70);
  const active = Boolean(item.denoisedSrc);
  const canApply = Boolean(item.src?.startsWith('/media/uploads/'));
  const hasVst3 = Boolean(item.processedAudioSrc && !item.voiceCleanup);
  const hasNorm = isNormalizeAudioOn(item);
  const clearNotice = hasVst3 && hasNorm
    ? (active
      ? t('Changing or clearing voice isolation removes the rendered VST3 effect and audio normalization.')
      : t('Applying voice isolation removes the rendered VST3 effect and audio normalization.'))
    : hasVst3
      ? t('Applying voice isolation removes the rendered VST3 effect.')
      : hasNorm
        ? (active
          ? t('Changing or clearing voice isolation removes audio normalization.')
          : t('Applying voice isolation removes audio normalization.'))
        : null;

  const run = (action: 'apply' | 'clear', nextStrength?: number) => {
    setBusy(true);
    setErr(null);
    if (action === 'apply') showAppToast(t('Isolating voice…'), { ms: 60_000 });
    void Promise.resolve(onIsolate(action, nextStrength))
      .then(() => {
        if (action === 'clear') showAppToast(t('Voice isolation cleared'));
        else showAppToast(t('Voice isolation applied'));
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        setErr(msg);
        showAppToast(msg, { error: true });
      })
      .finally(() => setBusy(false));
  };

  return (
    <div>
      <SliderRow
        label={t('Isolation strength')}
        val={strength}
        min={0}
        max={100}
        step={5}
        fmt={`${Math.round(strength)}`}
        onReset={() => setStrength(70)}
        resetDisabled={strength === 70}
        onChange={setStrength}
      />
      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
        <button
          type="button"
          className="cc-insp-btn"
          disabled={busy || !canApply}
          title={!canApply ? t('Upload to the media pool first (/media/uploads)') : t('Local ffmpeg spectral denoise; original track kept')}
          style={{ flex: 1, fontSize: 11 }}
          onClick={() => run('apply', strength)}
        >
          {busy ? t('Processing…') : active ? t('Re-isolate') : t('Apply voice isolation')}
        </button>
        {active && (
          <button
            type="button"
            className="cc-insp-btn"
            disabled={busy}
            style={{ fontSize: 11 }}
            onClick={() => run('clear')}
          >
            {t('Clear@@remove')}
          </button>
        )}
      </div>
      <div className="cc-insp-muted" style={{ fontSize: 10, marginTop: 4 }}>
        {active
          ? t('Applied · playback uses isolated audio · master unchanged')
          : t('Open-box ffmpeg denoise (not DeepFilterNet3)')}
      </div>
      {clearNotice && (
        <div className="cc-insp-muted" role="note" style={{ fontSize: 10, marginTop: 4 }}>{clearNotice}</div>
      )}
      {item.voiceCleanup && (
        <div className="cc-insp-muted" role="note" style={{ fontSize: 10, marginTop: 4 }}>
          {t('Changing voice isolation turns off Echo reduction and Enhance voice.')}
        </div>
      )}
      {err && (
        <div style={{ fontSize: 10, color: 'var(--cc-danger, #f66)', marginTop: 4 }}>{err}</div>
      )}
    </div>
  );
}

export function SpeedControl({ item, mixed, onChange }: { item: TimelineItem; mixed?: boolean; onChange: (rate: number) => void }) {
  const t = useT();
  const rate = item.playbackRate ?? 1;
  return (
    <div>
      <SliderRow
        label={t('Speed@@retime')}
        val={rate}
        mixed={mixed}
        min={0.25}
        max={4}
        step={0.05}
        fmt={`${rate.toFixed(2)}×`}
        onReset={() => onChange(1)}
        resetDisabled={!mixed && Math.abs(rate - 1) < 1e-6}
        onChange={onChange}
      />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
        {SPEED_PRESETS.map((s) => (
          <button
            key={s}
            type="button"
            className="cc-insp-btn"
            style={{
              fontSize: 10,
              padding: '2px 6px',
              opacity: Math.abs(rate - s) < 0.01 ? 1 : 0.7,
              fontWeight: Math.abs(rate - s) < 0.01 ? 700 : 400,
            }}
            onClick={() => onChange(s)}
          >
            {s}×
          </button>
        ))}
      </div>
      <div className="cc-insp-muted" style={{ fontSize: 10, marginTop: 4 }}>
        {t('Pitch-preserving speed (preview/export) · duration scales with rate, ripples later clips')}
      </div>
    </div>
  );
}

// fade in/out (seconds) — opacity ramp for visual clips, volume ramp for audio.
export function FadeControl({ item, mixed, fps, onChange }: { item: TimelineItem; mixed?: Partial<Record<keyof FadePatch, boolean>>; fps: number; onChange: (f: FadePatch) => void }) {
  const t = useT();
  const maxSec = Math.max(0.1, item.durationInFrames / fps);
  const row = (label: string, frames: number | undefined, key: keyof FadePatch) => {
    const sec = (frames ?? 0) / fps;
    return (
      <SliderRow
        key={key}
        label={label}
        val={sec}
        mixed={mixed?.[key]}
        min={0}
        max={maxSec}
        step={0.1}
        fmt={`${sec.toFixed(1)}s`}
        onReset={() => onChange({ [key]: 0 })}
        resetDisabled={!mixed?.[key] && sec === 0}
        onChange={(v) => onChange({ [key]: Math.round(v * fps) })}
      />
    );
  };
  return (
    <div className="cc-insp-stack">
      {row(t('Fade In'), item.fadeInFrames, 'fadeInFrames')}
      {row(t('Fade Out'), item.fadeOutFrames, 'fadeOutFrames')}
    </div>
  );
}

// text clip content controls (text/fontSize/color/weight/align) — props-backed.
export function TextControl({ item, mixed, onPropChange, getLocalFrame }: { item: TimelineItem; mixed?: (key: string) => boolean; onPropChange: (key: string, value: unknown) => void; getLocalFrame?: () => number }) {
  const t = useT();
  const p = item.props ?? {};
  const selStyle: CSSProperties = { background: theme.bg, color: theme.text, border: `0.5px solid ${theme.borderLight}`, borderRadius: 4, padding: '3px 5px' };

  const bgActive = Boolean(p.bgEnabled ?? false);
  const backdrop = textBackdropColor(p);
  const border = textBackdropBorder(p);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* 1. Content */}
      <label style={{ fontSize: 11, color: theme.textDim }}>
        <div style={{ marginBottom: 4 }}>{t('Text')}</div>
        <textarea value={mixed?.('text') ? '' : String(p.text ?? '')} placeholder={mixed?.('text') ? '—' : undefined} onChange={(e) => onPropChange('text', e.target.value)} rows={2}
          style={{ width: '100%', padding: '6px 8px', background: theme.bg, color: theme.text, border: `0.5px solid ${theme.borderLight}`, borderRadius: 5, resize: 'vertical', fontFamily: 'inherit', fontSize: 12 }} />
      </label>

      {/* 2. Font Family */}
      <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div style={{ marginBottom: 2 }}>{t('Fonts')} {mixed?.('fontFamily') && <span>—</span>}</div>
        <FontFamilyPicker
          value={String(p.fontFamily ?? '')}
          mixed={mixed?.('fontFamily')}
          onChange={(fam) => onPropChange('fontFamily', fam)}
        />
      </label>

      {/* 3. Font Size */}
      <label style={{ fontSize: 11, color: theme.textDim }}>
        <div style={{ marginBottom: 4 }}>{t('Font Size')} <span style={{ opacity: 0.7 }}>{mixed?.('fontSize') ? '—' : Number(p.fontSize ?? 96)}</span></div>
        {mixed?.('fontSize') ? <input type="number" min={16} max={300} step={2} placeholder="—" onBlur={(e) => {
          const value = Number(e.currentTarget.value);
          if (e.currentTarget.value && Number.isFinite(value)) onPropChange('fontSize', value);
        }} style={{ width: '100%', ...selStyle }} /> : <input type="range" min={16} max={300} step={2} value={Number(p.fontSize ?? 96)} onChange={(e) => onPropChange('fontSize', Number(e.target.value))} style={{ width: '100%' }} />}
      </label>

      {/* 4. Font Color, Align, Weight, Style */}
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
          {t('Color')} {mixed?.('color') && <span>—</span>} <input type="color" value={String(p.color ?? '#ffffff')} onChange={(e) => onPropChange('color', e.target.value)} />
        </label>
        <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
          {t('Align')}
          <select value={mixed?.('align') ? '__mixed' : String(p.align ?? 'center')} onChange={(e) => onPropChange('align', e.target.value)} style={selStyle}>
            {mixed?.('align') && <option value="__mixed" disabled>—</option>}
            <option value="left">{t('Left')}</option><option value="center">{t('Center')}</option><option value="right">{t('Right')}</option>
          </select>
        </label>
        <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
          {t('Weight')}
          <select value={mixed?.('fontWeight') ? '__mixed' : String(p.fontWeight ?? 700)} onChange={(e) => onPropChange('fontWeight', Number(e.target.value))} style={selStyle}>
            {mixed?.('fontWeight') && <option value="__mixed" disabled>—</option>}
            <option value="300">{t('Light')}</option><option value="400">{t('Regular')}</option><option value="600">{t('Medium')}</option><option value="700">{t('Bold')}</option><option value="900">{t('Black')}</option>
          </select>
        </label>
        <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
          {t('Font style')}
          <select value={mixed?.('fontStyle') ? '__mixed' : String(p.fontStyle ?? 'normal')} onChange={(e) => onPropChange('fontStyle', e.target.value)} style={selStyle}>
            {mixed?.('fontStyle') && <option value="__mixed" disabled>—</option>}
            <option value="normal">{t('Regular')}</option><option value="italic">{t('Italic')}</option>
          </select>
        </label>
      </div>

      {/* 5. Typography Spacing (Letter Spacing & Line Height) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4, paddingTop: 8, borderTop: `0.5px solid ${theme.borderLight}` }}>
        <div style={{ fontSize: 11, fontWeight: 600, color: theme.text }}>{t('Spacing and typography')}</div>
        <label style={{ fontSize: 11, color: theme.textDim }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
            <span>{t('Letter spacing')}</span>
            <span style={{ opacity: 0.7 }}>{mixed?.('letterSpacing') ? '—' : `${p.letterSpacing ?? 0}px`}</span>
          </div>
          <input type="range" min={-2} max={24} step={0.5} value={Number(p.letterSpacing ?? 0)} onChange={(e) => onPropChange('letterSpacing', Number(e.target.value))} style={{ width: '100%' }} />
        </label>
        <label style={{ fontSize: 11, color: theme.textDim }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
            <span>{t('Line height')}</span>
            <span style={{ opacity: 0.7 }}>{mixed?.('lineHeight') ? '—' : `${Number(p.lineHeight ?? 1.2).toFixed(2)}×`}</span>
          </div>
          <input type="range" min={0.8} max={2.5} step={0.05} value={Number(p.lineHeight ?? 1.2)} onChange={(e) => onPropChange('lineHeight', Number(e.target.value))} style={{ width: '100%' }} />
        </label>
      </div>

      {/* 6. Backdrop & Capsule Pill Styling */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4, paddingTop: 8, borderTop: `0.5px solid ${theme.borderLight}` }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: theme.text }}>{t('Text backdrop')}</span>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: theme.textDim, cursor: 'pointer' }}>
            <input type="checkbox" checked={bgActive} onChange={(e) => onPropChange('bgEnabled', e.target.checked)} />
            {t('Enable backdrop')}
          </label>
        </div>
        {bgActive && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
                {t('Background color')} <input type="color" value={backdrop.hex}
                  onChange={(e) => onPropChange('bgColor', textBackdropRgba(e.target.value, backdrop.opacity))} />
              </label>
              <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
                {t('Opacity')}
                <input type="range" min={0} max={1} step={0.05} value={backdrop.opacity}
                  onChange={(e) => onPropChange('bgColor', textBackdropRgba(backdrop.hex, Number(e.target.value)))} style={{ width: 60 }} />
                <span style={{ fontSize: 10, opacity: 0.7 }}>{Math.round(backdrop.opacity * 100)}%</span>
              </label>
            </div>

            <label style={{ fontSize: 11, color: theme.textDim }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <span>{t('Corner Radius')}</span>
                <span style={{ opacity: 0.7 }}>{Number(p.bgRadius ?? 9999) >= 9999 ? t('Pill shape') : `${p.bgRadius ?? 9999}px`}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input type="range" min={0} max={40} step={2} value={Math.min(40, Number(p.bgRadius ?? 40))} onChange={(e) => onPropChange('bgRadius', Number(e.target.value))} style={{ flex: 1 }} />
                <button type="button" onClick={() => onPropChange('bgRadius', 9999)} style={{ ...selStyle, fontSize: 10, cursor: 'pointer' }}>{t('Pill shape')}</button>
              </div>
            </label>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <label style={{ fontSize: 11, color: theme.textDim }}>
                <div style={{ marginBottom: 4 }}>{t('Horizontal padding')} ({Number(p.bgPaddingX ?? 32)}px)</div>
                <input type="range" min={4} max={64} step={2} value={Number(p.bgPaddingX ?? 32)} onChange={(e) => onPropChange('bgPaddingX', Number(e.target.value))} style={{ width: '100%' }} />
              </label>
              <label style={{ fontSize: 11, color: theme.textDim }}>
                <div style={{ marginBottom: 4 }}>{t('Vertical padding')} ({Number(p.bgPaddingY ?? 10)}px)</div>
                <input type="range" min={2} max={32} step={1} value={Number(p.bgPaddingY ?? 10)} onChange={(e) => onPropChange('bgPaddingY', Number(e.target.value))} style={{ width: '100%' }} />
              </label>
            </div>

            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
                {t('Backdrop blur')}
                <input type="range" min={0} max={30} step={2} value={Number(p.bgBlur ?? 20)} onChange={(e) => onPropChange('bgBlur', Number(e.target.value))} style={{ width: 60 }} />
                <span style={{ fontSize: 10, opacity: 0.7 }}>{Number(p.bgBlur ?? 20)}px</span>
              </label>
              <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 6 }}>
                {t('Border')} <input type="color" value={border.hex}
                  onChange={(e) => onPropChange('bgBorder', `${border.prefix} ${textBackdropRgba(e.target.value, border.opacity)}`)} />
              </label>
            </div>
          </div>
        )}
      </div>

      {/* 7. Reveals, Inline Highlights & Outlined Display Type */}
      <TextEditorialControls item={item} onPropChange={onPropChange} getLocalFrame={getLocalFrame} />
    </div>
  );
}


// animated zoom (builtin:zoom): shape curve + magnification + focal point,

export function ZoomControl({ zoom, mixed, onChange, getLocalFrame, fps, onSetKeyframe, onRemoveKeyframe }: {
  zoom: ZoomEffect | undefined;
  mixed?: Partial<Record<'shape' | 'magnification' | 'focalPointX' | 'focalPointY', boolean>>;
  onChange: (patch: Partial<ZoomEffect> | null) => void;
  getLocalFrame: () => number;
  fps: number;
  onSetKeyframe: (frame: number, fx: number, fy: number, mag: number) => void;
  onRemoveKeyframe: (frame: number) => void;
}) {
  const t = useT();
  const localFrame = getLocalFrame();
  const hasKeyframes = !!zoom?.reframeCurve?.keyframes.length;
  return (
    <div className="cc-insp-stack">
      <label className="cc-insp-row">
        <span className="cc-insp-label">{t('Curve')}</span>
        <select className="cc-insp-select" value={mixed?.shape ? '__mixed' : zoom?.shape ?? ''} onChange={(e) => {
          const v = e.target.value as ZoomShape | '';
          if (!v) onChange(null);
          else onChange({ shape: v });
        }}>
          {mixed?.shape && <option value="__mixed" disabled>—</option>}
          <option value="">{t('None@@option')}</option>
          {ZOOM_SHAPE_ORDER.map((k) => <option key={k} value={k}>{t(ZOOM_SHAPE_LABELS[k])}</option>)}
        </select>
      </label>
      {zoom && (
        <>
          <SliderRow label={t('Magnification')} val={zoom.magnification ?? 1.5} min={1} max={4} step={0.05} fmt={`${(zoom.magnification ?? 1.5).toFixed(2)}×`} mixed={mixed?.magnification}
            onReset={() => onChange({ magnification: 1.5, reframeCurve: undefined })} resetDisabled={!mixed?.magnification && !hasKeyframes && Math.abs((zoom.magnification ?? 1.5) - 1.5) < 1e-6}
            onChange={(v) => onChange({ magnification: v })} />
          <SliderRow label={t('Focal X')} val={zoom.focalPointX ?? 0.5} min={0} max={1} step={0.01} fmt={`${compactNumber((zoom.focalPointX ?? 0.5) * 100)}%`} inputScale={100} mixed={mixed?.focalPointX}
            onReset={() => onChange({ focalPointX: 0.5, reframeCurve: undefined })} resetDisabled={!mixed?.focalPointX && !hasKeyframes && Math.abs((zoom.focalPointX ?? 0.5) - 0.5) < 1e-6}
            onChange={(v) => onChange({ focalPointX: v })} />
          <SliderRow label={t('Focal Y')} val={zoom.focalPointY ?? 0.5} min={0} max={1} step={0.01} fmt={`${compactNumber((zoom.focalPointY ?? 0.5) * 100)}%`} inputScale={100} mixed={mixed?.focalPointY}
            onReset={() => onChange({ focalPointY: 0.5, reframeCurve: undefined })} resetDisabled={!mixed?.focalPointY && !hasKeyframes && Math.abs((zoom.focalPointY ?? 0.5) - 0.5) < 1e-6}
            onChange={(v) => onChange({ focalPointY: v })} />
          <div className="cc-insp-actions">
            <button
              type="button"
              onClick={() => onSetKeyframe(getLocalFrame(), zoom.focalPointX ?? 0.5, zoom.focalPointY ?? 0.5, zoom.magnification ?? 1.5)}
              title={t('Record focal point + magnification as a keyframe at the playhead')}
              className="cc-insp-btn"
            >
              <Icon name="diamond" size={12} />{t('Keyframes')}
            </button>
            <span className="cc-insp-muted">@ {(localFrame / fps).toFixed(2)}s</span>
          </div>
          {(zoom.reframeCurve?.keyframes.length ?? 0) > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ fontSize: 10.5, color: theme.textDim, opacity: 0.8 }}>{t('Keyframes (override the curve; interpolated per frame)')}</div>
              {zoom.reframeCurve!.keyframes.map((k) => (
                <div key={k.frame} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: theme.textDim }}>
                  <span style={{ fontVariantNumeric: 'tabular-nums', display: 'inline-flex', alignItems: 'center', gap: 4 }}><Icon name="diamond" size={11} />{(k.frame / fps).toFixed(2)}s</span>
                  <span style={{ opacity: 0.8 }}>{k.magnification.toFixed(2)}× · ({Math.round(k.focalPointX * 100)},{Math.round(k.focalPointY * 100)})</span>
                  <button onClick={() => onRemoveKeyframe(k.frame)} title={t('Delete keyframe')} style={{ background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer', fontSize: 12, marginLeft: 'auto', display: 'inline-flex', alignItems: 'center' }}><Icon name="x" size={12} /></button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}


// transition INTO the selected clip from the previous adjacent same-track clip.
// Picking a type creates it; None removes it.
export function TransitionControl({ transition, fps, onAdd, onSet, onRemove, audioMode, previewStatus }: {
  transition: TransitionItem | null;
  fps: number;
  onAdd: (type: TransitionType) => void;
  onSet: (patch: Partial<TransitionItem>) => void;
  onRemove: () => void;
  /** true = only audio-cross-fade (trAudioCrossFade) */
  audioMode?: boolean;
  previewStatus?: SelectedPreviewStatus;
}) {
  const t = useT();
  const selStyle: CSSProperties = { background: theme.bg, color: theme.text, border: `0.5px solid ${theme.borderLight}`, borderRadius: 4, padding: '3px 5px' };
  const needsDir = transition && (transition.type === 'soft-wipe' || transition.type === 'whip-pan');
  const options = audioMode ? AUDIO_TRANSITION_ORDER : TRANSITION_ORDER;
  // When audioMode, ignore a visual transition on this clip (shouldn't exist)
  const shown = transition && (audioMode
    ? transition.type === 'audio-cross-fade'
    : transition.type !== 'audio-cross-fade')
    ? transition
    : null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ fontSize: 10.5, color: theme.textDim, opacity: 0.8 }}>
        {audioMode
          ? t('Cross-fades with the previous adjacent audio (fade out at the cut / fade in after)')
          : t('Transitions into this clip from the previous adjacent clip')}
      </div>
      <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 8 }}>
        {t('Type')}
        <select value={shown?.type ?? ''} style={selStyle} onChange={(e) => {
          const v = e.target.value as TransitionType | '';
          if (!v) { if (shown) onRemove(); }
          else if (shown) onSet({ type: v });
          else onAdd(v);
        }}>
          <option value="">{t('None@@option')}</option>
          {options.map((k) => <option key={k} value={k}>{t(TRANSITION_LABELS[k])}</option>)}
        </select>
      </label>
      {shown && !audioMode && <PreviewFidelityStatus status={previewStatus} />}
      {shown && (
        <>
          <label style={{ fontSize: 11, color: theme.textDim }}>
            <div style={{ marginBottom: 4 }}>{t('Duration')} <span style={{ opacity: 0.7 }}>{(shown.durationInFrames / fps).toFixed(1)}s</span></div>
            <input type="range" min={2} max={Math.max(4, fps * 2)} step={1} value={shown.durationInFrames} onChange={(e) => onSet({ durationInFrames: Number(e.target.value) })} style={{ width: '100%' }} />
          </label>
          {needsDir && !audioMode && (
            <label style={{ fontSize: 11, color: theme.textDim, display: 'flex', alignItems: 'center', gap: 8 }}>
              {t('Direction')}
              <select value={shown.direction ?? 'left'} style={selStyle} onChange={(e) => onSet({ direction: e.target.value as TransitionItem['direction'] })}>
                <option value="left">{t('Left')}</option><option value="right">{t('Right')}</option><option value="up">{t('Up')}</option><option value="down">{t('Down')}</option>
              </select>
            </label>
          )}
        </>
      )}
    </div>
  );
}
