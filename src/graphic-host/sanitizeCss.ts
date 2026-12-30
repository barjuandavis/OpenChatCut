// Parsed CSS allowlist. Everything returned is re-serialized from what was checked,
// so nothing the parser skipped can reach a stylesheet.
import type { GraphicIssue } from './types';

export const MAX_CSS_BYTES = 32 * 1024;

const SAFE_FUNCTIONS = new Set([
  'var', 'calc', 'min', 'max', 'clamp', 'round', 'mod', 'rem', 'abs', 'sign', 'sin', 'cos', 'tan',
  'asin', 'acos', 'atan', 'atan2', 'pow', 'sqrt', 'hypot', 'log', 'exp',
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix', 'light-dark',
  'linear-gradient', 'radial-gradient', 'conic-gradient',
  'repeating-linear-gradient', 'repeating-radial-gradient', 'repeating-conic-gradient',
  'blur', 'brightness', 'contrast', 'drop-shadow', 'grayscale', 'hue-rotate', 'invert', 'opacity', 'saturate', 'sepia',
  'translate', 'translatex', 'translatey', 'translatez', 'translate3d', 'rotate', 'rotatex', 'rotatey', 'rotatez',
  'rotate3d', 'scale', 'scalex', 'scaley', 'scalez', 'scale3d', 'skew', 'skewx', 'skewy', 'matrix', 'matrix3d',
  'perspective', 'path', 'polygon', 'circle', 'ellipse', 'inset', 'rect', 'xywh',
  'minmax', 'repeat', 'fit-content', 'counter', 'counters',
  'url', // Same-document fragments only, enforced in cssValueError.
  '', // Bare grouping parentheses.
]);
const GROUP_RULES = new Set(['@media', '@supports', '@container']);

/** Properties covered by dedicated PartStyleOverrides fields, plus shorthands that reset them. */
const DEDICATED = new Set([
  'translate', 'rotate', 'scale', 'opacity', 'padding', 'margin', 'width', 'height', 'color', 'background',
  'border', 'border-radius', 'box-shadow', 'font-family', 'font-size', 'font-weight', 'letter-spacing',
  'line-height', 'text-align', 'font', 'all',
]);

/** Matches selectors that reach outside the graphic. */
const PAGE_ROOT = /(^|[\s>+~,(])(html|body)(?![\w-])|:(root|host)/i;

const CLOSER: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

export const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** Index just past the string opening at `start`, or -1 when it is unterminated. */
function stringEnd(css: string, start: number): number {
  for (let i = start + 1; i < css.length; i += 1) {
    if (css[i] === css[start]) return i + 1;
    if (css[i] === '\n' || css[i] === '\r' || css[i] === '\f') return -1;
  }
  return -1;
}

/** Drops comments. Throws on syntax that could make a browser tokenize the text differently. */
function normalizeCss(css: string): string {
  let out = '';
  for (let i = 0; i < css.length;) {
    const char = css[i];
    if (char === '"' || char === "'") {
      const end = stringEnd(css, i);
      if (end < 0) throw new Error('unterminated string');
      if (/[\\<\0]/.test(css.slice(i, end))) throw new Error('"\\" and "<" are not allowed; write the literal character');
      out += css.slice(i, end);
      i = end;
    } else if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated comment');
      out += ' ';
      i = end + 2;
    } else if (char === '\\' || char === '<' || char === '\0') {
      throw new Error('"\\" and "<" are not allowed; write the literal character');
    } else {
      out += char;
      i += 1;
    }
  }
  return out;
}

/** First index of a `stops` character outside strings and brackets, or the text length. */
function findStop(css: string, start: number, stops: string): number {
  const open: string[] = [];
  for (let i = start; i < css.length;) {
    const char = css[i];
    if (open.length === 0 && stops.includes(char)) return i;
    if (char === '"' || char === "'") {
      i = stringEnd(css, i);
      continue;
    }
    if (CLOSER[char]) open.push(CLOSER[char]);
    else if (')]}'.includes(char) && open.pop() !== char) throw new Error(`unbalanced "${char}"`);
    i += 1;
  }
  if (open.length > 0) throw new Error(`missing "${open.at(-1)}"`);
  return css.length;
}

