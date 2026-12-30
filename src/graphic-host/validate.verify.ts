import assert from 'node:assert/strict';
import type { GraphicInstance, GraphicSpec } from './types';
import { MAX_SPLIT_UNITS, MAX_TRACKS, validateGraphicInstance, validateGraphicSpec } from './validate';

const base = {
  version: 1,
  html: '<div data-part="card"><h1 data-part="title" data-bind="title">x</h1><p data-part="rich">a <strong>b</strong></p>'
    + '<svg><g data-part="group" transform="rotate(3)"></g><path data-part="line" d="M0 0"/><text data-part="label">a<tspan data-part="run">b</tspan></text></svg></div>',
  css: '.card { color: var(--accent) }',
  propSchema: {
    title: { type: 'text' },
    accent: { type: 'color', cssVar: '--accent' },
    size: { type: 'number', unit: 'px', min: 10, max: 100 },
    align: { type: 'select', options: ['left', { label: 'Right', value: 'right' }] },
  },
  props: { title: 'Hello', accent: '#f00', size: 20, align: 'right' },
  animations: [
    { id: 'title-in', target: 'title', split: 'char', stagger: 20, at: 0, duration: 400, ease: 'outBack', props: { y: [40, 0], opacity: [0, 1] } },
    { id: 'title-out', target: 'title', split: 'char', at: 600, duration: 200, props: { opacity: [1, 0] } },
    { id: 'card-in', target: 'card', at: 0, ease: { spring: { stiffness: 200, damping: 14, mass: 0.5 } }, props: { scale: [0.8, 1] } },
  ],
} satisfies Record<string, unknown>;

const codesFor = (patch: Record<string, unknown>): string[] => {
  const result = validateGraphicSpec({ ...base, ...patch });
  return result.ok ? [] : result.issues.map((issue) => issue.code);
};
const track = (patch: Record<string, unknown>) => ({ id: 't', target: 'card', at: 0, duration: 100, props: { x: [0, 1] }, ...patch });
const tracks = (...animations: Record<string, unknown>[]): string[] => codesFor({ animations: animations.map(track) });

const valid = validateGraphicSpec(base);
assert.ok(valid.ok, JSON.stringify(valid));
assert.match(valid.value.html, /<path data-part="line" d="M0 0"><\/path>/, 'returns the sanitized copy');
const spec: GraphicSpec = valid.value;

// Structure: malformed input is reported, never thrown.
for (const input of [null, 1, [], {}, { ...base, animations: [null, 3] }, { ...base, propSchema: { a: null } }, { ...base, html: 4 }]) {
  assert.equal(validateGraphicSpec(input).ok, false);
}
assert.deepEqual(codesFor({ version: 2 }), ['invalid-version']);
assert.deepEqual(codesFor({ script: 'x' }), ['unknown-key']);
assert.deepEqual(codesFor({ html: `${base.html}<script>x</script>` }), ['html-element']);
assert.deepEqual(codesFor({ html: `${base.html}<p data-part="card"></p>` }), ['duplicate-part']);
assert.deepEqual(codesFor({ css: '@import "x";' }), ['css-rule']);

