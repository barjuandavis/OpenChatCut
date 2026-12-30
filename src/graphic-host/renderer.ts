// Mounts a GraphicSpec into a Shadow DOM and writes evaluated frames to it. Markup and CSS always
// pass through the sanitizer here, so an unvalidated project file cannot inject anything.
import { createMediaSourceRevision } from '../editor/mediaSourceRevision';
import { fontFamilyCss } from '../fonts/googleFontCatalog';
import { compileGraphicTimeline, evaluateGraphicAtTime, splitGraphicText } from './evaluator';
import { cssValueError, sanitizeCustomCss, sanitizeGraphicCss, sanitizeGraphicHtml } from './sanitize';
import type {
  AnimatedProp, GraphicFontSpec, GraphicInstance, GraphicPropDef, GraphicPropValue, GraphicSpec, PartStyleOverrides,
} from './types';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
/** `all: initial` keeps editor and export-page styles out, so both paint the same pixels. */
const BASE_CSS = ':host{all:initial;display:block;position:absolute;inset:0}[data-graphic-root]{position:absolute;inset:0}';

const PART_STYLE_PROPERTIES = {
  translate: 'translate', rotate: 'rotate', scale: 'scale', opacity: 'opacity', padding: 'padding', margin: 'margin',
  width: 'width', height: 'height', color: 'color', background: 'background', border: 'border',
  borderRadius: 'border-radius', boxShadow: 'box-shadow', fontFamily: 'font-family', fontSize: 'font-size',
  fontWeight: 'font-weight', letterSpacing: 'letter-spacing', lineHeight: 'line-height', textAlign: 'text-align',
} satisfies Record<Exclude<keyof PartStyleOverrides, 'customCss'>, string>;

const TRANSFORM_PROPS: readonly AnimatedProp[] = ['x', 'y', 'rotate', 'scale', 'scaleX', 'scaleY'];

type StyledElement = HTMLElement | SVGElement;

export interface GraphicRenderer {
  readonly definition: GraphicSpec;
  /** Re-applies props, part styles and tracks from the authored state. Call `renderAt` afterwards. */
  update(instance: GraphicInstance): void;
  /** Paints one timestamp. Depends only on the last update, never on earlier frames. */
  renderAt(timeMs: number): void;
}

// ── fonts ──────────────────────────────────────────────────────────────────

const fontLoads = new Map<string, Promise<unknown>>();

export const graphicFontKey = ({ family, src, weight, style }: GraphicFontSpec): string => (
  `${family}|${src}|${weight ?? '400'}|${style ?? 'normal'}`
);

/** Authored family name in lower case, to the name its files are registered under. */
export type ScopedFamilies = ReadonlyMap<string, string>;

/**
 * `document.fonts` is shared by every graphic, so a family is registered under a name derived from its
 * files. All faces one graphic gives a family share that name, so the browser still picks among weights.
 */
export function scopedFontFamilies(fonts: readonly GraphicFontSpec[] = []): ScopedFamilies {
  const keys = new Map<string, string>();
  for (const font of fonts) {
    const family = font.family.toLowerCase();
    keys.set(family, `${keys.get(family) ?? ''}${graphicFontKey(font)}\n`);
  }
  return new Map([...keys].map(([family, src]) => (
    [family, createMediaSourceRevision({ src }).replace('source-v1-', '__occ_gf_')]
  )));
}

/** Renames bundled families in a font-family list, or in a `font` shorthand. */
// ponytail: an unquoted family in the shorthand also matches when it ends a longer name, such as
// "Inter" in `font: 40px Noto Inter`. Parse the size token if that ever comes up.
function scopeFamilies(value: string, families: ScopedFamilies, shorthand = false): string {
  let scopedValue = value;
  for (const [family, scoped] of families) {
    const name = family.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const pattern = new RegExp(`(^|,${shorthand ? '|\\s' : ''})(\\s*)(["']?)${name}\\3(?=\\s*(?:[,)]|$))`, 'gi');
    scopedValue = scopedValue.replace(pattern, `$1$2"${scoped}"`);
  }
  return scopedValue;
}

