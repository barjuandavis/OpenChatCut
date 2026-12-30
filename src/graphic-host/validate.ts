// Validates untrusted (agent- or project-authored) graphics. Success returns the sanitized copy,
// which is the only one that may be stored or rendered.
import { eases } from 'animejs/easings';
import {
  applyTrackOverrides, compileGraphicTimeline, resolveSpring, splitGraphicText,
} from './evaluator';
import {
  cssValueError, ID_PATTERN, sanitizeCustomCss, sanitizeGraphicCss, sanitizeGraphicHtml, type GraphicPart,
} from './sanitize';
import type {
  GraphicAnimationTrack, GraphicFontSpec, GraphicInstance, GraphicIssue, GraphicPropDef, GraphicPropValue, GraphicSpec,
  GraphicTrackPatch, PartStyleOverrides, SpringEase,
} from './types';

export const MAX_TRACKS = 64;
export const MAX_SPLIT_UNITS = 500;
/** anime.js clamps spring parameters here and stops solving at 60 s. */
const MAX_SPRING_PARAMETER = 10_000;
const MAX_SPRING_MS = 60_000;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: GraphicIssue[] };

type Fields = Record<string, unknown>;
type Report = (code: string, path: string, message: string) => void;
type Check = (value: unknown) => boolean;

const ANIMATED_PROPS = ['opacity', 'x', 'y', 'rotate', 'scale', 'scaleX', 'scaleY', 'strokeDashoffset'];
const PART_STYLES = [
  'translate', 'rotate', 'scale', 'opacity', 'padding', 'margin', 'width', 'height', 'color', 'background', 'border',
  'borderRadius', 'boxShadow', 'fontFamily', 'fontSize', 'fontWeight', 'letterSpacing', 'lineHeight', 'textAlign',
  'customCss',
];
const PROP_DEF_KEYS: Record<GraphicPropDef['type'], string[]> = {
  text: [], boolean: [], image: [], video: [],
  color: ['cssVar'],
  font: ['cssVar'],
  number: ['cssVar', 'unit', 'min', 'max', 'step'],
  select: ['options'],
};

export const isRecord = (value: unknown): value is Fields => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isPositive: Check = (value) => isFiniteNumber(value) && value > 0;
const isNonNegative: Check = (value) => isFiniteNumber(value) && value >= 0;
const optional = (check: Check): Check => (value) => value === undefined || check(value);

