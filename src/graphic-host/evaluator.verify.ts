import assert from 'node:assert/strict';
import { eases, spring } from 'animejs/easings';
import { compileGraphicTimeline, composeTransformCss, evaluateGraphicAtTime, splitGraphicText } from './evaluator';
import type { GraphicAnimationTrack, NamedEase } from './types';

const timeline = (...animations: GraphicAnimationTrack[]) => compileGraphicTimeline({ animations });
const near = (actual: number | undefined, expected: number, message?: string): void => {
  assert.ok(Math.abs(actual! - expected) < 1e-9, `${message ?? 'value'}: ${actual} != ${expected}`);
};
const at = (track: GraphicAnimationTrack, timeMs: number) => evaluateGraphicAtTime(timeline(track), timeMs).a[0];

// Linear: holds `from` before the start and the endpoint afterwards.
const linear: GraphicAnimationTrack = { id: 'l', target: 'a', at: 100, duration: 200, props: { x: [10, 30] } };
for (const [time, x] of [[-50, 10], [0, 10], [100, 10], [200, 20], [300, 30], [9999, 30]]) near(at(linear, time).x, x, `x at ${time}`);

// Multiple keyframes split the duration evenly and ease within each pair.
const keyed: GraphicAnimationTrack = { id: 'k', target: 'a', at: 0, duration: 300, ease: 'inQuad', props: { y: [0, 30, -10, 5] } };
for (const [time, y] of [[0, 0], [50, 7.5], [100, 30], [150, 20], [200, -10], [300, 5]]) near(at(keyed, time).y, y, `y at ${time}`);

// Every named ease resolves, including anime.js's parameterized factories.
for (const ease of Object.keys(eases) as NamedEase[]) {
  const track: GraphicAnimationTrack = { id: 'e', target: 'a', at: 0, duration: 100, ease, props: { x: [0, 1] } };
  near(at(track, 0).x, 0, ease);
  assert.ok(Number.isFinite(at(track, 37).x), ease);
  near(at(track, 100).x, 1, ease);
}
assert.ok(at({ ...linear, ease: 'outBack' } as GraphicAnimationTrack, 220).x > 30, 'Back overshoots');
assert.throws(() => timeline({ ...linear, ease: 'nope' } as unknown as GraphicAnimationTrack), /Unknown ease/);

// Springs match anime.js, overshoot position but not opacity, and settle on the endpoint.
const params = { stiffness: 200, damping: 8 };
const reference = spring(params);
const sprung: GraphicAnimationTrack = { id: 's', target: 'a', at: 0, ease: { spring: params }, props: { x: [0, 100], opacity: [0, 1] } };
near(at(sprung, 150).x, reference.ease(150 / reference.settlingDuration) * 100);
const samples = Array.from({ length: 60 }, (_, index) => at(sprung, index * 10));
assert.ok(Math.max(...samples.map((state) => state.x)) > 110, 'position overshoot is preserved');
assert.ok(samples.every((state) => state.opacity! >= 0 && state.opacity! <= 1), 'opacity is clamped');
assert.equal(at(sprung, reference.settlingDuration).x, 100);
const twoSprings: GraphicAnimationTrack = { ...sprung, props: { x: [0, 100, 50] } };
near(at(twoSprings, reference.settlingDuration).x, 100, 'a spring settles at each keyframe');
assert.equal(at(twoSprings, reference.settlingDuration * 2).x, 50);
// anime.js clamps mass below 1; the evaluator must not.
const light = (mass: number, scale: number) => at({
  ...sprung, ease: { spring: { stiffness: 200 * scale, damping: 8 * scale, mass } },
}, 100).x;
near(light(0.5, 0.5), light(1, 1), 'mass scales out');
assert.notEqual(light(0.5, 1), light(1, 1));

// Sequential tracks hold the previous endpoint; authoring order does not matter.
const enter: GraphicAnimationTrack = { id: 'in', target: 'a', at: 100, duration: 100, props: { x: [-50, 0] } };
const exit: GraphicAnimationTrack = { id: 'out', target: 'a', at: 500, duration: 100, props: { x: [5, 80] } };
for (const compiled of [timeline(enter, exit), timeline(exit, enter)]) {
  for (const [time, x] of [[0, -50], [150, -25], [200, 0], [499, 0], [500, 5], [600, 80]]) {
    near(evaluateGraphicAtTime(compiled, time).a[0].x, x, `sequence at ${time}`);
  }
}

