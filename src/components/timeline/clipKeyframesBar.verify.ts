// Keyframe diamonds on timeline clips. Run: npx tsx src/components/timeline/clipKeyframesBar.verify.ts
import assert from 'node:assert/strict';
import type { GraphicSpec } from '../../graphic-host/types';
import { reduce, type Action } from '../../editor/reduce';
import type { TimelineItem, TimelineState } from '../../editor/types';
import {
  collectClipKeyframeMarkers, layoutClipKeyframeMarkers, retimeClipKeyframesActions,
  type ClipKeyframeMarker,
} from './clipKeyframeMarkers';

const FPS = 30;
const clip = (patch: Partial<TimelineItem>): TimelineItem => ({
  id: 'clip', track: 'V1', startFrame: 100, durationInFrames: 90, name: 'Clip', kind: 'video', ...patch,
});
const titles = (item: TimelineItem) => collectClipKeyframeMarkers(item, FPS).map(({ kind, title }) => `${kind} ${title}`);

assert.deepEqual(titles(clip({})), [], 'a clip without keyframes has no markers');

// Properties keyed at the same frame share one marker.
const animated = clip({
  keyframes: {
    x: [{ frame: 15, value: 120, easing: 'easeOut' }, { frame: 60, value: 0 }],
    scale: [{ frame: 0, value: 1 }, { frame: 15, value: 1.4 }],
    cropTop: [{ frame: 60, value: 0.123456 }],
    volume: [{ frame: 30, value: 0.5 }],
  },
});
assert.deepEqual(titles(animated), [
  'keyframe 0.00s · scale: 1',
  'keyframe 0.50s · x: 120, scale: 1.4',
  'keyframe 1.00s · volume: 0.5',
  'keyframe 2.00s · x: 0, cropTop: 0.12',
]);

// Zoom curves are their own kind: dragging the clip keyframe at the same frame must not claim them.
const reframe = (frame: number) => ({ frame, focalPointX: 0.5, focalPointY: 0.5, magnification: 2 });
const zoomed = clip({
  keyframes: { x: [{ frame: 15, value: 1 }] },
  zoom: {
    reframeCurve: {
      version: 1, timebase: 'effect-frame', coordinateSpace: 'composition-normalized', keyframes: [reframe(15), reframe(45)],
    },
  },
});
assert.deepEqual(titles(zoomed), ['zoom 0.50s · Zoom/Reframe', 'keyframe 0.50s · x: 1', 'zoom 1.50s · Zoom/Reframe']);

// Out-of-range frames are dropped, both boundaries are kept.
assert.deepEqual(
  collectClipKeyframeMarkers(clip({
    keyframes: { opacity: [-1, 0, 90, 91, NaN].map((frame) => ({ frame, value: 1 })) },
  }), FPS).map(({ frame }) => frame),
  [0, 90],
);

// Declarative graphics: start/end beats of the tracks as they play after human overrides.
const definition: GraphicSpec = {
  version: 1, html: '', css: '', propSchema: {}, props: {},
  animations: [
    { id: 'title-in', label: 'Title in', target: 'title', at: 0, duration: 500, props: { y: [20, 0] } },
    { id: 'sub-in', target: 'sub', at: 500, duration: 500, props: { opacity: [0, 1] } },
    { id: 'title-out', target: 'title', at: 2500, duration: 1000, props: { opacity: [1, 0] } },
  ],
};
const graphic = clip({ kind: 'motion-graphic', graphic: { definition } });
assert.deepEqual(titles(graphic), [
  'graphic 0.00s · Title in (title) start',
  'graphic 0.50s · Title in (title) end, sub start',
  'graphic 1.00s · sub end',
  'graphic 2.50s · title start', // its end, at 3.5s, is past the clip
]);
assert.deepEqual(titles({
  ...graphic,
  graphic: { definition, trackOverrides: { 'title-in': { at: 1000, duration: 200 }, 'sub-in': { disabled: true } } },
}), [
  'graphic 1.00s · Title in (title) start',
  'graphic 1.20s · Title in (title) end',
  'graphic 2.50s · title start',
]);
const spring = collectClipKeyframeMarkers({
  ...graphic,
  graphic: { definition, trackOverrides: { 'title-in': { ease: { spring: { stiffness: 170, damping: 26 } } } } },
}, FPS);
assert.ok(spring.every(({ frame }) => Number.isInteger(frame)), 'a spring supplies its own duration');
assert.ok(spring.some(({ labels }) => labels.includes('Title in (title) end')));
// The right half of a split plays the same design from its in-point.
assert.deepEqual(titles({ ...graphic, durationInFrames: 60, srcInFrame: 30, designDurationInFrames: 90 }), [
  'graphic 0.00s · sub end',
  'graphic 1.50s · title start',
]);