// Field rules shared with structure.ts, which drops what fails them from persisted graphics.
const SPRING_FIELDS = {
  stiffness: isPositive,
  damping: isPositive,
  mass: optional(isPositive),
  velocity: optional((value) => isFiniteNumber(value) && Math.abs(value) <= MAX_SPRING_PARAMETER),
};
/** Safe to compile. Only the validator also rejects springs that are too stiff or never settle. */
export const isGraphicEase: Check = (ease) => {
  if (!isRecord(ease)) return typeof ease === 'string' && Object.hasOwn(eases, ease);
  const { spring } = ease;
  return isRecord(spring) && Object.entries(SPRING_FIELDS).every(([key, check]) => check(spring[key]));
};
export const TRACK_PATCH_FIELDS = {
  at: isNonNegative,
  duration: isPositive,
  ease: isGraphicEase,
  stagger: isNonNegative,
  disabled: (value) => typeof value === 'boolean',
} satisfies Record<keyof GraphicTrackPatch, Check>;
export const PROP_DEF_FIELDS = {
  cssVar: (value) => typeof value === 'string' && /^--[A-Za-z][\w-]*$/.test(value),
  unit: (value) => ['px', '%', 'deg', ''].includes(value as string),
  min: isFiniteNumber,
  max: isFiniteNumber,
  step: isPositive,
} satisfies Record<string, Check>;
export const isSelectOption: Check = (option) => (
  typeof option === 'string' || (isRecord(option) && typeof option.label === 'string' && typeof option.value === 'string')
);
export const FONT_FIELDS = {
  family: (value) => typeof value === 'string' && value.trim() !== '' && /^[\p{L}\p{N} _-]+$/u.test(value),
  src: (value) => typeof value === 'string' && /^(https:\/\/|\/(?!\/))[^\s"'()\\<>]+$/i.test(value),
  weight: optional((value) => typeof value === 'string' && /^(normal|bold|\d{1,4}( \d{1,4})?)$/.test(value)),
  style: optional((value) => value === 'normal' || value === 'italic'),
} satisfies Record<keyof GraphicFontSpec, Check>;

function checkRecord(value: unknown, path: string, allowed: string[] | null, report: Report): value is Fields {
  if (!isRecord(value)) {
    report('invalid-type', path, 'must be an object');
    return false;
  }
  for (const key of Object.keys(value)) {
    if (allowed && !allowed.includes(key)) {
      report('unknown-key', `${path}.${key}`, `"${key}" is not supported; use one of: ${allowed.join(', ')}`);
    }
  }
  return true;
}

const optionValues = (options: Array<string | { value: string }>): string[] => (
  options.map((option) => (typeof option === 'string' ? option : option.value))
);

/** Why `value` does not satisfy a valid `def`, or null when it does. */
export function propValueError(def: GraphicPropDef, value: unknown): string | null {
  switch (def.type) {
    case 'text': return typeof value === 'string' ? null : 'must be a string';
    case 'boolean': return typeof value === 'boolean' ? null : 'must be true or false';
    case 'color':
    case 'font': return typeof value === 'string' ? cssValueError(value) : 'must be a CSS string';
    case 'number':
      if (!isFiniteNumber(value)) return 'must be a finite number';
      if (value < (def.min ?? -Infinity)) return `must be at least ${def.min}`;
      return value > (def.max ?? Infinity) ? `must be at most ${def.max}` : null;
    case 'select': {
      const values = optionValues(def.options);
      return values.includes(value as string) ? null : `must be one of: ${values.join(', ')}`;
    }
    case 'image':
    case 'video': return `"${def.type}" props are reserved and not enabled in v1`;
  }
}

function checkPropDef(def: unknown, path: string, report: Report): def is GraphicPropDef {
  if (!isRecord(def) || typeof def.type !== 'string' || !Object.hasOwn(PROP_DEF_KEYS, def.type)) {
    report('invalid-prop-type', path, `type must be one of: ${Object.keys(PROP_DEF_KEYS).join(', ')}`);
    return false;
  }
  const type = def.type as GraphicPropDef['type'];
  checkRecord(def, path, ['type', ...PROP_DEF_KEYS[type]], report);
  if (def.cssVar !== undefined && !PROP_DEF_FIELDS.cssVar(def.cssVar)) {
    report('invalid-css-var', `${path}.cssVar`, 'must look like "--accent"');
  }
  if (type === 'number') {
    if (def.unit !== undefined && !PROP_DEF_FIELDS.unit(def.unit)) {
      report('invalid-unit', `${path}.unit`, 'must be "px", "%", "deg" or ""');
    }
    for (const key of ['min', 'max'] as const) {
      if (def[key] !== undefined && !PROP_DEF_FIELDS[key](def[key])) report('invalid-number', `${path}.${key}`, 'must be a finite number');
    }
    if ((def.min as number) > (def.max as number)) report('invalid-range', path, 'min must not exceed max');
    if (def.step !== undefined && !PROP_DEF_FIELDS.step(def.step)) report('invalid-number', `${path}.step`, 'must be a finite number greater than 0');
  }
  if (type === 'select') {
    const valid = Array.isArray(def.options) && def.options.length > 0 && def.options.every(isSelectOption);
    if (!valid) {
      report('invalid-options', `${path}.options`, 'must be a non-empty list of strings or { label, value }');
      return false;
    }
  }
  return true;
}

function checkFonts(fonts: unknown, report: Report): void {
  if (fonts === undefined) return;
  if (!Array.isArray(fonts)) {
    report('invalid-type', 'fonts', 'must be a list');
    return;
  }
  fonts.forEach((font: unknown, index) => {
    const path = `fonts.${index}`;
    if (!checkRecord(font, path, ['family', 'src', 'weight', 'style'], report)) return;
    if (!FONT_FIELDS.family(font.family)) {
      report('invalid-font', `${path}.family`, 'must be a plain family name');
    }
    if (!FONT_FIELDS.src(font.src)) {
      report('invalid-font', `${path}.src`, 'must be an https:// URL or a path starting with "/"');
    }
    if (!FONT_FIELDS.weight(font.weight)) {
      report('invalid-font', `${path}.weight`, 'must be a string such as "700" or "100 900"');
    }
    if (!FONT_FIELDS.style(font.style)) {
      report('invalid-font', `${path}.style`, 'must be "normal" or "italic"');
    }
  });
}

function checkTiming(track: Fields, path: string, report: Report): void {
  for (const key of ['at', 'stagger'] as const) {
    if (key === 'stagger' && track.stagger === undefined) continue;
    if (!TRACK_PATCH_FIELDS[key](track[key])) report('invalid-time', `${path}.${key}`, 'must be a finite number of ms, 0 or more');
  }
  if (!isRecord(track.ease)) {
    if (track.ease !== undefined && !isGraphicEase(track.ease)) {
      report('invalid-ease', `${path}.ease`, `must be { spring } or one of: ${Object.keys(eases).join(', ')}`);
    }
    if (!TRACK_PATCH_FIELDS.duration(track.duration)) {
      report('invalid-time', `${path}.duration`, 'must be a finite number of ms greater than 0');
    }
    return;
  }
  if (track.duration !== undefined) {
    report('spring-duration', `${path}.duration`, 'remove it: a spring sets its own duration');
  }
  const springPath = `${path}.ease.spring`;
  checkRecord(track.ease, `${path}.ease`, ['spring'], report);
  if (!checkRecord(track.ease.spring, springPath, ['stiffness', 'damping', 'mass', 'velocity'], report)) return;
  const { stiffness, damping, mass = 1, velocity } = track.ease.spring;
  let valid = true;
  for (const [key, value] of Object.entries({ stiffness, damping, mass })) {
    if (SPRING_FIELDS[key as keyof typeof SPRING_FIELDS](value)) continue;
    valid = false;
    report('invalid-spring', `${springPath}.${key}`, 'must be a finite number greater than 0');
  }
  if (!SPRING_FIELDS.velocity(velocity)) {
    valid = false;
    report('invalid-spring', `${springPath}.velocity`, `must be between -${MAX_SPRING_PARAMETER} and ${MAX_SPRING_PARAMETER}`);
  }
  if (!valid) return;
  if (Math.max(stiffness as number, damping as number) / (mass as number) > MAX_SPRING_PARAMETER) {
    report('invalid-spring', springPath, `stiffness / mass and damping / mass must not exceed ${MAX_SPRING_PARAMETER}`);
  } else if (resolveSpring(track.ease as unknown as SpringEase).settlingDuration >= MAX_SPRING_MS) {
    report('invalid-spring', springPath, 'never settles; raise damping, or lower it if the spring is overdamped');
  }
}

function checkTrack(track: unknown, path: string, parts: Map<string, GraphicPart>, report: Report): void {
  const keys = ['id', 'label', 'target', 'split', 'stagger', 'at', 'duration', 'ease', 'props'];
  if (!checkRecord(track, path, keys, report)) return;
  if (typeof track.id !== 'string' || !ID_PATTERN.test(track.id)) {
    report('invalid-id', `${path}.id`, 'must start with a letter and use only letters, digits, "_" or "-"');
  }
  if (track.label !== undefined && typeof track.label !== 'string') report('invalid-type', `${path}.label`, 'must be a string');
  if (track.split !== undefined && track.split !== 'char' && track.split !== 'word') {
    report('invalid-split', `${path}.split`, 'must be "char" or "word"');
  }
  const part = typeof track.target === 'string' ? parts.get(track.target) : undefined;
  if (!part) {
    report('missing-target', `${path}.target`, `no element has data-part="${String(track.target)}"; found: ${[...parts.keys()].join(', ') || 'none'}`);
  } else {
    if (track.split && part.hasMarkup) {
      report('split-markup', `${path}.split`, `"${String(track.target)}" contains nested elements; split a part that holds only text`);
    }
    if (track.split && part.svg) {
      report('split-svg', `${path}.split`, `"${String(track.target)}" is SVG; Chromium does not apply CSS transforms to <tspan>, so SVG text cannot be split. Animate the whole <text>, or use an HTML element`);
    }
    if (part.hasTransform) {
      report('transform-conflict', `${path}.target`, `"${String(track.target)}" has an SVG transform attribute that animation would replace; move it to a parent <g>`);
    }
  }
  checkTiming(track, path, report);
  if (!checkRecord(track.props, `${path}.props`, ANIMATED_PROPS, report)) return;
  if (Object.keys(track.props).length === 0) report('empty-track', `${path}.props`, 'must animate at least one property');
  for (const [prop, keyframes] of Object.entries(track.props)) {
    if (!Array.isArray(keyframes) || keyframes.length < 2 || !keyframes.every(isFiniteNumber)) {
      report('invalid-keyframes', `${path}.props.${prop}`, 'must be [from, to, ...] with at least two finite numbers');
    }
  }
}

/** Cross-track rules. Every track must already be valid on its own. */
function checkTimeline(
  tracks: GraphicAnimationTrack[],
  unitCounts: Record<string, number>,
  /** Locates a problem that any of these tracks may have caused. */
  pathOf: (...trackIds: string[]) => string,
  report: Report,
): void {
  for (const target of new Set(tracks.map((track) => track.target))) {
    const own = tracks.filter((track) => track.target === target);
    const { id } = own.at(-1)!;
    if (new Set(own.map((track) => track.split)).size > 1) {
      report('mixed-split', pathOf(id), `all tracks on "${target}" must use the same split; animate a parent part instead`);
    }
    const props = new Set(own.flatMap((track) => Object.keys(track.props)));
    if (props.has('scale') && (props.has('scaleX') || props.has('scaleY'))) {
      report('scale-conflict', pathOf(id), `"${target}" animates scale together with scaleX/scaleY; use only one form`);
    }
  }
  for (const { id: target, split, props } of compileGraphicTimeline({ animations: tracks })) {
    const lastUnit = split ? Math.max(unitCounts[target] - 1, 0) : 0;
    for (const [prop, compiled] of props) {
      compiled.slice(1).forEach((next, index) => {
        const previous = compiled[index];
        // Unit starts are linear in the unit index, so the first and last unit bound the rest.
        const overlaps = [0, lastUnit].some((unit) => (
          // Tolerates rounding when `duration` was divided into segments.
          previous.at + previous.stagger * unit + previous.durationMs > next.at + next.stagger * unit + 1e-6
        ));
        if (overlaps) {
          const end = previous.at + previous.stagger * lastUnit + previous.durationMs;
          report('track-overlap', pathOf(next.id, previous.id), `"${next.id}" overlaps "${previous.id}" on ${target}.${prop}; "${previous.id}" ends at ${Math.ceil(end)} ms`);
        }
      });
    }
  }
}

function countUnits(
  tracks: GraphicAnimationTrack[],
  parts: Map<string, GraphicPart>,
  props: Record<string, GraphicPropValue>,
): Record<string, number> {
  const modes = new Map(tracks.flatMap(({ target, split }) => (split ? [[target, split] as const] : [])));
  return Object.fromEntries([...modes].map(([target, mode]) => {
    const { bind, text } = parts.get(target)!;
    return [target, splitGraphicText(bind ? String(props[bind]) : text, mode).length];
  }));
}

const totalUnits = (counts: Record<string, number>): number => Object.values(counts).reduce((sum, count) => sum + count, 0);

interface CheckedSpec {
  spec: GraphicSpec;
  parts: Map<string, GraphicPart>;
  unitCounts: Record<string, number>;
}

function checkSpec(input: unknown, issues: GraphicIssue[]): CheckedSpec | null {
  const report: Report = (code, path, message) => { issues.push({ code, path, message }); };
  const keys = ['version', 'html', 'css', 'fonts', 'propSchema', 'props', 'animations'];
  if (!checkRecord(input, 'definition', keys, report)) return null;
  if (input.version !== 1) report('invalid-version', 'version', 'must be 1');
  if (typeof input.html !== 'string') report('invalid-type', 'html', 'must be a string');
  if (typeof input.css !== 'string') report('invalid-type', 'css', 'must be a string');
  if (!Array.isArray(input.animations)) report('invalid-type', 'animations', 'must be a list');
  const { propSchema, props, animations } = input;
  const hasSchema = checkRecord(propSchema, 'propSchema', null, report);
  const hasProps = checkRecord(props, 'props', null, report);
  if (typeof input.html !== 'string' || typeof input.css !== 'string' || !Array.isArray(animations) || !hasSchema || !hasProps) return null;

  const html = sanitizeGraphicHtml(input.html);
  const css = sanitizeGraphicCss(input.css);
  issues.push(...html.issues, ...css.issues);
  checkFonts(input.fonts, report);

  for (const [key, def] of Object.entries(propSchema)) {
    if (!ID_PATTERN.test(key)) report('invalid-id', `propSchema.${key}`, 'must start with a letter and use only letters, digits, "_" or "-"');
    if (!checkPropDef(def, `propSchema.${key}`, report)) continue;
    const error = Object.hasOwn(props, key) ? propValueError(def, props[key]) : 'needs a default value';
    if (error) report('invalid-prop', `props.${key}`, error);
  }
  for (const key of Object.keys(props)) {
    if (!Object.hasOwn(propSchema, key)) report('unknown-prop', `props.${key}`, 'has no propSchema entry');
  }
  for (const key of html.binds) {
    if (!Object.hasOwn(propSchema, key)) report('unknown-prop', 'html', `data-bind="${key}" has no propSchema entry`);
  }

  if (animations.length > MAX_TRACKS) {
    report('too-many-tracks', 'animations', `has ${animations.length} tracks; the limit is ${MAX_TRACKS}`);
    return null;
  }
  const paths = new Map<string, string>();
  animations.forEach((track: unknown, index) => {
    const path = `animations.${index}`;
    checkTrack(track, path, html.parts, report);
    if (!isRecord(track) || typeof track.id !== 'string') return;
    if (paths.has(track.id)) report('duplicate-track', `${path}.id`, `"${track.id}" is already used by ${paths.get(track.id)}`);
    else paths.set(track.id, path);
  });
  if (issues.length > 0) return null;

  const spec = { ...input, html: html.html, css: css.css } as unknown as GraphicSpec;
  const unitCounts = countUnits(spec.animations, html.parts, spec.props);
  if (totalUnits(unitCounts) > MAX_SPLIT_UNITS) {
    report('too-many-units', 'animations', `split text produces ${totalUnits(unitCounts)} units; the limit is ${MAX_SPLIT_UNITS}`);
  }
  checkTimeline(spec.animations, unitCounts, (id) => paths.get(id)!, report);
  return issues.length > 0 ? null : { spec, parts: html.parts, unitCounts };
}

function checkPartOverride(override: unknown, path: string, issues: GraphicIssue[], report: Report): PartStyleOverrides | null {
  if (!checkRecord(override, path, PART_STYLES, report)) return null;
  const { customCss, opacity, ...styles } = override;
  if (opacity !== undefined && !(isFiniteNumber(opacity) && opacity >= 0 && opacity <= 1)) {
    report('invalid-style', `${path}.opacity`, 'must be a number from 0 to 1');
  }
  for (const [key, value] of Object.entries(styles)) {
    if (value === undefined) continue;
    const error = typeof value === 'string' ? cssValueError(value) : 'must be a CSS string such as "12px"';
    if (error) report('invalid-style', `${path}.${key}`, error);
  }
  if (customCss === undefined) return override;
  if (!checkRecord(customCss, `${path}.customCss`, null, report)) return null;
  const sanitized = sanitizeCustomCss(customCss as Record<string, string>, `${path}.customCss`);
  issues.push(...sanitized.issues);
  return { ...override, customCss: sanitized.css };
}

export function validateGraphicSpec(input: unknown): ValidationResult<GraphicSpec> {
  const issues: GraphicIssue[] = [];
  const checked = checkSpec(input, issues);
  return checked ? { ok: true, value: checked.spec } : { ok: false, issues };
}

/** Override problems are reported under `propOverrides.<key>`, `partOverrides.<id>` or `trackOverrides.<id>`. */
export function validateGraphicInstance(input: unknown): ValidationResult<GraphicInstance> {
  const issues: GraphicIssue[] = [];
  const report: Report = (code, path, message) => { issues.push({ code, path, message }); };
  const keys = ['definition', 'definitionRevision', 'propOverrides', 'partOverrides', 'trackOverrides'];
  if (!checkRecord(input, 'instance', keys, report)) return { ok: false, issues };
  if (input.definitionRevision !== undefined && typeof input.definitionRevision !== 'string') {
    report('invalid-type', 'definitionRevision', 'must be a string');
  }
  const checked = checkSpec(input.definition, issues);
  const { propOverrides = {}, partOverrides = {}, trackOverrides = {} } = input;
  const hasProps = checkRecord(propOverrides, 'propOverrides', null, report);
  const hasParts = checkRecord(partOverrides, 'partOverrides', null, report);
  const hasTracks = checkRecord(trackOverrides, 'trackOverrides', null, report);
  if (!checked || !hasProps || !hasParts || !hasTracks) return { ok: false, issues };
  const { spec, parts, unitCounts } = checked;

  for (const [key, value] of Object.entries(propOverrides)) {
    if (!Object.hasOwn(spec.propSchema, key)) {
      report('unknown-prop', `propOverrides.${key}`, 'has no propSchema entry');
      continue;
    }
    const error = propValueError(spec.propSchema[key], value);
    if (error) report('invalid-prop', `propOverrides.${key}`, error);
  }
  const safeParts: [string, PartStyleOverrides][] = [];
  for (const [id, override] of Object.entries(partOverrides)) {
    const path = `partOverrides.${id}`;
    if (!parts.has(id)) report('missing-target', path, `no element has data-part="${id}"`);
    else {
      const safe = checkPartOverride(override, path, issues, report);
      if (safe) safeParts.push([id, safe]);
    }
  }
  const patches = trackOverrides as Record<string, GraphicTrackPatch>;
  const issuesBeforeTracks = issues.length;
  for (const [id, patch] of Object.entries(patches)) {
    const path = `trackOverrides.${id}`;
    const track = spec.animations.find((candidate) => candidate.id === id);
    if (!track) report('missing-track', path, `no track has id "${id}"`);
    else if (checkRecord(patch, path, Object.keys(TRACK_PATCH_FIELDS), report)) {
      if (patch.disabled !== undefined && !TRACK_PATCH_FIELDS.disabled(patch.disabled)) report('invalid-type', `${path}.disabled`, 'must be true or false');
      // Checked even while disabled, so enabling the track again cannot make the graphic invalid.
      const [merged] = applyTrackOverrides([track], { [id]: { ...patch, disabled: false } });
      checkTiming(merged as unknown as Fields, path, report);
    }
  }

  const resolvedProps = { ...spec.props, ...propOverrides as Record<string, GraphicPropValue> };
  const resolvedUnits = countUnits(spec.animations, parts, resolvedProps);
  if (totalUnits(resolvedUnits) > MAX_SPLIT_UNITS) {
    const longest = Object.keys(resolvedUnits)
      .filter((target) => Object.hasOwn(propOverrides, parts.get(target)!.bind ?? ''))
      .sort((a, b) => resolvedUnits[b] - resolvedUnits[a])[0];
    report('too-many-units', `propOverrides.${parts.get(longest)!.bind}`, `split text produces ${totalUnits(resolvedUnits)} units; the limit is ${MAX_SPLIT_UNITS}`);
  }
  if (issues.length === issuesBeforeTracks) {
    // Uses the authored text length: typing a longer title must not invalidate the timing. The
    // evaluator stays deterministic then, because the later track takes over each unit.
    checkTimeline(applyTrackOverrides(spec.animations, patches), unitCounts, (...ids) => (
      `trackOverrides.${ids.find((id) => Object.hasOwn(patches, id))}`
    ), report);
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: {
      ...input as unknown as GraphicInstance,
      definition: spec,
      ...(input.partOverrides !== undefined && { partOverrides: Object.fromEntries(safeParts) }),
    },
  };
}
