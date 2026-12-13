import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keyframeResetBatch } from '../../editor/keyframeReset';
import { clampScalar, scalarModifier, scrubScalar, snapScalar } from './scalarMath';
import { reconcileVst3Scan } from '../../audio/vst3';

assert.equal(scalarModifier({ shiftKey: false, metaKey: false }), 1);
assert.equal(scalarModifier({ shiftKey: true, metaKey: false }), 10);
assert.equal(scalarModifier({ shiftKey: false, metaKey: true }), 0.1);
assert.equal(scrubScalar(1, 2, 0.05, 0, 2, { shiftKey: false, metaKey: false }), 1.1);
assert.equal(scrubScalar(1, 2, 0.05, 0, 2, { shiftKey: true, metaKey: false }), 2);
assert.equal(scrubScalar(1, -100, 0.05, 0, 2, { shiftKey: false, metaKey: true }), 0.5);
assert.equal(clampScalar(9, 0, 2), 2);
assert.equal(snapScalar(1.373, 0, 2, 0.05), 1.35);

const row = keyframeResetBatch('clip-1', ['volume']);
assert.equal(row.label, 'Reset volume');
assert.deepEqual(row.actions, [
  { type: 'clearKeyframes', id: 'clip-1', prop: 'volume' },
  { type: 'setVolume', id: 'clip-1', volume: 1 },
]);

const group = keyframeResetBatch('clip-1', ['scale', 'x', 'y', 'rotation', 'opacity']);
assert.equal(group.label, 'Reset transform');
assert.deepEqual(group.actions.at(-1), {
  type: 'setTransform',
  id: 'clip-1',
  // Uniform scale reset also re-links scaleX/scaleY so non-uniform residue is cleared.
  patch: { scale: 1, scaleX: 1, scaleY: 1, x: 0, y: 0, rotation: 0, opacity: 1, crop: undefined },
});

const transformSource = readFileSync(new URL('./InspectorKeyframeControls.tsx', import.meta.url), 'utf8');
for (const edge of ['Left', 'Right', 'Top', 'Bottom']) {
  assert.match(transformSource, new RegExp(`label: "Crop ${edge}"`), `Transform group should have Crop ${edge}`);
}
assert.match(transformSource, /CROP_ROWS\.map/, '四边裁切应排在关键帧行之后');

const fxA = { id: 'vst-a', name: 'Comp', parameters: [{ key: 'p1', label: 'Gain', value: 0.5 }] };
const fxB = { id: 'vst-b', name: 'EQ', parameters: [{ key: 'p1', label: 'Freq', value: 0.2 }] };
// Preserves selected plugin and edited parameter values when plugin remains in scan results.
assert.deepEqual(
  reconcileVst3Scan({ effects: [fxA], selected: 'vst-a', values: { p1: 0.9 } }, [fxB, fxA], false),
  { effects: [fxB, fxA], selected: 'vst-a', values: { p1: 0.9 } },
);
// Preserves active plugin and values while applying even if late scan omits it,
// then drops the removed plugin once apply settles and re-reconciles against the latest scan.
const duringApply = reconcileVst3Scan({ effects: [fxA], selected: 'vst-a', values: { p1: 0.9 } }, [fxB], true);
assert.deepEqual(duringApply, { effects: [fxA, fxB], selected: 'vst-a', values: { p1: 0.9 } });
assert.deepEqual(
  reconcileVst3Scan(duringApply, [fxB], false),
  { effects: [fxB], selected: 'vst-b', values: {} },
);
assert.deepEqual(
  reconcileVst3Scan(duringApply, [], false),
  { effects: [], selected: '', values: {} },
);
// Selects first plugin and resets values when not applying and prior selection is gone.
assert.deepEqual(
  reconcileVst3Scan({ effects: [fxA], selected: 'vst-a', values: { p1: 0.9 } }, [fxB], false),
  { effects: [fxB], selected: 'vst-b', values: {} },
);

const vst3Source = readFileSync(new URL('./Vst3Control.tsx', import.meta.url), 'utf8');
assert.match(vst3Source, /\[scanning, setScanning\]/, 'Vst3Control should track scanning state independently');
assert.match(vst3Source, /\[applying, setApplying\]/, 'Vst3Control should track applying state independently');
assert.match(vst3Source, /pendingScanRef\.current\s*=\s*applyingRef\.current\s*\?\s*list\s*:\s*null/, 'Vst3Control should retain latest scan arriving during apply');
assert.match(vst3Source, /reconcileVst3Scan\(current,\s*pendingScan,\s*false\)/, 'Vst3Control should re-reconcile pending scan after apply settles');
assert.match(vst3Source, /clears voice isolation and audio normalization/, 'Vst3Control Apply note should disclose voice isolation and normalization clearing');
assert.match(vst3Source, /Removing the rendered effect also clears audio normalization/, 'Vst3Control Remove should disclose normalization clearing');

const mediaSource = readFileSync(new URL('./InspectorMediaControls.tsx', import.meta.url), 'utf8');
assert.match(mediaSource, /rendered VST3 effect/, 'IsolateVoiceControl should disclose VST3 clearing');
assert.match(mediaSource, /audio normalization/, 'IsolateVoiceControl should disclose normalization clearing');

console.log('inspector-controls.verify: ok');
