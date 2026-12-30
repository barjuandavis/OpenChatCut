// Gives persisted graphics a sound structure, so no consumer has to defend against a corrupt file.
// This is not validation: values can still be wrong, and the renderer sanitizes whatever it mounts.
import type { GraphicInstance, GraphicSpec } from './types.js';
import {
  FONT_FIELDS, isGraphicEase, isRecord, isSelectOption, PROP_DEF_FIELDS, TRACK_PATCH_FIELDS,
} from './validate.js';

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const isString: Check = (value) => typeof value === 'string';
const isPropValue: Check = (value) => ['string', 'number', 'boolean'].includes(typeof value);
const isFont: Check = (font) => isRecord(font) && Object.entries(FONT_FIELDS).every(([key, check]) => check(font[key]));
const isPropDef: Check = (def) => isRecord(def) && typeof def.type === 'string'
  && (def.type !== 'select' || Array.isArray(def.options));
const isTrack: Check = (track) => isRecord(track) && typeof track.id === 'string' && typeof track.target === 'string'
  && (track.label === undefined || typeof track.label === 'string')
  && Number.isFinite(track.at) && (track.ease === undefined || isGraphicEase(track.ease))
  && (isRecord(track.ease) || Number.isFinite(track.duration))
  && isRecord(track.props) && Object.values(track.props).every(Array.isArray);

/** Both return the input itself when nothing has to be dropped. */
const entriesWhere = (value: unknown, keep: Check): Fields => {
  if (!isRecord(value)) return {};
  return Object.values(value).every(keep) ? value : Object.fromEntries(Object.entries(value).filter(([, entry]) => keep(entry)));
};
const listWhere = (value: unknown, keep: Check): unknown[] => {
  if (!Array.isArray(value)) return [];
  return value.every(keep) ? value : value.filter(keep);
};

function withFields(raw: Fields, sound: Fields): Fields {
  return Object.entries(sound).every(([key, value]) => raw[key] === value) ? raw : { ...raw, ...sound };
}

/** Keeps the fields named in `checks` that pass. An unknown field could shadow a track's own when merged. */
function soundFields(raw: Fields, checks: Record<string, Check>): Fields {
  const entries = Object.entries(raw);
  const sound = entries.filter(([key, value]) => Object.hasOwn(checks, key) && checks[key](value));
  return sound.length === entries.length ? raw : Object.fromEntries(sound);
}

const PROP_DEF_CHECKS: Record<string, Check> = { ...PROP_DEF_FIELDS, type: isString, label: isString, options: Array.isArray };

function normalizePropSchema(value: unknown): Fields {
  const defs = entriesWhere(value, isPropDef);
  return withFields(defs, Object.fromEntries(Object.entries(defs).map(([key, raw]) => {
    const def = soundFields(raw as Fields, PROP_DEF_CHECKS);
    return [key, def.options ? withFields(def, { options: listWhere(def.options, isSelectOption) }) : def];
  })));
}

function normalizeTrackOverrides(value: unknown, { animations }: GraphicSpec): Fields {
  const patches = entriesWhere(value, isRecord);
  return withFields(patches, Object.fromEntries(Object.entries(patches).map(([id, raw]) => {
    const patch = soundFields(raw as Fields, TRACK_PATCH_FIELDS);
    // A named ease on a spring track is unplayable without a duration, so the spring stays.
    const unplayable = typeof patch.ease === 'string' && patch.duration === undefined
      && animations.some((track) => track.id === id && typeof track.ease === 'object');
    return [id, unplayable ? soundFields(patch, { ...TRACK_PATCH_FIELDS, ease: () => false }) : patch];
  })));
}

/**
 * Keeps every usable field and blanks the rest. `version` is left alone: the renderer refuses any
 * other version, so the clip stays on the timeline with an error instead of being misread.
 */
export function normalizeGraphicSpec(value: unknown): GraphicSpec {
  const raw = isRecord(value) ? value : {};
  return withFields(raw, {
    html: typeof raw.html === 'string' ? raw.html : '',
    css: typeof raw.css === 'string' ? raw.css : '',
    propSchema: normalizePropSchema(raw.propSchema),
    props: entriesWhere(raw.props, isPropValue),
    animations: listWhere(raw.animations, isTrack),
    ...(raw.fonts !== undefined && { fonts: listWhere(raw.fonts, isFont) }),
  }) as unknown as GraphicSpec;
}

export function normalizeGraphicInstance(value: unknown): GraphicInstance {
  const raw = isRecord(value) ? value : {};
  const definition = normalizeGraphicSpec(raw.definition);
  return withFields(raw, {
    definition,
    ...(raw.definitionRevision !== undefined && !isString(raw.definitionRevision) && { definitionRevision: undefined }),
    ...(raw.propOverrides !== undefined && { propOverrides: entriesWhere(raw.propOverrides, isPropValue) }),
    ...(raw.partOverrides !== undefined && { partOverrides: entriesWhere(raw.partOverrides, isRecord) }),
    ...(raw.trackOverrides !== undefined && { trackOverrides: normalizeTrackOverrides(raw.trackOverrides, definition) }),
  }) as unknown as GraphicInstance;
}
