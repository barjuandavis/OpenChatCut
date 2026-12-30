import { useId, useMemo, useState } from 'react';
import { graphicRevisionOf } from '../../graphic-host/overridePatch';
import type { DroppedOverride } from '../../graphic-host/overrides';
import type { GraphicInstance } from '../../graphic-host/types';
import { useT } from '../../i18n/locale';
import { Icon } from '../icons';
import { checkSourceDraft, reviseGraphicSource, sourceDraftOf, type SourceDraft } from './graphicInspectorState';

const FIELDS: ReadonlyArray<readonly [key: keyof SourceDraft, label: string]> = [
  ['html', 'HTML'], ['css', 'CSS'], ['animations', 'Animations (JSON)'],
];

export function GraphicSourceDrawer({ graphic, onChange }: {
  graphic: GraphicInstance;
  onChange: (next: GraphicInstance) => void;
}) {
  const t = useT();
  return (
    <details className="cc-gi-section">
      <summary><Icon name="chevronDown" size={11} /><span>{t('Source')}</span></summary>
      {/* A new definition from outside replaces the draft, which was written against the old one. */}
      <SourceEditor key={graphicRevisionOf(graphic.definition)} graphic={graphic} onChange={onChange} />
    </details>
  );
}

function SourceEditor({ graphic, onChange }: { graphic: GraphicInstance; onChange: (next: GraphicInstance) => void }) {
  const t = useT();
  const id = useId();
  const authored = useMemo(() => sourceDraftOf(graphic.definition), [graphic.definition]);
  const [draft, setDraft] = useState(authored);
  const dirty = FIELDS.some(([key]) => draft[key] !== authored[key]);
  const result = useMemo(() => (dirty ? checkSourceDraft(graphic.definition, draft) : null), [dirty, draft, graphic.definition]);
  const revised = useMemo(() => (result?.ok ? reviseGraphicSource(graphic, result.value) : null), [graphic, result]);
  const issues = result && !result.ok ? result.issues : [];
  return (
    <div className="cc-gi-fields">
      <div className="cc-insp-muted">{t('Changes this clip only. The media pool graphic stays as it is.')}</div>
      {FIELDS.map(([key, label]) => {
        const own = issues.filter(({ path }) => path === key || path.startsWith(`${key}.`));
        return (
          <div className="cc-gi-source" key={key}>
            <label htmlFor={`${id}-${key}`}>{t(label)}</label>
            <textarea
              id={`${id}-${key}`}
              rows={key === 'html' ? 6 : 8}
              spellCheck={false}
              value={draft[key]}
              aria-invalid={own.length > 0 || undefined}
              aria-describedby={own.length > 0 ? `${id}-${key}-error` : undefined}
              onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
            />
            <IssueList id={`${id}-${key}-error`} messages={own.map(({ path, message }) => (path === key ? message : `${path.slice(key.length + 1)}: ${message}`))} />
          </div>
        );
      })}
      <IssueList messages={issues
        .filter(({ path }) => !FIELDS.some(([key]) => path === key || path.startsWith(`${key}.`)))
        .map(({ path, message }) => `${path}: ${message}`)} />
      {revised && <DroppedList dropped={revised.dropped} />}
      <div className="cc-insp-actions">
        <button type="button" className="cc-insp-btn primary" disabled={!revised} onClick={() => revised && onChange(revised.next)}>{t('Apply')}</button>
        <button type="button" className="cc-insp-btn" disabled={!dirty} onClick={() => setDraft(authored)}>{t('Revert')}</button>
      </div>
    </div>
  );
}

function IssueList({ id, messages }: { id?: string; messages: string[] }) {
  if (messages.length === 0) return null;
  return <ul className="cc-gi-error" id={id} role="alert">{messages.map((message) => <li key={message}>{message}</li>)}</ul>;
}

function DroppedList({ dropped }: { dropped: readonly DroppedOverride[] }) {
  const t = useT();
  if (dropped.length === 0) return null;
  return (
    <div className="cc-gi-warning" role="status">
      {t('Applying this removes {n} of your edits:', { n: dropped.length })}
      <ul>{dropped.map(({ kind, key, message }) => <li key={`${kind}.${key}`}>{key}: {message}</li>)}</ul>
    </div>
  );
}
