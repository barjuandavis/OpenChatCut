import assert from 'node:assert/strict';
import { reconcileGraphicRevision } from './overrides';
import type { GraphicInstance, GraphicSpec } from './types';

const definition: GraphicSpec = {
  version: 1,
  html: '<div data-part="card"><h1 data-part="title" data-bind="title"></h1><p data-part="sub"></p></div>',
  css: '',
  propSchema: { title: { type: 'text' }, size: { type: 'number' }, tone: { type: 'text' }, accent: { type: 'color' } },
  props: { title: 'Hello', size: 20, tone: 'red', accent: '#fff' },
  animations: [
    { id: 'title-in', target: 'title', at: 0, duration: 200, props: { y: [20, 0] } },
    { id: 'title-out', target: 'title', at: 800, duration: 200, props: { y: [0, 20] } },
    { id: 'sub-in', target: 'sub', at: 0, duration: 200, props: { opacity: [0, 1] } },
  ],
};
const instance: GraphicInstance = {
  definition,
  definitionRevision: 'r1',
  propOverrides: { title: 'Mine', size: 90, tone: 'blue', accent: '#0f0' },
  partOverrides: { title: { color: 'red', customCss: { 'mix-blend-mode': 'screen' } }, sub: { opacity: 0.5 } },
  trackOverrides: { 'title-in': { at: 50, duration: 400 }, 'sub-in': { disabled: true } },
};
const snapshot = structuredClone(instance);

// A compatible revision keeps every human edit.
const restyled: GraphicSpec = { ...definition, css: '.card { color: red }', props: { ...definition.props, title: 'New default' } };
const kept = reconcileGraphicRevision(instance, restyled, 'r2');
assert.deepEqual(kept, { instance: { ...instance, definition: restyled, definitionRevision: 'r2' }, diagnostics: [] });

// Incompatible edits are dropped one by one and reported with the human's value.
const { size: _size, ...propSchema } = definition.propSchema;
const { size: _defaultSize, ...props } = definition.props;
const revised: GraphicSpec = {
  ...definition,
  html: '<div data-part="card"><h1 data-part="title" data-bind="title"></h1></div>',
  propSchema: { ...propSchema, tone: { type: 'color' } },
  props,
  animations: [{ id: 'title-in', target: 'title', at: 0, ease: { spring: { stiffness: 300, damping: 30 } }, props: { y: [20, 0] } }],
};
const changed = reconcileGraphicRevision(instance, revised, 'r2');
assert.deepEqual(changed.instance.propOverrides, { title: 'Mine', accent: '#0f0' });
assert.deepEqual(changed.instance.partOverrides, { title: instance.partOverrides!.title });
assert.deepEqual(changed.instance.trackOverrides, { 'title-in': { at: 50 } }, 'keeps the fields that still apply');
assert.deepEqual(changed.diagnostics.map(({ kind, key, field, reason, value }) => ({ kind, key, field, reason, value })), [
  { kind: 'propOverrides', key: 'tone', field: undefined, reason: 'incompatible', value: 'blue' },
  { kind: 'propOverrides', key: 'size', field: undefined, reason: 'removed', value: 90 },
  { kind: 'partOverrides', key: 'sub', field: undefined, reason: 'removed', value: { opacity: 0.5 } },
  { kind: 'trackOverrides', key: 'title-in', field: 'duration', reason: 'incompatible', value: 400 },
  { kind: 'trackOverrides', key: 'sub-in', field: undefined, reason: 'removed', value: { disabled: true } },
]);
assert.ok(changed.diagnostics.every((diagnostic) => diagnostic.message));

// A patch that is valid alone but collides with the agent's new timing is reported too.
const earlierExit: GraphicSpec = {
  ...definition,
  animations: definition.animations.map((track) => (track.id === 'title-out' ? { ...track, at: 300 } : track)),
};
const collided = reconcileGraphicRevision(instance, earlierExit, 'r2');
assert.deepEqual(collided.instance.trackOverrides, { 'sub-in': { disabled: true } });
assert.deepEqual(collided.diagnostics.map(({ key, reason }) => [key, reason]), [['title-in', 'incompatible']]);

// Narrowed limits drop the value; dropping the last override removes the empty map.
const narrowed = reconcileGraphicRevision(
  { definition, propOverrides: { size: 90 } },
  { ...definition, propSchema: { ...definition.propSchema, size: { type: 'number', max: 50 } } },
  'r2',
);
assert.equal('propOverrides' in narrowed.instance, false);
assert.equal(narrowed.diagnostics[0].reason, 'incompatible');

assert.throws(() => reconcileGraphicRevision(instance, { ...definition, html: '' }, 'r2'), /Invalid graphic definition/);
assert.deepEqual(instance, snapshot, 'the input is never mutated');

console.log('graphic-host overrides checks passed');
