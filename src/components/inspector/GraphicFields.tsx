import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useT } from '../../i18n/locale';
import { Icon } from '../icons';
import { useHistoryGesture } from './historyGesture';

/** Label, control and reset. The dot marks a value that differs from the authored graphic. */
export function GraphicRow({ label, htmlFor, modified, onReset, resetTitle, error, errorId, stacked, children }: {
  label: string;
  htmlFor?: string;
  modified: boolean;
  onReset: () => void;
  resetTitle?: string;
  error?: string | null;
  errorId?: string;
  stacked?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const reset = resetTitle ?? t('Reset {name}', { name: label });
  return (
    <div className={`cc-gi-row${modified ? ' modified' : ''}${stacked ? ' stacked' : ''}`}>
      <label className="cc-gi-label" htmlFor={htmlFor} title={label}>{label}</label>
      <div className="cc-gi-control">{children}</div>
      <button type="button" className="cc-insp-reset" disabled={!modified} aria-label={t('Reset {name}', { name: label })} title={reset} onClick={onReset}>
        <Icon name="undo" size={11} />
      </button>
      {error && <div className="cc-gi-error" id={errorId} role="alert">{error}</div>}
    </div>
  );
}

interface CommitFieldProps {
  label: string;
  value: string;
  modified: boolean;
  /** Returns why the value was refused, or null once it is applied. */
  onCommit: (value: string) => string | null;
  onReset: () => void;
  /** Checks the draft on every keystroke, before anything is applied. */
  check?: (draft: string) => string | null;
  /** Steps the value for ArrowUp/ArrowDown. Null when it is not a number. */
  nudge?: (value: string, direction: 1 | -1, large: boolean) => string | null;
  placeholder?: string;
  suffix?: string;
  resetTitle?: string;
  leading?: ReactNode;
}

/** Text input that applies on Enter or blur, so a half-typed value never reaches the canvas. */
export function CommitField({
  label, value, modified, onCommit, onReset, check, nudge, placeholder, suffix, resetTitle, leading,
}: CommitFieldProps) {
  const id = useId();
  const gesture = useHistoryGesture();
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const [commits, setCommits] = useState(0);
  const cancelled = useRef(false);
  // Also after each commit: "24" becomes "24px" even when that equals the previous value.
  useEffect(() => {
    setDraft(value);
    setError(null);
  }, [value, commits]);

  const commit = (next: string) => {
    if (next.trim() === value) {
      setDraft(value);
      setError(null);
      return;
    }
    const refused = check?.(next) ?? onCommit(next);
    setDraft(next);
    setError(refused);
    if (!refused) setCommits((count) => count + 1);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') commit(draft);
    if (event.key === 'Escape') {
      event.stopPropagation();
      cancelled.current = true;
      event.currentTarget.blur();
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const next = nudge?.(draft || placeholder || '', event.key === 'ArrowUp' ? 1 : -1, event.shiftKey);
    if (!next) return;
    event.preventDefault();
    gesture.onKeyDown();
    commit(next);
  };
  return (
    <GraphicRow label={label} htmlFor={id} modified={modified} onReset={onReset} resetTitle={resetTitle} error={error} errorId={`${id}-error`}>
      {leading}
      <input
        id={id}
        className="cc-gi-input"
        type="text"
        spellCheck={false}
        autoComplete="off"
        value={draft}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(event) => {
          setDraft(event.target.value);
          setError(event.target.value.trim() ? check?.(event.target.value) ?? null : null);
        }}
        onKeyDown={onKeyDown}
        onKeyUp={gesture.onKeyUp}
        onBlur={() => {
          gesture.onKeyUp();
          if (cancelled.current) {
            cancelled.current = false;
            setDraft(value);
            setError(null);
          } else commit(draft);
        }}
      />
      {suffix && <span className="cc-gi-suffix">{suffix}</span>}
    </GraphicRow>
  );
}

export function NumberCommitField({ value, min, max, step = 1, onCommit, ...props }: Omit<CommitFieldProps, 'value' | 'onCommit' | 'nudge' | 'check'> & {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onCommit: (value: number) => string | null;
}) {
  const t = useT();
  const clamp = (next: number) => Math.min(max ?? Infinity, Math.max(min ?? -Infinity, next));
  return (
    <CommitField
      {...props}
      value={String(value)}
      check={(draft) => (draft.trim() && Number.isFinite(Number(draft)) ? null : t('Enter a number'))}
      nudge={(draft, direction, large) => {
        const current = Number(draft);
        return draft.trim() && Number.isFinite(current)
          ? String(Number(clamp(current + direction * step * (large ? 10 : 1)).toFixed(4)))
          : null;
      }}
      onCommit={(draft) => onCommit(Number(draft))}
    />
  );
}

/** Swatch for the native color picker. Shows any CSS color, and a dashed box when unset. */
export function ColorSwatch({ label, value, onPick }: { label: string; value: string; onPick: (hex: string) => void }) {
  const gesture = useHistoryGesture();
  return (
    <span className={`cc-gi-swatch${value ? '' : ' unset'}`} style={value ? { background: value } : undefined}>
      <input
        type="color"
        aria-label={label}
        value={/^#[\da-f]{6}$/i.test(value) ? value : '#000000'}
        onInput={(event) => onPick(event.currentTarget.value)}
        {...gesture}
      />
    </span>
  );
}
