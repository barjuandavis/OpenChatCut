import type { CSSProperties, ReactNode } from 'react';
import './InspectorVisualControls.css';
import { theme } from '../../theme';
import type { ClipEffect, ClipEffectValue, ClipElevation, ClipFilters, ClipMotionPreset, ClipMotionPresetType, ClipTransform, TimelineItem } from '../../editor/types';
import { CLIP_MOTION_PRESET_LABELS, CLIP_MOTION_PRESET_TYPES, DEFAULT_MOTION_DURATION_FRAMES } from '../../editor/clipMotion';
import { sampleKeyframes } from '../../editor/keyframes';
import { ALL_FX as FX_EFFECTS, LUT_EFFECTS } from '../../gl/fx/effects';
import type { SelectedPreviewStatus } from '../../gl/previewAdapter';
import { useT } from '../../i18n/locale';
import { ColorParamInput, KfCell, SliderRow, type KfApi } from './InspectorKeyframeControls';
import type { AutoGradeControlProps } from './InspectorTypes';
import { PreviewFidelityStatus } from './PreviewFidelityStatus';
export { BackgroundFillControl } from './BackgroundFillControl';

const FX_IDS = Object.keys(FX_EFFECTS);
const compactNumber = (value: number) => String(Number(value.toFixed(2)));

// small uppercase-ish divider label between control groups.
export function SectionLabel({
  children, onReset, resetDisabled,
}: {
  children: ReactNode;
  onReset?: () => void;
  resetDisabled?: boolean;
}) {
  const t = useT();
  return (
    <div className="cc-insp-section">
      <span>{children}</span>
      {onReset && (
        <button
          className="cc-insp-group-reset"
          disabled={resetDisabled}
          title={t('Reset the entire group')}
          type="button"
          onClick={onReset}
        >
          {t('Reset')}
        </button>
      )}
    </div>
  );
}