// Stagger shifts each unit; unit counts apply only to split targets.
const split: GraphicAnimationTrack = { id: 'c', target: 'a', split: 'char', stagger: 50, at: 0, duration: 100, props: { opacity: [0, 1] } };
const units = evaluateGraphicAtTime(timeline(split), 100, { a: 3 }).a;
assert.deepEqual(units.map((unit) => unit.opacity), [1, 0.5, 0]);
assert.deepEqual(evaluateGraphicAtTime(timeline(split), 100, { a: 0 }).a, []);
assert.equal(evaluateGraphicAtTime(timeline(linear), 0, { a: 3 }).a.length, 1);

// Static opacity: once on the target, never again on split children.
const fade: GraphicAnimationTrack = { id: 'f', target: 'a', at: 0, duration: 100, props: { opacity: [0, 1] } };
near(evaluateGraphicAtTime(timeline(fade), 50, {}, { a: 0.5 }).a[0].opacity, 0.25);
near(evaluateGraphicAtTime(timeline(fade), 100, {}, { a: 7 }).a[0].opacity, 1);
near(evaluateGraphicAtTime(timeline(linear), 0, {}, { a: 0.5 }).a[0].opacity, 0.5);
assert.equal(at(linear, 0).opacity, undefined);
assert.deepEqual(evaluateGraphicAtTime(timeline(split), 100, { a: 3 }, { a: 0.5 }).a.map((unit) => unit.opacity), [1, 0.5, 0]);

// Track overrides
const patched = compileGraphicTimeline({ animations: [enter, exit] }, { in: { at: 0, duration: 200 }, out: { disabled: true } });
near(evaluateGraphicAtTime(patched, 100).a[0].x, -25);
near(evaluateGraphicAtTime(patched, 9999).a[0].x, 0);
assert.deepEqual(evaluateGraphicAtTime(compileGraphicTimeline({ animations: [enter] }, { in: { disabled: true } }), 0), {});

// Transform text
const identity = { x: 0, y: 0, rotate: 0, scale: 1, scaleX: 1, scaleY: 1 };
assert.equal(composeTransformCss(identity), 'translate3d(0px, 0px, 0px) rotate(0deg) scale(1)');
assert.equal(composeTransformCss({ ...identity, x: 1.23456, y: -1e-9, rotate: 5, scale: 2 }), 'translate3d(1.2346px, 0px, 0px) rotate(5deg) scale(2)');
assert.equal(composeTransformCss({ ...identity, scaleX: 0.5 }), 'translate3d(0px, 0px, 0px) rotate(0deg) scaleX(0.5) scaleY(1)');

// Determinism: visiting order, cold compiles and object IDs such as "constructor" change nothing.
const scene: GraphicAnimationTrack[] = [
  linear, { ...split, target: 'c' }, { ...sprung, target: 'constructor' }, { ...keyed, target: 'd' },
  { ...enter, target: 'b', ease: 'outElastic', duration: 100 }, { ...exit, target: 'b', ease: 'inOutBounce', duration: 100 },
];
const warm = timeline(...scene);
const frame = (compiled: typeof warm, time: number): string => JSON.stringify(evaluateGraphicAtTime(compiled, time, { c: 4 }, { a: 0.7 }));
const times = Array.from({ length: 120 }, (_, index) => index * (1000 / 60));
const forward = times.map((time) => frame(warm, time));
assert.deepEqual(times.toReversed().map((time) => frame(warm, time)).toReversed(), forward, 'reverse');
times.map((_, index) => (index * 53) % times.length).forEach((index) => assert.equal(frame(warm, times[index]), forward[index], 'random access'));
times.forEach((time, index) => assert.equal(frame(timeline(...scene), time), forward[index], 'cold jump'));

assert.deepEqual(splitGraphicText('Hé 👩‍👩‍👧 x', 'char'), ['H', 'é', '👩‍👩‍👧', 'x']);
assert.deepEqual(splitGraphicText('  two  words ', 'word'), ['two', 'words']);

console.log('graphic-host evaluator checks passed');
