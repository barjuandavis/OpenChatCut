// npx tsx src/components/inspector/graphic-inspector.verify.ts
import assert from 'node:assert/strict';
import { patchGraphicInstance } from '../../editor/graphicItem';
import type { GraphicInstance } from '../../graphic-host/types';
import { validateGraphicInstance } from '../../graphic-host/validate';
import type { GraphicOverridePatch } from '../../graphic-host/overridePatch';
import {
  applyGraphicEdit, checkSourceDraft, customCssRowError, graphicEditCounts, joinTranslate, normalizeStyleValue,
  nudgeStyleValue, parseCssLine, resetAllPatch, reviseGraphicSource, sourceDraftOf, splitTranslate,
} from './graphicInspectorState';

const authored: GraphicInstance = {
  definition: {
    version: 1,
    html: '<div data-part="card"><h1 data-part="title" data-bind="headline"></h1><svg><path data-part="line" d="M0 0h9"></path></svg></div>',
    css: '.x { color: red }',
    propSchema: { headline: { type: 'text' }, size: { type: 'number', min: 10, max: 90 } },
    props: { headline: 'Hello', size: 40 },
    animations: [
      { id: 'title-in', target: 'title', at: 0, duration: 400, ease: 'outCubic', props: { opacity: [0, 1] } },
      { id: 'title-out', target: 'title', at: 2000, duration: 300, props: { opacity: [1, 0] } },
      { id: 'card-in', target: 'card', at: 0, ease: { spring: { stiffness: 170, damping: 26 } }, props: { y: [40, 0] } },
    ],
  },
  definitionRevision: 'r1',
};
const edit = (graphic: GraphicInstance, patch: GraphicOverridePatch): GraphicInstance => {
  const result = applyGraphicEdit(graphic, patch);
  assert.equal(result.error, null);
  assert.ok(validateGraphicInstance(result.next).ok);
  return result.next!;
};
const refuse = (graphic: GraphicInstance, patch: GraphicOverridePatch, reason: RegExp): void => {
  const result = applyGraphicEdit(graphic, patch);
  assert.equal(result.next, null);
  assert.match(result.error!, reason);
};

// Props: recorded as an override, the definition is untouched, authored value means no override.
const titled = edit(authored, { propOverrides: { headline: 'Bye' } });
assert.deepEqual(titled.propOverrides, { headline: 'Bye' });
assert.equal(titled.definition.props.headline, 'Hello');
assert.equal(edit(titled, { propOverrides: { headline: 'Hello' } }).propOverrides, undefined);
assert.equal(edit(titled, { propOverrides: { headline: null } }).propOverrides, undefined);
refuse(authored, { propOverrides: { size: 91 } }, /at most 90/);

// Parts: fields merge, resetting the last one leaves no empty residue.
let styled = edit(authored, { partOverrides: { title: { color: '#ff0000' } } });
styled = edit(styled, { partOverrides: { title: { fontSize: '24px', customCss: { filter: 'blur(2px)' } } } });
styled = edit(styled, { partOverrides: { title: { customCss: { 'mix-blend-mode': 'screen' } } } });
assert.deepEqual(styled.partOverrides, {
  title: { color: '#ff0000', fontSize: '24px', customCss: { filter: 'blur(2px)', 'mix-blend-mode': 'screen' } },
});
styled = edit(styled, { partOverrides: { title: { customCss: { filter: null, 'mix-blend-mode': null } } } });
assert.deepEqual(styled.partOverrides, { title: { color: '#ff0000', fontSize: '24px' } });
assert.equal(edit(styled, { partOverrides: { title: { color: null, fontSize: null } } }).partOverrides, undefined);
assert.equal(edit(styled, { partOverrides: { title: null } }).partOverrides, undefined);
refuse(authored, { partOverrides: { title: { opacity: 2 } } }, /0 to 1/);
refuse(authored, { partOverrides: { title: { color: 'red; position: fixed' } } }, /not allowed/);
refuse(authored, { partOverrides: { nope: { color: 'red' } } }, /data-part="nope"/);

// Custom CSS rows.
for (const [property, value, reason] of [
  ['transform', 'none', /animation-owned/], ['transition', 'all 1s', /animations/], ['animation-name', 'x', /animations/],
  ['filter', 'blur(2px) !important', /!important/], ['background', 'red', /dedicated/], ['-webkit-transform', '', /animation-owned/],
  ['fontSize', '2px', /kebab-case/], ['mask-image', 'url(https://x.test/a.png)', /url\(\)/], ['', 'red', /property name/],
] as const) assert.match(customCssRowError(property, value, []) ?? 'accepted', reason, property);
assert.match(customCssRowError('filter', 'none', ['filter'])!, /already has a row/);
assert.equal(customCssRowError('filter', 'blur(2px)', ['fill']), null);
assert.equal(customCssRowError('', '', []), null, 'an untouched row is not an error');
assert.deepEqual(parseCssLine('  Filter: blur(2px);'), { property: 'filter', value: 'blur(2px)' });
assert.deepEqual(parseCssLine('--Glow:'), { property: '--Glow', value: '' });
assert.equal(parseCssLine('filter'), null);