// brightness / contrast / saturation / blur implemented with CSS filters.
export function FilterControl({ item, mixed, onChange, autoGrade, kf, onResetBlur }: {
  item: TimelineItem;
  mixed?: Partial<Record<keyof ClipFilters, boolean>>;
  onChange: (p: ClipFilters) => void;
  autoGrade?: AutoGradeControlProps;
  kf?: KfApi;
  onResetBlur?: () => void;
}) {
  const t = useT();
  const fl: ClipFilters = { ...item.filters, ...(autoGrade?.selectedPreview?.filters ?? {}) };
  const blurKfs = item.keyframes?.blur;
  const blurVal = blurKfs?.length && kf ? sampleKeyframes(blurKfs, kf.localFrame) : (fl.blur ?? 0);
  return (
    <div className="cc-insp-stack">
      {autoGrade && (
        <div className={`cc-auto-grade${autoGrade.previewCount ? ' previewing' : ''}`}>
          <div className="cc-auto-grade-head">
            <div>
              <strong>{t('Auto Color')}</strong>
              <span>{t('Conservative technical correction')}</span>
            </div>
            <button
              type="button"
              className="cc-insp-btn"
              disabled={autoGrade.busy || autoGrade.targetCount === 0}
              onClick={() => void autoGrade.onAnalyze()}
            >
              {autoGrade.busy ? t('Analyzing…') : t('Analyze selected clips')}
            </button>
          </div>
          <div className="cc-auto-grade-note">
            {autoGrade.targetCount === 0
              ? t('Select video, image, or GIF clips imported into the media pool')
              : t('Samples media locally and makes only small brightness, contrast, and saturation corrections. No creative LUT is added.')}
          </div>
          {autoGrade.previewCount > 0 && (
            <div className="cc-auto-grade-result">
              <div>
                <b>{t('Previewing · {n} clip(s)', { n: autoGrade.previewCount })}</b>
                {autoGrade.failedCount > 0 && <span>{t(' · {n} failed', { n: autoGrade.failedCount })}</span>}
                {autoGrade.selectedPreview && (
                  <span>
                    {` · ${autoGrade.selectedPreview.bitDepth}-bit${autoGrade.selectedPreview.hdr ? ' HDR' : ' SDR'}`}
                    {` · ${Math.round(autoGrade.selectedPreview.filters.brightness * 100)}% / ${Math.round(autoGrade.selectedPreview.filters.contrast * 100)}% / ${Math.round(autoGrade.selectedPreview.filters.saturate * 100)}%`}
                  </span>
                )}
              </div>
              <div className="cc-insp-actions">
                <button type="button" className="cc-insp-btn primary" onClick={autoGrade.onApply}>{t('Apply correction')}</button>
                <button type="button" className="cc-insp-btn" onClick={autoGrade.onCancel}>{t('Cancel preview')}</button>
              </div>
            </div>
          )}
        </div>
      )}
      <SliderRow label={t('Brightness')} val={fl.brightness ?? 1} min={0} max={2} step={0.05} fmt={`${compactNumber((fl.brightness ?? 1) * 100)}%`} inputScale={100} mixed={mixed?.brightness}
        onReset={() => onChange({ brightness: 1 })} resetDisabled={Math.abs((fl.brightness ?? 1) - 1) < 1e-6} onChange={(v) => onChange({ brightness: v })} />
      <SliderRow label={t('Contrast')} val={fl.contrast ?? 1} min={0} max={2} step={0.05} fmt={`${compactNumber((fl.contrast ?? 1) * 100)}%`} inputScale={100} mixed={mixed?.contrast}
        onReset={() => onChange({ contrast: 1 })} resetDisabled={Math.abs((fl.contrast ?? 1) - 1) < 1e-6} onChange={(v) => onChange({ contrast: v })} />
      <SliderRow label={t('Saturation')} val={fl.saturate ?? 1} min={0} max={2} step={0.05} fmt={`${compactNumber((fl.saturate ?? 1) * 100)}%`} inputScale={100} mixed={mixed?.saturate}
        onReset={() => onChange({ saturate: 1 })} resetDisabled={Math.abs((fl.saturate ?? 1) - 1) < 1e-6} onChange={(v) => onChange({ saturate: v })} />
      <div className="cc-insp-control-line">
        <div style={{ flex: 1, minWidth: 0 }}>
          <SliderRow
            label={t('Blur')}
            val={blurVal}
            min={0}
            max={30}
            step={1}
            fmt={`${compactNumber(blurVal)}px`}
            mixed={mixed?.blur}
            disabled={!!blurKfs?.length && !!kf && !kf.inRange}
            disabledReason={t('Move the playhead into this clip to edit its keyframes')}
            onReset={() => (onResetBlur ? onResetBlur() : onChange({ blur: 0 }))}
            resetDisabled={!mixed?.blur && !blurKfs?.length && (fl.blur ?? 0) === 0}
            onChange={(v) => {
              if (!blurKfs?.length || !kf) onChange({ blur: v });
              else if (kf.inRange) kf.set('blur', kf.localFrame, v);
            }}
          />
        </div>
        {kf && (
          <KfCell
            kfs={blurKfs}
            localFrame={kf.localFrame}
            inRange={kf.inRange}
            punchValue={blurVal}
            onSet={(frame, next, easing) => kf.set('blur', frame, next, easing)}
            onRemove={(frame) => kf.remove('blur', frame)}
            onSeekLocal={kf.seekLocal}
          />
        )}
      </div>
    </div>
  );
}

const ANCHOR_POINTS: ReadonlyArray<readonly [string, string]> = [
  ['0% 0%', 'TL'], ['50% 0%', 'TC'], ['100% 0%', 'TR'],
  ['0% 50%', 'ML'], ['50% 50%', 'C'], ['100% 50%', 'MR'],
  ['0% 100%', 'BL'], ['50% 100%', 'BC'], ['100% 100%', 'BR'],
];

