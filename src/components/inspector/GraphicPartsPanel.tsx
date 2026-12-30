import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cssValueError, sanitizeGraphicHtml, type GraphicPart } from '../../graphic-host/sanitize';
import type { GraphicInstance, PartStyleOverrides } from '../../graphic-host/types';
import { useT } from '../../i18n/locale';
import { Icon } from '../icons';
import { FontFamilyPicker } from './FontFamilyPicker';
import { ColorSwatch, CommitField, GraphicRow } from './GraphicFields';
import {
  cssPropertyOf, customCssRowError, joinTranslate, normalizeStyleValue, nudgeStyleValue, parseCssLine,
  splitTranslate, unsupportedCss, type GraphicEdit, type StyleField,
} from './graphicInspectorState';
import { SliderRow } from './InspectorKeyframeControls';

interface PartProps {
  partId: string;
  part: GraphicPart;
  styles: PartStyleOverrides;
  onEdit: GraphicEdit;
}

interface StyleProps extends PartProps {
  field: StyleField;
  label: string;
  placeholder?: string;
}

const styleCheck = (field: StyleField) => (draft: string): string | null => {
  const value = normalizeStyleValue(field, draft);
  return value ? cssValueError(value) ?? unsupportedCss(cssPropertyOf(field), value) : null;
};

function StyleTextField({ field, label, placeholder, partId, styles, onEdit, color }: StyleProps & { color?: boolean }) {
  const t = useT();
  const value = styles[field] ?? '';
  const set = (next: string | null) => onEdit({ partOverrides: { [partId]: { [field]: next } } });
  return (
    <CommitField
      label={label}
      value={value}
      modified={!!value}
      placeholder={placeholder ?? t('Authored')}
      check={styleCheck(field)}
      nudge={(draft, direction, large) => nudgeStyleValue(field, draft, direction, large)}
      onCommit={(draft) => set(normalizeStyleValue(field, draft) || null)}
      onReset={() => set(null)}
      leading={color && <ColorSwatch label={t('Pick {name}', { name: label })} value={value} onPick={set} />}
    />
  );
}

function StyleSelectField({ field, label, options, partId, styles, onEdit }: StyleProps & {
  options: ReadonlyArray<readonly [value: string, label: string]>;
}) {
  const t = useT();
  const value = styles[field] ?? '';
  const set = (next: string | null) => { onEdit({ partOverrides: { [partId]: { [field]: next } } }); };
  return (
    <GraphicRow label={label} modified={!!value} onReset={() => set(null)}>
      <select className="cc-insp-select" aria-label={label} value={value} onChange={(event) => set(event.target.value || null)}>
        <option value="">{t('Authored')}</option>
        {value && !options.some(([option]) => option === value) && <option value={value}>{value}</option>}
        {options.map(([option, text]) => <option key={option} value={option}>{t(text)}</option>)}
      </select>
    </GraphicRow>
  );
}

function FontField({ partId, styles, onEdit }: PartProps) {
  const t = useT();
  const set = (next: string | null) => { onEdit({ partOverrides: { [partId]: { fontFamily: next } } }); };
  return (
    <GraphicRow label={t('Font')} modified={!!styles.fontFamily} onReset={() => set(null)}>
      <FontFamilyPicker
        className="cc-insp-select"
        showRefresh={false}
        emptyLabel={t('Authored')}
        style={{ fontSize: 11, background: 'var(--cc-inset)' }}
        value={(styles.fontFamily ?? '').replace(/^"(.*)"$/, '$1')}
        // Quoted, because names such as Exo 2 are not valid unquoted.
        onChange={(family) => set(family ? `"${family.replace(/["\\]/g, '')}"` : null)}
      />
    </GraphicRow>
  );
}

function TranslateFields({ partId, styles, onEdit }: PartProps) {
  const t = useT();
  const current = splitTranslate(styles.translate);
  const setAxis = (axis: 0 | 1, raw: string | null) => {
    const next: [string, string] = [...current];
    next[axis] = raw ? normalizeStyleValue('translate', raw) : '';
    return onEdit({ partOverrides: { [partId]: { translate: joinTranslate(...next) } } });
  };
  return (['X', 'Y'] as const).map((name, index) => {
    const axis = index as 0 | 1;
    const value = current[axis] || '0px';
    return (
      <CommitField
        key={name}
        label={t('Move {axis}', { axis: name })}
        value={value}
        modified={joinTranslate(value, '') !== null}
        check={(draft) => (splitTranslate(draft)[1] ? t('Enter one length') : styleCheck('translate')(draft))}
        nudge={(draft, direction, large) => nudgeStyleValue('translate', draft, direction, large)}
        onCommit={(draft) => setAxis(axis, draft)}
        onReset={() => setAxis(axis, null)}
      />
    );
  });
}

