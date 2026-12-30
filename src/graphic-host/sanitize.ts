// Tokenizer-based HTML/SVG allowlist. The output is re-serialized from parsed tokens and is
// always safe to mount; `issues` lists everything that was removed so the validator can reject it.
import { byteLength, cssValueError, sanitizeInlineStyle } from './sanitizeCss';
import type { GraphicIssue } from './types';

export { cssValueError, sanitizeCustomCss, sanitizeGraphicCss } from './sanitizeCss';

export const MAX_HTML_BYTES = 64 * 1024;
export const MAX_NODES = 500;
/** IDs that end up in attributes, CSS and dotted issue paths. */
export const ID_PATTERN = /^[A-Za-z][\w-]{0,63}$/;

const byLowerCase = (names: string): Map<string, string> => (
  new Map(names.split(' ').map((name) => [name.toLowerCase(), name]))
);
const HTML_TAGS = byLowerCase('div span p h1 h2 h3 h4 h5 h6 section header footer ul li strong em br');
const SVG_TAGS = byLowerCase(
  'svg g path rect circle ellipse line polyline polygon defs linearGradient radialGradient stop clipPath mask text tspan',
);
const PHRASING_TAGS = new Set(['span', 'strong', 'em', 'br', 'svg']);
const ATTRIBUTES = byLowerCase(
  'data-part data-bind class id style role aria-label xmlns viewBox preserveAspectRatio d pathLength points offset '
  + 'x y x1 y1 x2 y2 cx cy r rx ry width height fill stroke stroke-width stroke-linecap stroke-linejoin '
  + 'stroke-dasharray stroke-dashoffset stop-color stop-opacity clip-path transform transform-box transform-origin',
);
const PLAIN_TEXT_ATTRIBUTES = new Set(['class', 'role', 'aria-label']);
/** Disallowed elements whose content is raw text, not markup. */
const RAW_TEXT_TAGS = new Set([
  'script', 'style', 'iframe', 'noscript', 'noembed', 'noframes', 'textarea', 'title', 'xmp', 'template',
]);
const VOID_TAGS = new Set([
  'br', 'link', 'meta', 'embed', 'img', 'input', 'base', 'hr', 'source', 'track', 'wbr', 'area', 'col', 'param',
]);
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

export interface GraphicPart {
  svg: boolean;
  /** Contains element children, so its text cannot be split. */
  hasMarkup: boolean;
  /** Carries an SVG `transform` attribute, which an animated transform would replace. */
  hasTransform: boolean;
  bind?: string;
  text: string;
}

export interface SanitizedHtml {
  html: string;
  parts: Map<string, GraphicPart>;
  binds: Set<string>;
  issues: GraphicIssue[];
}

function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([\da-f]+)|#(\d+)|([a-z]+));/gi, (whole, hex, decimal, name) => {
    if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : whole;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
  });
}

const escapeAttribute = (value: string): string => (
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
);

interface Tag {
  name: string;
  attributes: [name: string, value: string][];
  selfClosing: boolean;
  end: number;
}

/** Reads the start tag whose name begins at `start`. Returns null when it never ends. */
function readTag(html: string, start: number): Tag | null {
  const skip = (from: number, chars: RegExp): number => {
    let index = from;
    while (index < html.length && chars.test(html[index])) index += 1;
    return index;
  };
  let i = skip(start, /[^\s/>]/);
  const name = html.slice(start, i).toLowerCase();
  const attributes: Tag['attributes'] = [];
  let selfClosing = false;
  while ((i = skip(i, /\s/)) < html.length) {
    if (html[i] === '>') return { name, attributes, selfClosing, end: i + 1 };
    if (html[i] === '/') {
      selfClosing = true;
      i += 1;
      continue;
    }
    selfClosing = false;
    const nameEnd = skip(i + 1, /[^\s/>=]/);
    const attribute = html.slice(i, nameEnd).toLowerCase();
    let value = '';
    i = skip(nameEnd, /\s/);
    if (html[i] === '=') {
      i = skip(i + 1, /\s/);
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, i + 1);
        if (end < 0) return null;
        value = html.slice(i + 1, end);
        i = end + 1;
      } else {
        const end = skip(i, /[^\s>]/);
        value = html.slice(i, end);
        i = end;
      }
    }
    attributes.push([attribute, decodeEntities(value)]);
  }
  return null;
}

/** Why an allowlisted attribute's value is unsafe, or null when it is safe. */
function attributeError(name: string, value: string, tag: string, svg: boolean): string | null {
  if (name === 'xmlns') return tag === 'svg' && value === SVG_NAMESPACE ? null : `must be ${SVG_NAMESPACE} on <svg>`;
  if (name === 'data-part' || name === 'data-bind' || name === 'id') {
    return ID_PATTERN.test(value) ? null : 'must start with a letter and use only letters, digits, "_" or "-"';
  }
  if (PLAIN_TEXT_ATTRIBUTES.has(name)) return null;
  if (name === 'transform' && !svg) return 'is only valid on SVG elements';
  return value.trim() ? cssValueError(value) : null;
}

interface OpenElement {
  name: string;
  /** Null for a removed element: its whole subtree is dropped. */
  tag: string | null;
  svg: boolean;
  part?: GraphicPart;
}