// Layout: diamonds stay clear of the 8px trim handles, keep their order and never pile up.
const at = (...frames: number[]): ClipKeyframeMarker[] => frames.map((frame) => ({ kind: 'keyframe', frame, labels: [], title: '' }));
const xs = (markers: ClipKeyframeMarker[], px: number, width: number) => (
  layoutClipKeyframeMarkers(markers, px, width).placed.map(({ x }) => x)
);
assert.deepEqual(xs(at(0, 50, 100), 2, 200), [13, 100, 187]);
assert.deepEqual(xs(at(0, 5, 95, 100), 2, 200), [13, 18, 182, 187], 'neighbours under a handle are spread');
assert.deepEqual(xs(at(50, 51, 60), 1, 200), [50, 60], 'markers too close to tell apart collapse');
assert.equal(layoutClipKeyframeMarkers(at(0), 1, 24).roomy, false);
assert.deepEqual(xs(at(0), 1, 6), [], 'a sliver of a clip shows none');

// Retiming moves every property at the frame, keeps easing, and replaces what was at the target.
const run = (item: TimelineItem, from: number, to: number) => {
  const state: TimelineState = { fps: FPS, width: 1920, height: 1080, items: [item], selectedId: null };
  return (retimeClipKeyframesActions(item, from, to) as Action[]).reduce(reduce, state).items[0].keyframes;
};
assert.deepEqual(run(animated, 15, 60), {
  x: [{ frame: 60, value: 120, easing: 'easeOut' }],
  scale: [{ frame: 0, value: 1 }, { frame: 60, value: 1.4 }],
  cropTop: animated.keyframes!.cropTop,
  volume: animated.keyframes!.volume,
});
assert.deepEqual(retimeClipKeyframesActions(animated, 15, 15), []);
assert.deepEqual(run(animated, 30, 500)?.volume, [{ frame: 89, value: 0.5 }], 'a drag past the end keeps its value');
assert.deepEqual(run(animated, 30, -500)?.volume, [{ frame: 0, value: 0.5 }]);
const unsupported = clip({ kind: 'audio', keyframes: { x: [{ frame: 5, value: 1 }], volume: [{ frame: 5, value: 1 }] } });
assert.deepEqual(run(unsupported, 5, 9), { x: [{ frame: 5, value: 1 }], volume: [{ frame: 9, value: 1 }] });

// Saved projects can hold malformed curves: the usable entries still show and move, the rest is skipped.
const malformed = clip({
  keyframes: {
    x: [
      { frame: 10, value: null }, { frame: 10, value: NaN }, { frame: NaN, value: 1 }, { frame: '10', value: 1 },
      { frame: 10 }, null, { frame: 10, value: 7 },
    ],
    y: [{ frame: 10, value: null }],
    scale: { frame: 10, value: 1 },
    rotation: 'broken',
    opacity: null,
  } as unknown as TimelineItem['keyframes'],
});
assert.deepEqual(titles(malformed), ['keyframe 0.33s · x: 7']);
assert.deepEqual(retimeClipKeyframesActions(malformed, 10, 20), [
  { type: 'removeKeyframe', id: 'clip', prop: 'x', frame: 10 },
  { type: 'setKeyframe', id: 'clip', prop: 'x', frame: 20, value: 7, easing: undefined },
]);
assert.deepEqual(retimeClipKeyframesActions(malformed, NaN, 20), []);

console.log('clipKeyframesBar.verify: markers, layout and retiming passed');