function CssRow({ property, value, others, onSave, onRemove }: {
  property: string;
  value: string;
  others: readonly string[];
  /** Returns why the row was refused, or null once it is applied. */
  onSave: (property: string, value: string) => string | null;
  onRemove: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState({ property, value });
  const [refused, setRefused] = useState<string | null>(null);
  const valueRef = useRef<HTMLInputElement>(null);
  useEffect(() => setDraft({ property, value }), [property, value]);
  const error = refused ?? customCssRowError(draft.property.trim(), draft.value.trim(), others);
  const update = (patch: Partial<typeof draft>) => {
    setRefused(null);
    setDraft((current) => ({ ...current, ...patch }));
  };
  const save = () => {
    const next = { property: draft.property.trim(), value: draft.value.trim() };
    if (error || !next.property || !next.value) return;
    if (next.property === property && next.value === value) return;
    setRefused(onSave(next.property, next.value));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') save();
    if (event.key === 'Escape') {
      event.stopPropagation();
      update({ property, value });
    }
  };
  return (
    <div className="cc-gi-css-row" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) save();
    }}>
      <input
        className="cc-gi-input"
        aria-label={t('CSS property')}
        aria-invalid={error ? true : undefined}
        autoFocus={!property}
        placeholder="filter"
        spellCheck={false}
        value={draft.property}
        onKeyDown={onKeyDown}
        onChange={(event) => {
          // Typing ":" or pasting a whole declaration moves on to the value.
          const line = parseCssLine(event.target.value);
          if (!line) return update({ property: event.target.value });
          update({ property: line.property, value: line.value || draft.value });
          valueRef.current?.focus();
        }}
      />
      <span aria-hidden>:</span>
      <input
        ref={valueRef}
        className="cc-gi-input"
        aria-label={t('CSS value')}
        aria-invalid={error ? true : undefined}
        placeholder="blur(2px)"
        spellCheck={false}
        value={draft.value}
        onKeyDown={onKeyDown}
        onChange={(event) => update({ value: event.target.value })}
      />
      <button type="button" className="cc-insp-reset" aria-label={t('Remove {name}', { name: draft.property || t('property') })} title={t('Remove')} onClick={onRemove}>
        <Icon name="x" size={11} />
      </button>
      {error && <div className="cc-gi-error" role="alert">{error}</div>}
    </div>
  );
}

function CustomCssRows({ partId, part, styles, onEdit }: PartProps) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const rows = Object.entries(styles.customCss ?? {});
  const names = rows.map(([property]) => property);
  const patch = (customCss: Record<string, string | null>) => onEdit({ partOverrides: { [partId]: { customCss } } });
  return (
    <>
      {part.svg && <div className="cc-insp-muted">{t('This is an SVG shape. Set its color with fill or stroke.')}</div>}
      {rows.map(([property, value]) => (
        <CssRow
          key={property}
          property={property}
          value={value}
          others={names.filter((name) => name !== property)}
          onSave={(name, next) => patch(name === property ? { [name]: next } : { [property]: null, [name]: next })}
          onRemove={() => patch({ [property]: null })}
        />
      ))}
      {adding && (
        <CssRow
          property=""
          value=""
          others={names}
          onSave={(name, next) => {
            const refused = patch({ [name]: next });
            if (!refused) setAdding(false);
            return refused;
          }}
          onRemove={() => setAdding(false)}
        />
      )}
      <button type="button" className="cc-gi-add" disabled={adding} onClick={() => setAdding(true)}>
        <Icon name="plus" size={11} />{t('Add property')}
      </button>
    </>
  );
}