const ELEVATION_OPTIONS: ReadonlyArray<{ value: ClipElevation; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'card', label: 'Card' },
  { value: 'board', label: 'Board' },
  { value: 'lift', label: 'Lift' },
];

export function TransformSurfaceControl({ item, mixedOrigin, mixedElevation, mixedBorder, onChange }: {
  item: TimelineItem;
  mixedOrigin?: boolean;
  mixedElevation?: boolean;
  mixedBorder?: boolean;
  onChange: (patch: ClipTransform) => void;
}) {
  const t = useT();
  const origin = item.transform?.transformOrigin ?? '50% 50%';
  const elevation = item.transform?.elevation ?? 'none';
  const border = item.transform?.border;
  const borderWidth = border?.width ?? 0;
  const borderColor = border?.color ?? '#DCE3EF';
  const parts = origin.split(/\s+/);
  const ox = parts[0] ?? '50%';
  const oy = parts[1] ?? '50%';
  const selStyle: CSSProperties = {
    background: theme.bg,
    color: theme.text,
    border: `0.5px solid ${theme.borderLight}`,
    borderRadius: 4,
    padding: '3px 6px',
    fontSize: 11,
  };
  return (
    <div className="cc-insp-stack" style={{ marginTop: 8, paddingTop: 8, borderTop: `0.5px solid ${theme.border}` }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span className="cc-insp-label">{t('Anchor')}</span>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 18px)', gap: 2 }}>
          {ANCHOR_POINTS.map(([val, short]) => {
            const active = !mixedOrigin && origin.trim() === val;
            return (
              <button
                key={val}
                type="button"
                title={val}
                aria-label={`${t('Anchor')} ${short}`}
                onClick={() => onChange({ transformOrigin: val })}
                style={{
                  width: 18, height: 18, padding: 0, borderRadius: 3, cursor: 'pointer',
                  border: `1px solid ${active ? theme.accent : theme.borderLight}`,
                  background: active ? theme.accent : theme.bg,
                  color: active ? '#fff' : theme.textDim,
                  fontSize: 8,
                }}
              >
                •
              </button>
            );
          })}
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          <input
            aria-label={t('Anchor X')}
            type="text"
            value={mixedOrigin ? '' : ox}
            placeholder={mixedOrigin ? '—' : '50%'}
            onChange={(e) => onChange({ transformOrigin: `${e.target.value || '50%'} ${oy}` })}
            style={{ ...selStyle, width: 46 }}
          />
          <input
            aria-label={t('Anchor Y')}
            type="text"
            value={mixedOrigin ? '' : oy}
            placeholder={mixedOrigin ? '—' : '50%'}
            onChange={(e) => onChange({ transformOrigin: `${ox} ${e.target.value || '50%'}` })}
            style={{ ...selStyle, width: 46 }}
          />
        </div>
      </div>

      <label className="cc-insp-row">
        <span className="cc-insp-label">{t('Elevation')}</span>
        <select
          className="cc-insp-select"
          value={mixedElevation ? '__mixed' : (['none', 'card', 'board', 'lift'].includes(elevation) ? elevation : 'custom')}
          onChange={(e) => {
            const v = e.target.value;
            if (v !== 'custom') onChange({ elevation: v as ClipElevation });
          }}
        >
          {mixedElevation && <option value="__mixed" disabled>—</option>}
          {ELEVATION_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{t(opt.label)}</option>)}
          {!['none', 'card', 'board', 'lift'].includes(elevation) && <option value="custom">{t('Custom')}</option>}
        </select>
      </label>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <SliderRow
            label={t('Border')}
            val={borderWidth}
            min={0}
            max={24}
            step={1}
            fmt={`${compactNumber(borderWidth)}px`}
            mixed={mixedBorder}
            onReset={() => onChange({ border: { width: 0, color: borderColor } })}
            resetDisabled={!mixedBorder && borderWidth === 0}
            onChange={(width) => onChange({ border: { width, color: borderColor } })}
          />
        </div>
        <input
          aria-label={t('Border color')}
          type="color"
          value={/^#[\da-f]{6}$/i.test(borderColor) ? borderColor : '#DCE3EF'}
          onChange={(e) => onChange({ border: { width: Math.max(1, borderWidth), color: e.target.value } })}
          style={{ width: 22, height: 22, padding: 0, border: 'none', background: 'none', cursor: 'pointer' }}
        />
      </div>
    </div>
  );
}

