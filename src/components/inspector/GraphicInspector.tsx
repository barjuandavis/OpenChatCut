import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import './GraphicInspector.css';
import { cssValueError } from '../../graphic-host/sanitize';
import type { GraphicInstance, GraphicPropDef, GraphicPropValue } from '../../graphic-host/types';
import { useT } from '../../i18n/locale';
import { FontFamilyPicker } from './FontFamilyPicker';
import { ColorSwatch, CommitField, GraphicRow, NumberCommitField } from './GraphicFields';
import { GraphicMotionPanel } from './GraphicMotionPanel';
import { GraphicPartsPanel } from './GraphicPartsPanel';
import { GraphicSourceDrawer } from './GraphicSourceDrawer';
import { applyGraphicEdit, graphicEditCounts, resetAllPatch, unsupportedCss, type GraphicEdit } from './graphicInspectorState';
import { useHistoryGesture } from './historyGesture';
import { resolveInspectorTextAreaRows } from './inspectorTextArea';
import { SliderRow } from './InspectorKeyframeControls';
import { SectionLabel } from './InspectorVisualControls';

const PANELS = [['content', 'Content'], ['parts', 'Parts'], ['motion', 'Motion']] as const;
type Panel = (typeof PANELS)[number][0];

export function GraphicInspector({ graphic, onChange, onSyncFromAsset }: {
  graphic: GraphicInstance;
  onChange?: (next: GraphicInstance) => void;
  onSyncFromAsset?: () => void;
}) {
  const t = useT();
  const id = useId();
  const [panel, setPanel] = useState<Panel>('content');
  const [error, setError] = useState<string | null>(null);
  // Two edits can fire before React re-renders (blur, then click), so each builds on the last.
  const latest = useRef(graphic);
  useEffect(() => { latest.current = graphic; });
  const counts = graphicEditCounts(graphic);
  const total = counts.content + counts.parts + counts.motion;

  if (!onChange) return <div className="cc-insp-muted">{t('This graphic cannot be edited here.')}</div>;

  const onEdit: GraphicEdit = (patch) => {
    const result = applyGraphicEdit(latest.current, patch);
    setError(result.error);
    if (result.next) {
      latest.current = result.next;
      onChange(result.next);
    }
    return result.error;
  };
  const onTabKey = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = PANELS.findIndex(([name]) => name === panel);
    const next = PANELS[(index + step + PANELS.length) % PANELS.length][0];
    setPanel(next);
    document.getElementById(`${id}-${next}`)?.focus();
  };
  return (
    <div className="cc-gi">
      <SectionLabel onReset={() => { onEdit(resetAllPatch(graphic)); }} resetDisabled={total === 0}>
        {total > 0 ? t('Graphic, {n} edited', { n: total }) : t('Graphic')}
      </SectionLabel>
      <div className="cc-gi-tabs" role="tablist" aria-label={t('Graphic')}>
        {PANELS.map(([name, label]) => (
          <button
            key={name}
            id={`${id}-${name}`}
            type="button"
            role="tab"
            aria-selected={panel === name}
            aria-controls={`${id}-panel`}
            tabIndex={panel === name ? 0 : -1}
            onClick={() => setPanel(name)}
            onKeyDown={onTabKey}
          >
            {t(label)}
            {counts[name] > 0 && <span className="cc-gi-dot" role="img" aria-label={t('{n} edited', { n: counts[name] })} />}
          </button>
        ))}
      </div>
      <div className="cc-gi-panel" id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${panel}`}>
        {panel === 'content' && <ContentPanel graphic={graphic} onEdit={onEdit} />}
        {panel === 'parts' && <GraphicPartsPanel graphic={graphic} onEdit={onEdit} />}
        {panel === 'motion' && <GraphicMotionPanel graphic={graphic} onEdit={onEdit} />}
      </div>
      {/* Controls that have no message slot of their own, such as swatches and sliders. */}
      <div className="cc-gi-sr" aria-live="polite">{error}</div>
      <GraphicSourceDrawer graphic={graphic} onChange={onChange} />
      {onSyncFromAsset && (
        <button
          type="button"
          className="cc-insp-btn cc-gi-sync"
          title={t('Replaces this clip\'s source with the media pool version and keeps your edits where they still fit.')}
          onClick={onSyncFromAsset}
        >
          {t('Update from media pool')}
        </button>
      )}
    </div>
  );
}

function ContentPanel({ graphic, onEdit }: { graphic: GraphicInstance; onEdit: GraphicEdit }) {
  const t = useT();
  const { propSchema, props } = graphic.definition;
  const entries = Object.entries(propSchema);
  if (entries.length === 0) return <div className="cc-insp-muted">{t('This graphic has no content fields. Style its elements in Parts.')}</div>;
  return entries.map(([key, def]) => {
    const override = graphic.propOverrides?.[key];
    return (
      <PropField
        key={key}
        name={propLabel(key)}
        def={def}
        authored={props[key]}
        value={override ?? props[key]}
        modified={override !== undefined}
        onSet={(value) => onEdit({ propOverrides: { [key]: value } })}
      />
    );
  });
}

/** "headlineText" and "headline_text" both read "Headline text". */
function propLabel(key: string): string {
  const words = key.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function PropField({ name, def, authored, value, modified, onSet }: {
  name: string;
  def: GraphicPropDef;
  authored: GraphicPropValue;
  value: GraphicPropValue;
  modified: boolean;
  onSet: (value: GraphicPropValue | null) => string | null;
}) {
  const t = useT();
  const id = useId();
  const gesture = useHistoryGesture();
  const row = { label: name, modified, onReset: () => { onSet(null); }, resetTitle: t('Reset to {value}', { value: String(authored) }) };
  switch (def.type) {
    case 'text':
      return (
        <GraphicRow {...row} htmlFor={id} stacked>
          <textarea
            id={id}
            className="cc-gi-input cc-insp-textarea"
            rows={resolveInspectorTextAreaRows(value)}
            value={String(value)}
            // One undo step per visit to the field, not per keystroke.
            onFocus={gesture.onKeyDown}
            onBlur={gesture.onKeyUp}
            onChange={(event) => { onSet(event.target.value); }}
          />
        </GraphicRow>
      );
    case 'number': {
      const { min, max, step = 1, unit = '' } = def;
      if (min === undefined || max === undefined || min >= max) {
        return <NumberCommitField {...row} value={Number(value)} min={min} max={max} step={step} suffix={unit || undefined} onCommit={onSet} />;
      }
      return (
        <div className={modified ? 'cc-gi-slider modified' : 'cc-gi-slider'}>
          <SliderRow label={name} val={Number(value)} min={min} max={max} step={step} fmt={`${Number(value)}${unit}`} onChange={(next) => { onSet(next); }} onReset={row.onReset} resetDisabled={!modified} />
        </div>
      );
    }
    case 'color':
      return (
        <CommitField
          {...row}
          value={String(value)}
          check={(draft) => (draft.trim() ? cssValueError(draft) ?? (unsupportedCss('background', draft.trim()) && t('"{value}" is not a color', { value: draft.trim() })) : null)}
          onCommit={(draft) => onSet(draft.trim() || null)}
          leading={<ColorSwatch label={t('Pick {name}', { name })} value={String(value)} onPick={onSet} />}
        />
      );
    case 'boolean':
      return (
        <GraphicRow {...row} htmlFor={id}>
          <input id={id} type="checkbox" checked={value === true} onChange={(event) => { onSet(event.target.checked); }} />
        </GraphicRow>
      );
    case 'font':
      return (
        <GraphicRow {...row}>
          <FontFamilyPicker
            className="cc-insp-select"
            showRefresh={false}
            emptyLabel={t('Authored')}
            style={{ fontSize: 11, background: 'var(--cc-inset)' }}
            value={String(value).replace(/^"(.*)"$/, '$1')}
            onChange={(family) => { onSet(family ? `"${family.replace(/["\\]/g, '')}"` : null); }}
          />
        </GraphicRow>
      );
    case 'select':
      return (
        <GraphicRow {...row} htmlFor={id}>
          <select id={id} className="cc-insp-select" value={String(value)} onChange={(event) => { onSet(event.target.value); }}>
            {def.options.map((option) => {
              const { label, value: optionValue } = typeof option === 'string' ? { label: option, value: option } : option;
              return <option key={optionValue} value={optionValue}>{label}</option>;
            })}
          </select>
        </GraphicRow>
      );
    // The v1 validator rejects media props, so no stored graphic has them.
    case 'image':
    case 'video':
      return null;
  }
}
