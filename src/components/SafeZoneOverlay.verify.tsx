import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { checkLayoutPreflight } from '../editor/captionAnchor';
import type { ClipTransform, TimelineItem, TimelineState } from '../editor/types';
import { SafeZoneOverlay } from './SafeZoneOverlay';

const markup = renderToStaticMarkup(<SafeZoneOverlay />);
assert.match(markup, /aria-hidden="true"/);
assert.equal((markup.match(/border:0\.5px dashed/g) ?? []).length, 2);
assert.match(markup, /inset:5%/);
assert.match(markup, /inset:10%/);

assert.doesNotMatch(markup, /data-safe-zone-warnings/);

// Warnings collapse to a count pill; the sentences live in title/aria-label, never as text over the video.
const warnings = ['first', 'second', 'third', 'fourth'].map((message) => ({
  itemId: message, name: message, code: 'stage_overflow' as const, message,
}));
for (const preset of ['broadcast', 'tiktok'] as const) {
  const html = renderToStaticMarkup(<SafeZoneOverlay preset={preset} warnings={warnings} />);
  // Matching from the guides' closing tag proves the pill sits outside the aria-hidden wrapper.
  const pill = html.match(/<\/div><div role="img"[^>]*data-safe-zone-warnings="4"[^>]*>([^<]*)<\/div>$/);
  assert.ok(pill, `${preset}: pill is the last top-level node`);
  assert.equal(pill[1], '⚠ 4');
  assert.match(pill[0], /title="first\nsecond\nthird\nfourth"/);
  assert.match(pill[0], /aria-label="4 layout warnings: first second third fourth"/);
  assert.match(pill[0], /pointer-events:auto/);
  assert.doesNotMatch(pill[0], /max-width/);
}

// Stage-bounds preflight: footage may bleed past the frame, overlays may not.
const overflow = (kind: TimelineItem['kind'], transform: ClipTransform, extra: Partial<TimelineItem> = {}): number => {
  const item: TimelineItem = {
    id: 'clip', track: 'V1', startFrame: 0, durationInFrames: 30, name: 'clip', kind, transform, ...extra,
  };
  const state: TimelineState = {
    fps: 30, width: 1080, height: 1920, items: [item], selectedId: null,
    trackOrder: ['V1'], tracks: { V1: { kind: 'video' } },
  };
  return checkLayoutPreflight(state).warnings.filter((w) => w.code === 'stage_overflow').length;
};
const punchIn: ClipTransform = { x: -51.04, y: -32.91, scaleX: 2.083, scaleY: 2.083 };
for (const kind of ['video', 'image', 'gif', 'solid', 'sequence'] as const) {
  assert.equal(overflow(kind, punchIn), 0, `${kind}: zoomed footage is normal`);
  assert.equal(overflow(kind, { x: 99 }), 0, `${kind}: still partly visible`);
  assert.equal(overflow(kind, { x: 100 }), 1, `${kind}: fully off right`);
  assert.equal(overflow(kind, { y: -160, scale: 2 }), 1, `${kind}: fully off top`);
}
for (const kind of ['text', 'motion-graphic', 'svg'] as const) {
  assert.equal(overflow(kind, punchIn), 1, `${kind}: overlay overflow still warns`);
  assert.equal(overflow(kind, { x: 10, y: 10 }), 0, `${kind}: in-frame overlay`);
}
// Crop leaves only the left half, which x:-60 pushes off stage; a quarter turn makes the tall layer reach back in.
assert.equal(overflow('video', { x: -60, crop: { left: 0, top: 0, right: 0.5, bottom: 0 } }), 1);
assert.equal(overflow('video', { x: 110, rotation: 90 }), 0);
assert.equal(overflow('video', { x: 300, rotation: 90 }), 1);
assert.equal(overflow('video', { x: 120 }, { keyframes: { x: [{ frame: 0, value: 120 }, { frame: 15, value: 0 }] } }), 0);

console.log('SafeZoneOverlay.verify: editor-only safety guides passed');