export function MotionPresetControl({ item, mixedEntrance, mixedExit, onChange }: {
  item: TimelineItem;
  mixedEntrance?: boolean;
  mixedExit?: boolean;
  onChange: (patch: { entrance?: ClipMotionPreset | null; exit?: ClipMotionPreset | null }) => void;
}) {
  const t = useT();
  const renderSlot = (slot: 'entrance' | 'exit', label: string, preset: ClipMotionPreset | undefined, mixed?: boolean) => {
    const dur = preset ? (preset.durationFrames ?? DEFAULT_MOTION_DURATION_FRAMES[preset.type]) : 15;
    const dist = preset?.distancePx ?? 24;
    const hasDist = preset && (preset.type === 'rise' || preset.type === 'land' || preset.type === 'drop' || preset.type === 'result' || preset.type === 'letter');
    return (
      <div className="cc-insp-stack" key={slot}>
        <label className="cc-insp-row">
          <span className="cc-insp-label">{label}</span>
          <select
            className="cc-insp-select"
            value={mixed ? '__mixed' : (preset?.type ?? '')}
            onChange={(e) => {
              const v = e.target.value as ClipMotionPresetType | '';
              if (!v) onChange({ [slot]: null });
              else onChange({ [slot]: { type: v, durationFrames: DEFAULT_MOTION_DURATION_FRAMES[v] } });
            }}
          >
            {mixed && <option value="__mixed" disabled>—</option>}
            <option value="">{t('None@@option')}</option>
            {CLIP_MOTION_PRESET_TYPES.map((type) => (
              <option key={type} value={type}>{t(CLIP_MOTION_PRESET_LABELS[type])}</option>
            ))}
          </select>
        </label>
        {preset && (
          <>
            <SliderRow
              label={t('Duration')}
              val={dur}
              min={1}
              max={Math.max(60, item.durationInFrames)}
              step={1}
              fmt={`${dur}f`}
              onReset={() => onChange({ [slot]: { ...preset, durationFrames: DEFAULT_MOTION_DURATION_FRAMES[preset.type] } })}
              resetDisabled={dur === DEFAULT_MOTION_DURATION_FRAMES[preset.type]}
              onChange={(durationFrames) => onChange({ [slot]: { ...preset, durationFrames } })}
            />
            {hasDist && (
              <SliderRow
                label={t('Distance')}
                val={dist}
                min={0}
                max={200}
                step={2}
                fmt={`${dist}px`}
                onReset={() => onChange({ [slot]: { ...preset, distancePx: undefined } })}
                resetDisabled={preset.distancePx === undefined}
                onChange={(distancePx) => onChange({ [slot]: { ...preset, distancePx } })}
              />
            )}
          </>
        )}
      </div>
    );
  };
  return (
    <div className="cc-insp-stack">
      {renderSlot('entrance', t('Entrance'), item.entrance, mixedEntrance)}
      {renderSlot('exit', t('Exit'), item.exit, mixedExit)}
    </div>
  );
}



