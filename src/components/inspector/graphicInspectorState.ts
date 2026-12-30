import type { GraphicInstance, GraphicSpec, PartStyleOverrides } from '../../graphic-host/types';
import { sanitizeCustomCss } from '../../graphic-host/sanitize';
import { validateGraphicSpec, type ValidationResult } from '../../graphic-host/validate';
import { editGraphicOverrides, graphicRevisionOf, type GraphicOverridePatch } from '../../graphic-host/overridePatch';
import { reconcileGraphicRevision, type DroppedOverride } from '../../graphic-host/overrides';

/** Applies an edit. Returns the reason when it was refused, or null when it was applied. */
export type GraphicEdit = (patch: GraphicOverridePatch) => string | null;

export type StyleField = Exclude<keyof PartStyleOverrides, 'opacity' | 'customCss'>;

export const cssPropertyOf = (field: string): string => field.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);

const UNITS: Partial<Record<StyleField, string>> = {
  translate: 'px', rotate: 'deg', padding: 'px', margin: 'px', width: 'px', height: 'px',
  borderRadius: 'px', fontSize: 'px', letterSpacing: 'px',
};

/** "24" means 24px in a length field, as in every design tool. */
export function normalizeStyleValue(field: StyleField, raw: string): string {
  const value = raw.trim().replace(/;$/, '').trim();
  const unit = UNITS[field];
  if (!unit || value.includes('(')) return value;
  return value.split(/\s+/).map((token) => (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(token) ? token + unit : token)).join(' ');
}

/** Browser-only: a syntactically safe value can still be meaningless for its property. */
export function unsupportedCss(property: string, value: string): string | null {
  if (typeof CSS === 'undefined' || property.startsWith('--') || CSS.supports(property, value)) return null;
  return CSS.supports(property, 'initial') ? `"${value}" is not a valid ${property}` : `"${property}" is not a CSS property`;
}

const STEPS: Partial<Record<StyleField, number>> = { scale: 0.05, lineHeight: 0.05, letterSpacing: 0.1, fontWeight: 100 };

/** Steps a single numeric value and keeps its unit. Null when the value is not one number. */
export function nudgeStyleValue(field: StyleField, value: string, direction: 1 | -1, large: boolean): string | null {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/i.exec(value.trim());
  if (!match) return null;
  const step = (STEPS[field] ?? 1) * (large && field !== 'fontWeight' ? 10 : 1);
  return `${Number((Number(match[1]) + direction * step).toFixed(4))}${match[2]}`;
}

/** Splits on top-level whitespace, so `calc(1px + 2px)` stays whole. */
export function splitTranslate(value = ''): [x: string, y: string] {
  const tokens = value.match(/(?:[^\s(]|\((?:[^()]|\([^()]*\))*\))+/g) ?? [];
  return [tokens[0] ?? '', tokens[1] ?? ''];
}

export function joinTranslate(x: string, y: string): string | null {
  const isZero = (value: string) => !value || /^[+-]?0*\.?0*[a-z%]*$/i.test(value);
  return isZero(x) && isZero(y) ? null : `${x || '0px'} ${y || '0px'}`;
}

/** Accepts a pasted `property: value;` line in the property field. */
export function parseCssLine(line: string): { property: string; value: string } | null {
  const match = /^\s*(--[\w-]+|-?[a-z][a-z-]*)\s*:\s*([^;]*);?\s*$/i.exec(line);
  if (!match) return null;
  return { property: match[1].startsWith('--') ? match[1] : match[1].toLowerCase(), value: match[2].trim() };
}

/** Live check of one custom CSS row against the sanitizer and the part's other rows. */
export function customCssRowError(property: string, value: string, others: readonly string[]): string | null {
  if (!property && !value) return null;
  if (!property) return 'Enter a property name';
  if (others.includes(property)) return `"${property}" already has a row`;
  // An empty value is an unfinished row, but a forbidden property should say so at once.
  const issue = sanitizeCustomCss({ [property]: value || 'initial' }).issues[0];
  if (issue) return issue.message;
  return value ? unsupportedCss(property, value) : null;
}

export function applyGraphicEdit(
  instance: GraphicInstance,
  patch: GraphicOverridePatch,
): { next: GraphicInstance; error: null } | { next: null; error: string } {
  const result = editGraphicOverrides(instance, patch);
  return result.ok
    ? { next: result.value, error: null }
    : { next: null, error: result.issues.map(({ message }) => message).join('; ') };
}

export function graphicEditCounts(graphic: GraphicInstance): { content: number; parts: number; motion: number } {
  const parts = Object.values(graphic.partOverrides ?? {}).reduce((sum, { customCss, ...styles }) => (
    sum + Object.keys(styles).length + Object.keys(customCss ?? {}).length
  ), 0);
  return {
    content: Object.keys(graphic.propOverrides ?? {}).length,
    parts,
    motion: Object.values(graphic.trackOverrides ?? {}).reduce((sum, patch) => sum + Object.keys(patch).length, 0),
  };
}

const allNull = (entries: object | undefined): Record<string, null> => (
  Object.fromEntries(Object.keys(entries ?? {}).map((key) => [key, null]))
);

export const resetAllPatch = (graphic: GraphicInstance): GraphicOverridePatch => ({
  propOverrides: allNull(graphic.propOverrides),
  partOverrides: allNull(graphic.partOverrides),
  trackOverrides: allNull(graphic.trackOverrides),
});

export interface SourceDraft { html: string; css: string; animations: string }

export const sourceDraftOf = ({ html, css, animations }: GraphicSpec): SourceDraft => (
  { html, css, animations: JSON.stringify(animations, null, 2) }
);

export function checkSourceDraft(definition: GraphicSpec, draft: SourceDraft): ValidationResult<GraphicSpec> {
  let animations: unknown;
  try {
    animations = JSON.parse(draft.animations);
  } catch (error) {
    return { ok: false, issues: [{ code: 'json', path: 'animations', message: (error as Error).message }] };
  }
  return validateGraphicSpec({ ...definition, html: draft.html, css: draft.css, animations });
}

/** The whole next instance. All override keys are present, because the store keeps the map of an absent key. */
export function reviseGraphicSource(graphic: GraphicInstance, definition: GraphicSpec): { next: GraphicInstance; dropped: DroppedOverride[] } {
  const { instance, diagnostics } = reconcileGraphicRevision(graphic, definition, graphicRevisionOf(definition));
  return {
    next: { propOverrides: undefined, partOverrides: undefined, trackOverrides: undefined, ...instance },
    dropped: diagnostics,
  };
}