// Tracks
assert.deepEqual(tracks({}, { target: 'line' }), ['duplicate-track']);
assert.deepEqual(tracks({ target: '.card' }), ['missing-target']);
assert.deepEqual(tracks({ target: 'rich', split: 'word' }), ['split-markup']);
assert.deepEqual(tracks({ target: 'group' }), ['transform-conflict']);
for (const split of ['char', 'word']) assert.deepEqual(tracks({ target: 'run', split }), ['split-svg']);
assert.deepEqual(tracks({ target: 'label' }), [], 'SVG text still animates as a whole');
const svgSplit = validateGraphicSpec({ ...base, animations: [track({ target: 'run', split: 'char' })] });
assert.match(svgSplit.ok ? '' : svgSplit.issues[0].message, /<tspan>/);
assert.deepEqual(tracks({ delay: 3 }), ['unknown-key']);
assert.deepEqual(tracks({ props: { left: [0, 1] } }), ['unknown-key']);
assert.deepEqual(tracks({ props: {} }), ['empty-track']);
for (const at of [-1, NaN, Infinity, '0', undefined]) assert.deepEqual(tracks({ at }), ['invalid-time'], String(at));
for (const duration of [0, -1, NaN, undefined]) assert.deepEqual(tracks({ duration }), ['invalid-time'], String(duration));
assert.deepEqual(tracks({ stagger: -1 }), ['invalid-time']);
for (const x of [[0], [], 5, [0, NaN], [0, Infinity], ['0', '1']]) assert.deepEqual(tracks({ props: { x } }), ['invalid-keyframes']);
for (const ease of ['easeOut', 'constructor', 'out(3)', 4]) assert.deepEqual(tracks({ ease }), ['invalid-ease'], String(ease));
const springTrack = (spring: unknown, extra = {}) => tracks({ duration: undefined, ease: { spring }, ...extra });
assert.deepEqual(springTrack({ stiffness: 100, damping: 10 }), []);
assert.deepEqual(springTrack({ stiffness: 100, damping: 10 }, { duration: 200 }), ['spring-duration']);
for (const spring of [
  { stiffness: 0, damping: 10 }, { stiffness: 100, damping: -1 }, { stiffness: 100 }, { stiffness: 100, damping: 10, mass: 0 },
  { stiffness: 100, damping: 10, velocity: NaN }, { stiffness: 9000, damping: 10, mass: 0.1 }, { stiffness: 100, damping: 0.0001 },
]) assert.deepEqual(springTrack(spring), ['invalid-spring'], JSON.stringify(spring));

// Conflicts between tracks
assert.deepEqual(tracks({}, { id: 'u', at: 99 }), ['track-overlap']);
assert.deepEqual(tracks({}, { id: 'u', at: 100 }), [], 'touching tracks do not overlap');
assert.deepEqual(tracks({ props: { x: [0, 1, 2, 3] }, duration: 100 }, { id: 'u', at: 100 }), []);
assert.deepEqual(tracks({}, { id: 'u', at: 50, props: { y: [0, 1] } }), [], 'different properties may overlap');
assert.deepEqual(tracks({ duration: undefined, ease: { spring: { stiffness: 100, damping: 10 } } }, { id: 'u', at: 500 }), ['track-overlap']);
// "Hello" has five units, so the last one starts at 4 * 50 ms and ends at 300 ms.
const staggered = (at: number) => tracks({ target: 'title', split: 'char', stagger: 50 }, { id: 'u', target: 'title', split: 'char', at });
assert.deepEqual(staggered(299), ['track-overlap']);
assert.deepEqual(staggered(300), []);
assert.deepEqual(tracks({ props: { scale: [0, 1] } }, { id: 'u', at: 500, props: { scaleX: [0, 1] } }), ['scale-conflict']);
assert.deepEqual(tracks({ target: 'title' }, { id: 'u', target: 'title', split: 'char', at: 200 }), ['mixed-split']);

// Limits
const many = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `t${index}`, at: index * 100 }));
assert.deepEqual(tracks(...many(MAX_TRACKS)), []);
assert.deepEqual(tracks(...many(MAX_TRACKS + 1)), ['too-many-tracks']);
const longTitle = 'x'.repeat(MAX_SPLIT_UNITS + 1);
assert.ok(codesFor({ props: { ...base.props, title: longTitle } }).includes('too-many-units'));

// Props
const prop = (def: unknown, value: unknown) => codesFor({ propSchema: { ...base.propSchema, p: def }, props: { ...base.props, p: value } });
assert.deepEqual(prop({ type: 'boolean' }, true), []);
assert.deepEqual(prop({ type: 'font', cssVar: '--font' }, '"Inter", sans-serif'), []);
assert.deepEqual(prop({ type: 'boolean' }, 'true'), ['invalid-prop']);
assert.deepEqual(prop({ type: 'color' }, 'url(https://evil.test)'), ['invalid-prop']);
assert.deepEqual(prop({ type: 'number', max: 3 }, 4), ['invalid-prop']);
assert.deepEqual(prop({ type: 'number', min: 3, max: 1 }, NaN), ['invalid-range', 'invalid-prop']);
assert.deepEqual(prop({ type: 'select', options: ['a'] }, 'b'), ['invalid-prop']);
assert.deepEqual(prop({ type: 'select', options: [] }, 'b'), ['invalid-options']);
assert.deepEqual(prop({ type: 'color', cssVar: 'accent' }, 'red'), ['invalid-css-var']);
assert.deepEqual(prop({ type: 'constructor' }, 'red'), ['invalid-prop-type']);
assert.deepEqual(prop({ type: 'image' }, 'asset-1'), ['invalid-prop'], 'media props stay gated in v1');
assert.deepEqual(codesFor({ props: { ...base.props, extra: 1 } }), ['unknown-prop']);
assert.deepEqual(codesFor({ html: `${base.html}<p data-bind="nope"></p>` }), ['unknown-prop']);
assert.ok(codesFor({ props: {} }).includes('invalid-prop'));