// Per-clip WebGL effect stack (effects / builtin:fx-*). Order is render
// order: each card consumes the previous card's output.
export function EffectsControl({ item, onChange, previewStatus }: { item: TimelineItem; onChange: (effects: ClipEffect[]) => void; previewStatus?: SelectedPreviewStatus }) {
  const t = useT();
  const effects = item.effects ?? [];
  const active = effects.filter((fx) => fx.assetId in FX_EFFECTS);
  const addEffect = (assetId: string) => {
    if (assetId) onChange([...effects, { id: `fx_${crypto.randomUUID()}`, assetId, overrides: {} }]);
  };
  const updateEffect = (id: string, patch: Partial<ClipEffect>) => onChange(effects.map((fx) => fx.id === id ? { ...fx, ...patch } : fx));
  const setParam = (effect: ClipEffect, key: string, value: ClipEffectValue) => {
    updateEffect(effect.id, { overrides: { ...effect.overrides, [key]: value } });
  };
  const moveEffect = (index: number, delta: number) => {
    const other = active[index + delta];
    if (!other) return;
    const from = effects.findIndex((fx) => fx.id === active[index].id);
    const to = effects.findIndex((fx) => fx.id === other.id);
    const next = [...effects];
    [next[from], next[to]] = [next[to], next[from]];
    onChange(next);
  };
  const fmt = (step: number | undefined, v: number) => (step && step < 1 ? v.toFixed(2) : String(Math.round(v)));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <select value="" onChange={(e) => addEffect(e.target.value)}
        style={{ width: '100%', background: theme.panelAlt, color: theme.text, border: `0.5px solid ${theme.border}`, borderRadius: 6, padding: '5px 7px', fontSize: 12 }}>
        <option value="">{t('＋ Add effect…')}</option>
        {FX_IDS.map((id) => <option key={id} value={id}>{t(FX_EFFECTS[id].name)}</option>)}
      </select>
      {active.length === 0 && <div style={{ fontSize: 10.5, color: theme.textDim }}>{t('No effects added yet.')}</div>}
      {active.length > 0 && <PreviewFidelityStatus status={previewStatus} />}
      {active.map((effect, index) => {
        const def = FX_EFFECTS[effect.assetId];
        return (
          <div key={effect.id} style={{ display: 'flex', flexDirection: 'column', gap: 9, border: `0.5px solid ${theme.border}`, borderRadius: 4, padding: 9 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: theme.text }}>
              <b style={{ flex: 1 }}>{index + 1}. {t(def.name)}
                {effect.assetId in LUT_EFFECTS && <span style={{ fontSize: 9, fontWeight: 700, color: theme.textDim, border: `0.5px solid ${theme.border}`, borderRadius: 3, padding: '0 3px', marginLeft: 5, verticalAlign: 'middle' }}>LUT</span>}
              </b>
              <button title={t('Move up')} disabled={index === 0} onClick={() => moveEffect(index, -1)}>↑</button>
              <button title={t('Move down')} disabled={index === active.length - 1} onClick={() => moveEffect(index, 1)}>↓</button>
              <button title={t('Remove effect')} onClick={() => onChange(effects.filter((fx) => fx.id !== effect.id))}>×</button>
            </div>
            <div style={{ fontSize: 10.5, color: theme.textDim, opacity: 0.75, lineHeight: 1.4 }}>{t(def.desc)}</div>
            {def.props.map((p) => {
              const raw = effect.overrides?.[p.key] ?? p.default;
              if (p.kind === 'color') {
                const value = Array.isArray(raw) ? raw : p.default;
                return (
                  <label key={p.key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: theme.textDim }}>
                    {t(p.label)}
                    <ColorParamInput value={value} onPick={(rgb) => setParam(effect, p.key, rgb)} />
                  </label>
                );
              }
              const value = typeof raw === 'number' ? raw : p.default;
              return (
                <label key={p.key} style={{ display: 'block', fontSize: 11, color: theme.textDim }}>
                  <div style={{ marginBottom: 4 }}>{t(p.label)} <span style={{ opacity: 0.7 }}>{fmt(p.step, value)}</span></div>
                  <input type="range" min={p.min} max={p.max} step={p.step ?? 0.01} value={value} onChange={(e) => setParam(effect, p.key, Number(e.target.value))} style={{ width: '100%' }} />
                </label>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

