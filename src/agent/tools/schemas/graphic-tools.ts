import type { AgentToolSchema } from '../../tool-schema';

const HTML = 'HTML/SVG fragment. Give every element worth editing or animating a unique data-part="id"; add data-bind="propKey" to show a prop as its text. Bound to a boolean prop, it instead shows the element when true and hides it when false; it never prints "true" or "false". No script, style, img, event handlers or inline transform.';
const CSS = 'Styles for the fragment. Use classes and var(--name) for props that declare a cssVar. No @import, @font-face, @keyframes, transition, animation, !important or external url().';
const ANIMATIONS = [
  'Declarative tracks, times in ms: { id, label?, target: data-part id, at, duration, ease?, split?: "char"|"word" (HTML text only, not SVG <text> or <tspan>), stagger?, props }.',
  'props maps opacity|x|y|rotate|scale|scaleX|scaleY|strokeDashoffset to [from, to, ...]. ease is an anime.js name such as "outCubic" or "inOutQuad",',
  'or { spring: { stiffness, damping } } with no duration. Keep each id stable across revisions: human timing edits are stored by it.',
  'Tracks on the same target and property must not overlap.',
].join(' ');

const DEFINITION_PROPERTIES = {
  html: { type: 'string', description: HTML },
  css: { type: 'string', description: CSS },
  propSchema: {
    type: 'object',
    description: 'Fields the user can edit, by key: { type: "text"|"color"|"number"|"boolean"|"font"|"select", cssVar? (color/number/font, like "--accent"), unit?, min?, max?, step?, options? (select) }.',
  },
  props: { type: 'object', description: 'Default value for every propSchema key.' },
  animations: { type: 'array', items: { type: 'object' }, description: ANIMATIONS },
  fonts: {
    type: 'array',
    items: { type: 'object' },
    description: 'Web fonts to load: { family, src (https or /path), weight?, style? }.',
  },
};

const TARGET_PROPERTIES = {
  assetId: { type: 'string', description: 'Media pool graphic: id or unique prefix. Pass this or itemId.' },
  itemId: { type: 'string', description: 'Clip on the active timeline: id or unique prefix. Pass this or assetId.' },
};

export const GRAPHIC_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'create_graphic',
    description: [
      'Create a declarative motion graphic (HTML, CSS, props and animation tracks; no JavaScript) in the media pool.',
      'Prefer it over create_motion_graphic_from_code: the user can then edit its text, styles and timing by hand in the inspector, and you can revise it later without losing those edits.',
      'A rejected definition returns every issue with its path. Does not place the graphic; use edit_item adds:[{type:"motion-graphic", assetId}] next.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Asset display name.' },
        width: { type: 'number', description: 'Natural box width in pixels.' },
        height: { type: 'number', description: 'Natural box height in pixels.' },
        durationInFrames: { type: 'number', description: 'Length in timeline frames. Pass this or durationInSeconds.' },
        durationInSeconds: { type: 'number', description: 'Length in seconds. Default: 3, or the end of the last animation when later.' },
        ...DEFINITION_PROPERTIES,
      },
      required: ['name', 'width', 'height', 'html'],
    },
  },
  {
    name: 'inspect_graphic',
    description: [
      'Read a declarative graphic before changing it: its definition, definitionRevision, data-part ids, and for a clip its instanceRevision and every value edited by hand',
      '(propOverrides, partOverrides, trackOverrides). Treat those edits as deliberate and keep them unless the user asks otherwise.',
    ].join(' '),
    input_schema: { type: 'object', properties: { ...TARGET_PROPERTIES } },
  },
  {
    name: 'edit_graphic',
    description: [
      'Revise a declarative graphic. "definition" changes the source of a pool asset or of one clip. Placed clips keep their own copy of a pool asset unless you pass updateClips.',
      'Call inspect_graphic first: a pool asset needs expectedRevision, a clip needs expectedInstanceRevision. Each response returns the next value to pass.',
      'Edits made by hand are kept where they still fit; the rest are returned in droppedOverrides, so tell the user about them.',
      'To adjust one clip, prefer propOverrides, partOverrides or trackOverrides with itemId: they merge into the existing edits, and null resets a value to the definition.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        ...TARGET_PROPERTIES,
        expectedRevision: { type: 'string', description: 'definitionRevision you last read. Required with assetId; checked whenever present.' },
        expectedInstanceRevision: { type: 'string', description: 'itemId only, required: the instanceRevision you last read. It changes with every edit the user makes by hand, so a stale value is refused.' },
        definition: {
          type: 'object',
          description: 'Definition fields to change. Each field present replaces the whole current field.',
          properties: DEFINITION_PROPERTIES,
          additionalProperties: false,
        },
        updateClips: {
          type: 'string',
          enum: ['none', 'matching', 'all'],
          description: 'With assetId: which clips on the active timeline also take the new definition, in the same undo step. none (default) changes the pool asset only; matching skips clips whose own source has diverged; all replaces those too. Compatible hand edits are kept.',
        },
        propOverrides: { type: 'object', description: 'itemId only: { propKey: value | null }.' },
        partOverrides: {
          type: 'object',
          description: 'itemId only: { partId: { translate|rotate|scale|padding|margin|width|height|color|background|border|borderRadius|boxShadow|fontFamily|fontSize|fontWeight|letterSpacing|lineHeight|textAlign: CSS string, opacity: 0..1, customCss: { "kebab-property": value } } | null }.',
        },
        trackOverrides: { type: 'object', description: 'itemId only: { trackId: { at?, duration?, ease?, stagger?, disabled? } | null }.' },
      },
    },
  },
];

export const GRAPHIC_TOOL_NAMES = new Set(GRAPHIC_TOOL_SCHEMAS.map((t) => t.name));