// Fonts
assert.deepEqual(codesFor({ fonts: [{ family: 'Noto Sans', src: '/fonts/a.woff2', weight: '100 900', style: 'italic' }] }), []);
for (const src of ['javascript:x', 'data:text/html,x', 'http://a.test/x', '//a.test/x', '/a) url(x']) {
  assert.deepEqual(codesFor({ fonts: [{ family: 'X', src }] }), ['invalid-font'], src);
}

// Instances
const pathsFor = (overrides: Record<string, unknown>): string[] => {
  const result = validateGraphicInstance({ definition: spec, ...overrides });
  return result.ok ? [] : result.issues.map((issue) => `${issue.code} ${issue.path}`);
};
const instance: GraphicInstance = {
  definition: spec,
  definitionRevision: 'r1',
  propOverrides: { title: 'A longer title', size: 30 },
  partOverrides: { title: { opacity: 0.5, translate: '4px 0', customCss: { 'mix-blend-mode': 'screen' } } },
  trackOverrides: { 'title-in': { duration: 300, stagger: 10 }, 'title-out': { disabled: true }, 'card-in': { ease: 'outQuad', duration: 90 } },
};
assert.deepEqual(validateGraphicInstance(instance), { ok: true, value: instance });
assert.deepEqual(pathsFor({ propOverrides: { nope: 1, size: 5 } }), ['unknown-prop propOverrides.nope', 'invalid-prop propOverrides.size']);
assert.deepEqual(pathsFor({ partOverrides: { nope: {} } }), ['missing-target partOverrides.nope']);
assert.deepEqual(pathsFor({ partOverrides: { title: { opacity: 1.1 } } }), ['invalid-style partOverrides.title.opacity']);
assert.deepEqual(pathsFor({ partOverrides: { title: { transform: 'none' } } }), ['unknown-key partOverrides.title.transform']);
assert.deepEqual(pathsFor({ partOverrides: { title: { background: 'url(https://evil.test)' } } }), ['invalid-style partOverrides.title.background']);
assert.deepEqual(pathsFor({ partOverrides: { title: { customCss: { transform: 'none' } } } }), ['custom-css partOverrides.title.customCss.transform']);
assert.deepEqual(pathsFor({ trackOverrides: { nope: {} } }), ['missing-track trackOverrides.nope']);
assert.deepEqual(pathsFor({ trackOverrides: { 'title-out': { at: -1 } } }), ['invalid-time trackOverrides.title-out.at']);
assert.deepEqual(pathsFor({ trackOverrides: { 'card-in': { duration: 90 } } }), ['spring-duration trackOverrides.card-in.duration']);
assert.deepEqual(pathsFor({ trackOverrides: { 'title-in': { duration: 900 } } }), ['track-overlap trackOverrides.title-in'], 'blames the patched track');
assert.deepEqual(pathsFor({ trackOverrides: { 'title-in': { duration: 900 }, 'title-out': { disabled: true } } }), []);
assert.deepEqual(pathsFor({ trackOverrides: { 'title-in': { ease: { spring: { stiffness: 2000, damping: 80 } } } } }), [], 'a spring patch replaces the duration');
assert.deepEqual(pathsFor({ propOverrides: { title: 'x'.repeat(200) } }), [], 'a longer title must not invalidate the timing');
assert.deepEqual(pathsFor({ propOverrides: { title: longTitle } }), ['too-many-units propOverrides.title']);

console.log('graphic-host validate checks passed');