/** Renames bundled families in sanitized CSS. A custom property may hold a family for a later `var()`. */
export function scopeFontCss(css: string, families: ScopedFamilies): string {
  if (families.size === 0) return css;
  return css.replace(
    /(^|[{;\s])(font-family|font|--[\w-]+)(\s*:\s*)((?:"[^"]*"|'[^']*'|[^;{}"'])+)/gi,
    (_match, before: string, property: string, colon: string, value: string) => (
      `${before}${property}${colon}${scopeFamilies(value, families, property.toLowerCase() === 'font')}`
    ),
  );
}

/**
 * Takes the fonts of one graphic. Chromium ignores @font-face inside a shadow tree, so faces are
 * registered on the document. Rejects when a face cannot load; a later call tries it again.
 */
export async function loadGraphicFonts(fonts: readonly GraphicFontSpec[] = []): Promise<void> {
  const families = scopedFontFamilies(fonts);
  await Promise.all(fonts.map((font) => {
    const family = families.get(font.family.toLowerCase())!;
    const key = `${family}|${graphicFontKey(font)}`;
    const pending = fontLoads.get(key);
    if (pending) return pending;
    const face = new FontFace(family, `url(${JSON.stringify(font.src)})`, {
      weight: font.weight ?? '400', style: font.style ?? 'normal',
    });
    document.fonts.add(face);
    const load = face.load().catch(() => {
      document.fonts.delete(face);
      fontLoads.delete(key);
      throw new Error(`Could not load font "${font.family}" from ${font.src}`);
    });
    fontLoads.set(key, load);
    return load;
  }));
}

// ── mounting ───────────────────────────────────────────────────────────────

interface SafeSpec { html: string; css: string; families: ScopedFamilies }
const sanitizedSpecs = new WeakMap<GraphicSpec, SafeSpec>();

function sanitizedSpec(definition: GraphicSpec): SafeSpec {
  let safe = sanitizedSpecs.get(definition);
  if (!safe) {
    const families = scopedFontFamilies(definition.fonts);
    safe = {
      html: sanitizeGraphicHtml(definition.html).html,
      css: scopeFontCss(sanitizeGraphicCss(definition.css).css, families),
      families,
    };
    sanitizedSpecs.set(definition, safe);
  }
  return safe;
}

/** Quotes a plain family name, such as "Press Start 2P", which is not valid CSS on its own. */
const familyValue = (value: string, families: ScopedFamilies): string => (
  scopeFamilies(value.includes('(') ? value : fontFamilyCss(value, 'sans-serif'), families)
);

function setSafeProperty(element: StyledElement, property: string, value: string): void {
  if (cssValueError(value) === null) element.style.setProperty(property, value);
}

function applyPartStyles(element: StyledElement, { customCss, ...styles }: PartStyleOverrides, families: ScopedFamilies): void {
  for (const [key, property] of Object.entries(PART_STYLE_PROPERTIES)) {
    const value = styles[key as keyof typeof PART_STYLE_PROPERTIES];
    if (value === undefined) continue;
    setSafeProperty(element, property, key === 'fontFamily' ? familyValue(String(value), families) : String(value));
  }
  for (const [property, value] of Object.entries(sanitizeCustomCss(customCss ?? {}).css)) {
    element.style.setProperty(property, property.startsWith('--') ? scopeFamilies(value, families) : value);
  }
}

function applyCssVar(
  root: HTMLElement, def: GraphicPropDef, value: GraphicPropValue | undefined, families: ScopedFamilies,
): void {
  if (!('cssVar' in def) || !def.cssVar?.startsWith('--') || value === undefined) return;
  const css = def.type === 'number' ? `${value}${def.unit ?? ''}` : String(value);
  setSafeProperty(root, def.cssVar, def.type === 'font' ? familyValue(css, families) : css);
}

/** Replaces a text-only HTML element's content with one inline element per unit. */
function splitText(element: StyledElement, mode: 'char' | 'word'): StyledElement[] {
  const createUnit = (text = ''): StyledElement => {
    const unit = document.createElement('span');
    unit.style.display = 'inline-block';
    unit.textContent = text;
    return unit;
  };
  const units: StyledElement[] = [];
  const content = (element.textContent ?? '').match(/\s+|\S+/g)?.map((token) => {
    if (!token.trim()) return token;
    if (mode === 'word') {
      const word = createUnit(token);
      units.push(word);
      return word;
    }
    const chars = splitGraphicText(token, 'char').map(createUnit);
    units.push(...chars);
    // Without this wrapper a line could break between any two characters.
    const word = createUnit();
    word.style.whiteSpace = 'nowrap';
    word.replaceChildren(...chars);
    return word;
  }) ?? [];
  element.replaceChildren(...content);
  return units;
}

interface AnimatedTarget {
  id: string;
  units: StyledElement[];
  transforms: boolean;
}

export function mountGraphic(host: HTMLElement, instance: GraphicInstance): GraphicRenderer {
  const { definition } = instance;
  // What the project normalizer leaves of a damaged graphic. The clip shows this, and an export stops.
  if (definition.version !== 1 || !definition.html) throw new Error('The stored graphic is incomplete or was made by a newer version');
  const { html, css, families } = sanitizedSpec(definition);
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `${BASE_CSS}\n${css}`;
  const root = document.createElement('div');
  root.dataset.graphicRoot = '';
  root.innerHTML = html;
  for (const element of root.querySelectorAll('[style]')) element.setAttribute('style', scopeFontCss(element.getAttribute('style')!, families));
  shadow.replaceChildren(style, root);

  // Everything an update may change is captured as authored, so clearing an override restores it.
  const authored = Array.from(root.querySelectorAll<StyledElement>('[data-part], [data-bind]'), (element) => ({
    element, part: element.getAttribute('data-part'), bind: element.getAttribute('data-bind'),
    css: element.style.cssText, text: element.childElementCount === 0 ? element.textContent : null,
  }));
  const parts = new Map(authored.flatMap(({ element, part }) => (part ? [[part, element] as const] : [])));

  let compiled: ReturnType<typeof compileGraphicTimeline> = [];
  let targets: AnimatedTarget[] = [];
  let unitCounts: Record<string, number> = {};
  let staticOpacities: Record<string, number> = {};

  const update = ({ propOverrides, partOverrides = {}, trackOverrides }: GraphicInstance): void => {
    const props = { ...definition.props, ...propOverrides };
    root.removeAttribute('style');
    for (const [key, def] of Object.entries(definition.propSchema)) applyCssVar(root, def, props[key], families);

    staticOpacities = {};
    for (const { element, part, bind, css: authoredCss, text } of authored) {
      element.style.cssText = authoredCss;
      const value = bind && Object.hasOwn(props, bind) ? props[bind] : undefined;
      // A bound boolean shows or hides its element; every other type is its text.
      if (value !== undefined && typeof value !== 'boolean') element.textContent = String(value);
      else if (text !== null) element.textContent = text;
      if (part && Object.hasOwn(partOverrides, part)) {
        const styles = partOverrides[part];
        applyPartStyles(element, styles, families);
        if (styles.opacity !== undefined) staticOpacities[part] = styles.opacity;
      }
      if (value === false) element.style.display = 'none';
    }

    compiled = compileGraphicTimeline(definition, trackOverrides);
    targets = compiled.flatMap(({ id, split, props: animated }) => {
      const element = parts.get(id);
      if (!element) return [];
      // CSS transforms do not apply to <tspan>, so the validator refuses to split SVG text.
      const mode = split && element.childElementCount === 0 && element.namespaceURI !== SVG_NAMESPACE
        ? definition.animations.find((track) => track.target === id && track.split)?.split
        : undefined;
      return [{
        id,
        units: mode ? splitText(element, mode) : [element],
        transforms: TRANSFORM_PROPS.some((prop) => animated.has(prop)),
      }];
    });
    unitCounts = Object.fromEntries(targets.map(({ id, units }) => [id, units.length]));
  };

  const renderAt = (timeMs: number): void => {
    const states = evaluateGraphicAtTime(compiled, timeMs, unitCounts, staticOpacities);
    for (const { id, units, transforms } of targets) {
      units.forEach((unit, index) => {
        const { transformCss, opacity, strokeDashoffset } = states[id][index];
        // An opacity-only track must not cancel a transform authored in the graphic's CSS.
        if (transforms) unit.style.transform = transformCss;
        if (opacity !== undefined) unit.style.opacity = String(opacity);
        if (strokeDashoffset !== undefined) unit.style.strokeDashoffset = String(strokeDashoffset);
      });
    }
  };

  update(instance);
  return { definition, update, renderAt };
}