export function sanitizeGraphicHtml(html: string): SanitizedHtml {
  const issues: GraphicIssue[] = [];
  const parts = new Map<string, GraphicPart>();
  const binds = new Set<string>();
  const report = (code: string, message: string): void => { issues.push({ code, path: 'html', message }); };
  const reject = (code: string, message: string): SanitizedHtml => {
    report(code, message);
    return { html: '', parts: new Map(), binds: new Set(), issues };
  };
  if (byteLength(html) > MAX_HTML_BYTES) return reject('html-too-large', `HTML exceeds ${MAX_HTML_BYTES} bytes`);

  let out = '';
  let nodes = 0;
  const stack: OpenElement[] = [];
  const addText = (text: string): void => {
    if (stack.at(-1)?.tag === null) return;
    out += text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    for (const { part } of stack) if (part) part.text += decodeEntities(text);
  };
  const close = (): void => {
    const element = stack.pop()!;
    if (element.tag) out += `</${element.tag}>`;
  };

  const open = (tag: Tag, name: string, svg: boolean): void => {
    const safe = new Map<string, string>();
    for (const [rawName, rawValue] of tag.attributes) {
      const attribute = ATTRIBUTES.get(rawName);
      if (!attribute) {
        report('html-attribute', `attribute "${rawName.slice(0, 40)}" is not allowed on <${name}>`);
        continue;
      }
      if (safe.has(attribute)) {
        report('html-attribute', `duplicate attribute "${attribute}" on <${name}>`);
        continue;
      }
      if (attribute === 'style') {
        const style = sanitizeInlineStyle(rawValue, (code, message) => report(code, `<${name} style>: ${message}`));
        if (style) safe.set(attribute, style);
        continue;
      }
      const error = attributeError(attribute, rawValue, name, svg);
      if (error) report('html-attribute', `${attribute} on <${name}>: ${error}`);
      else safe.set(attribute, rawValue);
    }

    for (const element of stack) if (element.part) element.part.hasMarkup = true;
    const bind = safe.get('data-bind');
    if (bind) binds.add(bind);
    const id = safe.get('data-part');
    let part: GraphicPart | undefined;
    if (id && parts.has(id)) report('duplicate-part', `data-part="${id}" is used more than once`);
    else if (id) {
      part = { svg, hasMarkup: false, hasTransform: safe.has('transform'), bind, text: '' };
      parts.set(id, part);
    }

    out += `<${name}${[...safe].map(([key, value]) => ` ${key}="${escapeAttribute(value)}"`).join('')}>`;
    if (name !== 'br') {
      stack.push({ name: tag.name, tag: name, svg, part });
      if (tag.selfClosing) close();
    }
  };

  for (let i = 0; i < html.length;) {
    if (html[i] !== '<') {
      const next = html.indexOf('<', i);
      const end = next < 0 ? html.length : next;
      addText(html.slice(i, end));
      i = end;
    } else if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      if (end < 0) return reject('html-syntax', 'unterminated comment');
      i = end + 3;
    } else if (/[!?]/.test(html[i + 1] ?? '')) {
      const end = html.indexOf('>', i);
      if (end < 0) return reject('html-syntax', 'unterminated markup declaration');
      report('html-element', `"${html.slice(i, Math.min(end + 1, i + 40))}" is not allowed`);
      i = end + 1;
    } else if (/^<\/[a-z]/i.test(html.slice(i, i + 3))) {
      const end = html.indexOf('>', i);
      if (end < 0) return reject('html-syntax', 'unterminated closing tag');
      const name = html.slice(i + 2, end).trim().toLowerCase();
      i = end + 1;
      if (stack.at(-1)?.name === name) close();
      else {
        report('html-syntax', `</${name.slice(0, 40)}> does not match the open <${stack.at(-1)?.name ?? 'nothing'}>`);
        if (stack.some((element) => element.name === name)) {
          while (stack.at(-1)!.name !== name) close();
          close();
        }
      }
    } else if (/[a-z]/i.test(html[i + 1] ?? '')) {
      const tag = readTag(html, i + 1);
      if (!tag) return reject('html-syntax', `unterminated tag at character ${i}`);
      i = tag.end;
      nodes += 1;
      if (nodes > MAX_NODES) return reject('html-too-many-nodes', `HTML exceeds ${MAX_NODES} elements`);
      const parent = stack.at(-1);
      if (parent?.tag !== null) {
        const inSvg = parent?.svg ?? false;
        const canonical = inSvg || tag.name === 'svg' ? SVG_TAGS.get(tag.name) : HTML_TAGS.get(tag.name);
        if (canonical) {
          if (!inSvg && !PHRASING_TAGS.has(tag.name) && stack.some((element) => element.name === 'p')) {
            report('html-syntax', `<p> cannot contain <${canonical}>; browsers would move it out`);
          }
          open(tag, canonical, inSvg || canonical === 'svg');
          continue;
        }
        report('html-element', `<${tag.name.slice(0, 40)}> is not allowed ${inSvg ? 'inside <svg>' : 'here'}`);
      }
      if (RAW_TEXT_TAGS.has(tag.name)) {
        const offset = html.slice(i).search(new RegExp(`</${tag.name}[\\s/>]`, 'i'));
        if (offset < 0) return reject('html-syntax', `<${tag.name}> is never closed`);
        i = html.indexOf('>', i + offset) + 1 || html.length;
      } else if (!tag.selfClosing && !VOID_TAGS.has(tag.name)) stack.push({ name: tag.name, tag: null, svg: false });
    } else {
      addText('<');
      i += 1;
    }
  }
  while (stack.length > 0) {
    report('html-syntax', `<${stack.at(-1)!.name}> is never closed`);
    close();
  }
  return { html: out, parts, binds, issues };
}