function StyleSection({ title, count, initiallyOpen, children }: {
  title: string;
  count: number;
  initiallyOpen?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  // Only the first render decides, so editing a field never collapses or reopens a section.
  const [open] = useState(initiallyOpen || count > 0);
  return (
    <details className="cc-gi-section" open={open}>
      <summary>
        <Icon name="chevronDown" size={11} />
        <span>{title}</span>
        {count > 0 && <span className="cc-gi-count">{t('{n} edited', { n: count })}</span>}
      </summary>
      <div className="cc-gi-fields">{children}</div>
    </details>
  );
}

const WEIGHTS = [
  ['300', 'Light'], ['400', 'Regular'], ['500', 'Medium'], ['600', 'Semibold'], ['700', 'Bold'], ['800', 'Extra bold'], ['900', 'Black'],
] as const;
const ALIGNMENTS = [['left', 'Left'], ['center', 'Center'], ['right', 'Right'], ['justify', 'Justify']] as const;

function PartStyles(props: PartProps) {
  const t = useT();
  const { partId, styles, onEdit } = props;
  const count = (...fields: Array<keyof PartStyleOverrides>) => fields.filter((field) => styles[field] !== undefined).length;
  const opacity = styles.opacity ?? 1;
  return (
    <>
      <StyleSection title={t('Typography')} initiallyOpen={!props.part.svg} count={count('fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'textAlign')}>
        <FontField {...props} />
        <StyleTextField {...props} field="fontSize" label={t('Size')} />
        <StyleSelectField {...props} field="fontWeight" label={t('Weight')} options={WEIGHTS} />
        <StyleTextField {...props} field="lineHeight" label={t('Line height')} />
        <StyleTextField {...props} field="letterSpacing" label={t('Letter spacing')} />
        <StyleSelectField {...props} field="textAlign" label={t('Align')} options={ALIGNMENTS} />
      </StyleSection>
      <StyleSection title={t('Color')} initiallyOpen={!props.part.svg} count={count('color', 'background')}>
        <StyleTextField {...props} field="color" label={t('Text')} color />
        <StyleTextField {...props} field="background" label={t('Fill')} color />
      </StyleSection>
      <StyleSection title={t('Position')} initiallyOpen count={count('translate', 'rotate', 'scale', 'opacity')}>
        <TranslateFields {...props} />
        <StyleTextField {...props} field="rotate" label={t('Rotate')} placeholder="0deg" />
        <StyleTextField {...props} field="scale" label={t('Scale')} placeholder="1" />
        <SliderRow
          label={t('Opacity')}
          val={opacity}
          min={0}
          max={1}
          step={0.01}
          inputScale={100}
          fmt={`${Math.round(opacity * 100)}%`}
          onChange={(value) => { onEdit({ partOverrides: { [partId]: { opacity: value } } }); }}
          onReset={() => { onEdit({ partOverrides: { [partId]: { opacity: null } } }); }}
          resetDisabled={styles.opacity === undefined}
        />
      </StyleSection>
      <StyleSection title={t('Spacing and size')} count={count('padding', 'margin', 'width', 'height')}>
        <StyleTextField {...props} field="padding" label={t('Padding')} />
        <StyleTextField {...props} field="margin" label={t('Margin')} />
        <StyleTextField {...props} field="width" label={t('Width')} />
        <StyleTextField {...props} field="height" label={t('Height')} />
      </StyleSection>
      <StyleSection title={t('Border and shadow')} count={count('border', 'borderRadius', 'boxShadow')}>
        <StyleTextField {...props} field="border" label={t('Border')} placeholder="1px solid #ffffff" />
        <StyleTextField {...props} field="borderRadius" label={t('Radius')} />
        <StyleTextField {...props} field="boxShadow" label={t('Shadow')} placeholder="0 4px 12px #0008" />
      </StyleSection>
      <StyleSection title={t('Custom CSS')} initiallyOpen={props.part.svg} count={Object.keys(styles.customCss ?? {}).length}>
        <CustomCssRows {...props} />
      </StyleSection>
    </>
  );
}

export function GraphicPartsPanel({ graphic, onEdit }: { graphic: GraphicInstance; onEdit: GraphicEdit }) {
  const t = useT();
  const { html, animations } = graphic.definition;
  const parts = useMemo(() => [...sanitizeGraphicHtml(html).parts], [html]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = parts.find(([id]) => id === selectedId) ?? parts[0];
  if (!selected) {
    return <div className="cc-insp-muted">{t('This graphic has no named parts. Add data-part="name" to an element in Source to style it here.')}</div>;
  }
  const [partId, part] = selected;
  const styles = graphic.partOverrides?.[partId];
  return (
    <>
      <div className="cc-gi-parts" role="group" aria-label={t('Parts')}>
        {parts.map(([id, entry]) => {
          const boundText = entry.bind ? graphic.propOverrides?.[entry.bind] ?? graphic.definition.props[entry.bind] : entry.text;
          return (
            <button key={id} type="button" aria-pressed={id === partId} onClick={() => setSelectedId(id)}>
              <span className="cc-gi-part-id">{id}</span>
              <span className="cc-gi-part-text">{entry.hasMarkup ? '' : String(boundText ?? '').trim()}</span>
              {animations.some((track) => track.target === id) && <span title={t('Animated')}><Icon name="diamond" size={9} /></span>}
              {graphic.partOverrides?.[id] && <span className="cc-gi-dot" role="img" aria-label={t('Edited')} />}
            </button>
          );
        })}
      </div>
      <div className="cc-gi-part-head">
        <strong>{partId}</strong>
        <button type="button" className="cc-insp-group-reset" disabled={!styles} onClick={() => { onEdit({ partOverrides: { [partId]: null } }); }}>
          {t('Reset part')}
        </button>
      </div>
      <PartStyles key={partId} partId={partId} part={part} styles={styles ?? {}} onEdit={onEdit} />
    </>
  );
}