// Tracks: only changed keys are stored, and duration follows the ease kind.
const early = edit(authored, { trackOverrides: { 'title-in': { at: 100, duration: 400 } } });
assert.deepEqual(early.trackOverrides, { 'title-in': { at: 100 } });
assert.equal(edit(early, { trackOverrides: { 'title-in': { at: 0 } } }).trackOverrides, undefined);
const sprung = edit(edit(authored, { trackOverrides: { 'title-in': { duration: 500 } } }), {
  trackOverrides: { 'title-in': { ease: { spring: { stiffness: 200, damping: 30 } } } },
});
assert.deepEqual(sprung.trackOverrides, { 'title-in': { ease: { spring: { stiffness: 200, damping: 30 } } } });
const eased = edit(authored, { trackOverrides: { 'card-in': { ease: 'outQuad' } } });
assert.ok(eased.trackOverrides!['card-in'].duration! > 0, 'a named ease on an authored spring needs a duration');
assert.equal(edit(eased, { trackOverrides: { 'card-in': { ease: null } } }).trackOverrides, undefined);
const off = edit(authored, { trackOverrides: { 'title-out': { disabled: true } } });
assert.deepEqual(off.trackOverrides, { 'title-out': { disabled: true } });
assert.equal(edit(off, { trackOverrides: { 'title-out': { disabled: null } } }).trackOverrides, undefined);
refuse(authored, { trackOverrides: { 'title-in': { duration: 2500 } } }, /overlaps/);
refuse(authored, { trackOverrides: { 'title-in': { at: -1 } } }, /0 or more/);

// A problem that was already there does not block unrelated edits, but a new one is still refused.
const broken = { ...authored, partOverrides: { ghost: { color: 'red' } } };
assert.deepEqual(applyGraphicEdit(broken, { propOverrides: { headline: 'Bye' } }).next?.propOverrides, { headline: 'Bye' });
refuse(broken, { propOverrides: { size: 5 } }, /^must be at least 10$/);

// Counts and reset all.
const busy = edit(edit(styled, { propOverrides: { size: 50 } }), { trackOverrides: { 'title-in': { at: 50 } } });
assert.deepEqual(graphicEditCounts(busy), { content: 1, parts: 2, motion: 1 });
assert.deepEqual(graphicEditCounts(edit(busy, resetAllPatch(busy))), { content: 0, parts: 0, motion: 0 });
assert.deepEqual(resetAllPatch(authored), { propOverrides: {}, partOverrides: {}, trackOverrides: {} });

// Style values.
assert.equal(normalizeStyleValue('fontSize', ' 24 '), '24px');
assert.equal(normalizeStyleValue('padding', '8 12px;'), '8px 12px');
assert.equal(normalizeStyleValue('rotate', '-4.5'), '-4.5deg');
assert.equal(normalizeStyleValue('lineHeight', '1.2'), '1.2');
assert.equal(normalizeStyleValue('width', 'calc(100% - 4px)'), 'calc(100% - 4px)');
assert.equal(nudgeStyleValue('fontSize', '24px', 1, false), '25px');
assert.equal(nudgeStyleValue('fontSize', '24px', -1, true), '14px');
assert.equal(nudgeStyleValue('scale', '1', 1, false), '1.05');
assert.equal(nudgeStyleValue('padding', '8px 12px', 1, false), null);
assert.deepEqual(splitTranslate('calc(1px + 2px) 4px'), ['calc(1px + 2px)', '4px']);
assert.deepEqual(splitTranslate(undefined), ['', '']);
assert.equal(joinTranslate('12px', ''), '12px 0px');
assert.equal(joinTranslate('0px', '0'), null);
assert.equal(joinTranslate('10px', '0px'), '10px 0px');

// Source draft.
const draft = sourceDraftOf(authored.definition);
assert.ok(checkSourceDraft(authored.definition, draft).ok);
for (const [patch, path] of [
  [{ animations: '[' }, 'animations'], [{ html: '<script>x</script>' }, 'html'], [{ css: '@import "x";' }, 'css'],
] as const) {
  const result = checkSourceDraft(authored.definition, { ...draft, ...patch });
  assert.ok(!result.ok && result.issues.some((issue) => issue.path === path), path);
}

// Applying a source that drops the last override of each kind clears the maps in the stored clip too.
const bare = checkSourceDraft(authored.definition, {
  ...draft, html: '<div data-part="card"></div>', animations: JSON.stringify(authored.definition.animations.slice(2)),
});
assert.ok(bare.ok);
const doomed: GraphicInstance = {
  ...authored,
  propOverrides: { headline: 'Mine' },
  partOverrides: { title: { color: 'red' } },
  trackOverrides: { 'title-in': { at: 50 } },
};
const { headline: _headline, ...propSchema } = bare.value.propSchema;
const { headline: _default, ...props } = bare.value.props;
const { next, dropped } = reviseGraphicSource(doomed, { ...bare.value, propSchema, props });
assert.deepEqual(dropped.map(({ kind }) => kind), ['propOverrides', 'partOverrides', 'trackOverrides']);
assert.deepEqual(Object.keys(patchGraphicInstance(doomed, next)).sort(), ['definition', 'definitionRevision']);

console.log('graphic-inspector.verify: ok');
