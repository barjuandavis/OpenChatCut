import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SolidLayer, TextLayer } from './TimelineGraphicLayers';
import { appearanceAt } from './clipFade';
import { validateGenericUpdate, validateAuthoredAdd } from '../agent/tools/edit-item-generic';
import { projectTimelineItem } from '../agent/tools/timeline-item-projection';
import { TextEditorialControls } from '../components/inspector/TextEditorialControls';
import { SolidLayerControl } from '../components/inspector/SolidLayerControl';
import { FocusWindowsControl } from '../components/inspector/FocusWindowsControl';
import type { TimelineItem, TimelineState } from './types';

// 1. Dynamic TextLayer reveals (words, lines, typewriter), highlights, and outlined display type
const wordItem: TimelineItem = {
  id: 'txt_words',
  kind: 'text',
  name: 'Words',
  track: 'V2',
  startFrame: 0,
  durationInFrames: 90,
  props: {
    text: 'Ship clean motion',
    reveal: 'words',
    revealStaggerMs: 55,
    revealDurationFrames: 24,
    highlights: [{ phrase: 'clean', startFrame: 10, durationFrames: 15, color: '#C3D2FF' }],
    strokeWidth: 4,
    strokeColor: '#2F5BEA',
    fillTransparent: true,
    maxWidth: 960,
  },
};
const wordHtml = renderToStaticMarkup(createElement(TextLayer, {
  item: wordItem, canvasW: 1920, canvasH: 1080, fit: 'contain', frame: 20, fps: 30,
}));
assert.match(wordHtml, /overflow:hidden/, 'words reveal clips each word');
assert.match(wordHtml, /skewX\(-1\.4deg\)/, 'inline highlight sweep renders tilted bar');
assert.match(wordHtml, /-webkit-text-stroke:4px #2F5BEA/i, 'outlined display stroke renders');
assert.match(wordHtml, /color:transparent/, 'fillTransparent renders transparent fill');
assert.match(wordHtml, /max-width:960px/, 'maxWidth applied');

const typeItem: TimelineItem = {
  ...wordItem,
  id: 'txt_type',
  props: { text: 'Hello world', reveal: 'typewriter', revealCaret: true, revealStaggerMs: 16 },
};
const typeHtml = renderToStaticMarkup(createElement(TextLayer, {
  item: typeItem, canvasW: 1920, canvasH: 1080, fit: 'contain', frame: 1, fps: 30,
}));
assert.match(typeHtml, /Hello /, 'typewriter reveals partial characters');
assert.match(typeHtml, /background:#2F5BEA/, 'typewriter renders live caret');

// 2. Rich SolidLayer gradients & patterns
const solidItem: TimelineItem = {
  id: 'solid_grid',
  kind: 'solid',
  name: 'Grid BG',
  track: 'V1',
  startFrame: 0,
  durationInFrames: 120,
  props: {
    color: '#F5F7FB',
    gradient: 'linear-gradient(180deg, #D6E0FF, #E6ECFF)',
    pattern: 'grid',
    patternColor: 'rgba(47,91,234,0.15)',
    patternSize: 96,
    patternOpacity: 0.8,
  },
};
const solidHtml = renderToStaticMarkup(createElement(SolidLayer, {
  item: solidItem, canvasW: 1920, canvasH: 1080, borderRadius: 0,
}));
assert.match(solidHtml, /linear-gradient\(180deg, #D6E0FF, #E6ECFF\)/, 'gradient applied');
assert.match(solidHtml, /background-size:96px 96px/, 'grid pattern applied');

// 3. Intra-clip focusWindows in appearanceAt
const focusItem: TimelineItem = {
  ...solidItem,
  focusWindows: [{ startFrame: 20, endFrame: 60, liftPx: 10, outlineColor: '#2F5BEA', elevation: 'lift' }],
};
const beforeFocus = appearanceAt(focusItem, 10, false, { width: 1920, height: 1080 }, 'contain', 30);
assert.equal(beforeFocus.foregroundStyle.outline, undefined);
const inFocus = appearanceAt(focusItem, 35, false, { width: 1920, height: 1080 }, 'contain', 30);
assert.match(String(inFocus.foregroundStyle.outline), /#2F5BEA/);
assert.match(String(inFocus.foregroundStyle.transform), /translate\(0\.00px, -10\.00px\)/);

// 4. MCP parity for authored text/solid + focusWindows
const state: TimelineState = {
  fps: 30,
  width: 1920,
  height: 1080,
  items: [focusItem],
  selectedId: focusItem.id,
  trackOrder: ['V1'],
  tracks: { V1: { kind: 'video' } },
};
const addTextPlan = validateAuthoredAdd(state, {
  type: 'text', text: 'Headline', reveal: 'words', strokeWidth: 3, fillTransparent: true,
});
assert.equal(addTextPlan.error, undefined, 'authored text with P1 props validates');
const addSolidPlan = validateAuthoredAdd(state, {
  type: 'solid', gradient: 'linear-gradient(90deg, #111111, #333333)', pattern: 'dots', patternSize: 24,
});
assert.equal(addSolidPlan.error, undefined, 'authored solid with P1 props validates');
const fwPlan = validateGenericUpdate(state, {
  type: 'solid', itemId: focusItem.id, focusWindows: [{ startFrame: 10, endFrame: 40, liftPx: 8 }],
});
assert.equal(fwPlan.error, undefined, 'focusWindows update validates');
assert.deepEqual(projectTimelineItem(focusItem, state, []).focusWindows, focusItem.focusWindows);

// 5. UI Inspector controls render cleanly
assert.match(renderToStaticMarkup(createElement(TextEditorialControls, { item: wordItem, onPropChange: () => {} })), /Text Reveal/);
assert.match(renderToStaticMarkup(createElement(SolidLayerControl, { item: solidItem, onChange: () => {} })), /Gradient/);
assert.match(renderToStaticMarkup(createElement(FocusWindowsControl, { item: focusItem, localFrame: 25, fps: 30, onChange: () => {} })), /Add focus window/);

console.log('editorialLayers.verify: P1 text reveals/highlights/stroke, solid gradients/patterns, focusWindows, and UI+MCP parity passed');