/** `css` must already be normalized. */
function valueError(css: string): string | null {
  if (!css) return 'value is empty';
  findStop(css, 0, ''); // Throws on unbalanced brackets.
  const bare = css.replace(/"[^"]*"|'[^']*'/g, (text) => `"${' '.repeat(text.length - 2)}"`);
  if (/[;{}!@]/.test(bare)) return '"!important", ";", "@" and blocks are not allowed in a value';
  for (const match of bare.matchAll(/(?<![\w-])([\w-]*)\(/g)) {
    const name = match[1].toLowerCase();
    if (!SAFE_FUNCTIONS.has(name)) return `function ${name}() is not allowed`;
    if (name === 'url' && !/^url\(\s*(["']?)#[\w-]+\1\s*\)/i.test(css.slice(match.index))) {
      return 'url() may only reference a fragment in the same graphic, such as url(#gradient)';
    }
  }
  return null;
}

/** Why a single CSS value is unsafe, or null when it is safe. */
export function cssValueError(value: string): string | null {
  // Callers keep the raw value, and `url(/**/#a)` is not the fragment it would normalize to.
  if (value.includes('/*')) return 'comments are not allowed in a value';
  try {
    return valueError(normalizeCss(value).trim());
  } catch (error) {
    return (error as Error).message;
  }
}

const unprefixed = (property: string): string => property.replace(/^-(webkit|moz|ms|o)-/, '');

function propertyError(property: string, allowTransform: boolean): string | null {
  if (property.startsWith('--')) return /^--[\w-]+$/.test(property) ? null : 'invalid custom property name';
  if (!/^-?[a-z][a-z-]*$/.test(property)) return 'not a kebab-case CSS property';
  const base = unprefixed(property);
  if (/^(transition|animation)/.test(base)) return 'motion must be declared in `animations`';
  if (base === 'behavior' || base === 'binding') return 'executable CSS is not allowed';
  if (base === 'transform' && !allowTransform) return '`transform` is animation-owned; use translate, rotate or scale';
  return null;
}

type Report = (code: string, message: string) => void;

/** `css` must already be normalized. Returns the safe declarations. */
function parseDeclarations(css: string, allowTransform: boolean, report: Report): string {
  const safe: string[] = [];
  for (let i = 0; i < css.length;) {
    const end = findStop(css, i, ';');
    const declaration = css.slice(i, end).trim();
    i = end + 1;
    if (!declaration) continue;
    const colon = declaration.indexOf(':');
    const name = declaration.slice(0, Math.max(colon, 0)).trim();
    const property = name.startsWith('--') ? name : name.toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    const error = propertyError(property, allowTransform) ?? valueError(value);
    if (error) report('css-declaration', `"${declaration.slice(0, 80)}": ${error}`);
    else safe.push(`${property}: ${value}`);
  }
  return safe.join('; ');
}

function parseRules(css: string, report: Report): string {
  const safe: string[] = [];
  for (let i = 0; i < css.length;) {
    const stop = findStop(css, i, '{;}');
    const prelude = css.slice(i, stop).trim().replace(/\s+/g, ' ');
    if (css[stop] !== '{') {
      if (prelude || css[stop] === '}') report('css-rule', `"${prelude.slice(0, 80)}" is not an allowed rule`);
      i = stop + 1;
      continue;
    }
    const end = findStop(css, stop + 1, '}');
    if (end === css.length) throw new Error('missing "}"');
    const body = css.slice(stop + 1, end);
    i = end + 1;
    if (prelude.startsWith('@')) {
      if (GROUP_RULES.has(prelude.split(/[\s(]/, 1)[0].toLowerCase()) && !/\b(url|src)\(/i.test(prelude)) {
        safe.push(`${prelude} {\n${parseRules(body, report)}\n}`);
      } else report('css-rule', `"${prelude.slice(0, 80)}" is not an allowed rule`);
    } else if (!prelude || PAGE_ROOT.test(prelude.replace(/"[^"]*"|'[^']*'/g, '""'))) {
      report('css-selector', `"${prelude.slice(0, 80)}": select elements inside the graphic, not the page root`);
    } else {
      safe.push(`${prelude} { ${parseDeclarations(body, true, report)} }`);
    }
  }
  return safe.join('\n');
}

export function sanitizeGraphicCss(css: string, path = 'css'): { css: string; issues: GraphicIssue[] } {
  const issues: GraphicIssue[] = [];
  const report: Report = (code, message) => issues.push({ code, path, message });
  if (byteLength(css) > MAX_CSS_BYTES) {
    report('css-too-large', `CSS exceeds ${MAX_CSS_BYTES} bytes`);
    return { css: '', issues };
  }
  try {
    return { css: parseRules(normalizeCss(css), report), issues };
  } catch (error) {
    report('css-syntax', (error as Error).message);
    return { css: '', issues };
  }
}

/** Sanitizes a `style` attribute, which may not use transform or any url(). */
export function sanitizeInlineStyle(css: string, report: Report): string {
  try {
    const safe = parseDeclarations(normalizeCss(css), false, report);
    if (!/url\(/i.test(safe)) return safe;
    report('css-declaration', 'url() is not allowed in a style attribute; use the graphic CSS');
  } catch (error) {
    report('css-syntax', (error as Error).message);
  }
  return '';
}

export function sanitizeCustomCss(
  customCss: Record<string, string>,
  path = 'customCss',
): { css: Record<string, string>; issues: GraphicIssue[] } {
  const issues: GraphicIssue[] = [];
  const safe: [string, string][] = [];
  let bytes = 0;
  for (const [property, value] of Object.entries(customCss)) {
    const error = propertyError(property, false)
      ?? (DEDICATED.has(unprefixed(property)) ? 'use the dedicated part style field instead' : null)
      ?? (typeof value === 'string' ? cssValueError(value) : 'value must be a string');
    if (error) issues.push({ code: 'custom-css', path: `${path}.${property}`, message: `"${property}": ${error}` });
    else {
      safe.push([property, value]);
      bytes += byteLength(property + value);
    }
  }
  if (bytes > MAX_CSS_BYTES) {
    issues.push({ code: 'css-too-large', path, message: `customCss exceeds ${MAX_CSS_BYTES} bytes` });
    return { css: {}, issues };
  }
  return { css: Object.fromEntries(safe), issues };
}
