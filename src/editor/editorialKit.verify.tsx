import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { occMotion, validateCuesProp } from '../template-host/occMotion';
import { prepareTemplate } from '../template-host';
import { bindDesignStyleToTemplateProps, EDITORIAL_TEMPLATES } from './editorialTemplates';
import { TEMPLATES } from './initial';
import { checkLayoutPreflight, planAnchoredMotionSync, resolveCaptionAnchor } from './captionAnchor';
import { PropSchemaField } from '../components/inspector/PropSchemaField';
import { CaptionAnchorControl } from '../components/inspector/CaptionAnchorControl';
import { SafeZoneOverlay } from '../components/SafeZoneOverlay';
import { validateGenericUpdate, validateSlipUpdate } from '../agent/tools/edit-item-generic';
import type { TimelineItem, TimelineState } from './types';

// 1. occMotion sandbox helpers + cues validation
assert.equal(occMotion.enter('rise', 15, { durationFrames: 15 }).opacity, 1);
assert.ok(occMotion.spring(10, { durationFrames: 18 }) > 0);
assert.deepEqual(occMotion.tweenRect([0, 0, 100, 100], [100, 200, 300, 400], 1), [100, 200, 300, 400]);
assert.equal(occMotion.highlightSweep(31, 10, 21), 1);
assert.equal(occMotion.typedText('Hello world', 0, { startFrame: 0 }).visibleCount, 0);
const cueState = occMotion.evalCues([
  { atFrame: 0, state: { step: 0 } },
  { atFrame: 30, state: { step: 2 } },
], 35, { step: -1 });
assert.equal(cueState.state.step, 2);
assert.equal(cueState.framesSinceCue, 5);
assert.equal(validateCuesProp([{ atFrame: 10, state: { a: 1 } }]).error, undefined);
assert.ok(validateCuesProp([{ atFrame: -1, state: {} }]).error);

// 2. All 5 Editorial Kit templates compile in sandbox, live in TEMPLATES, and bind designStyle
assert.equal(EDITORIAL_TEMPLATES.length, 5);
for (const tpl of EDITORIAL_TEMPLATES) {
  assert.ok(TEMPLATES.some((t) => t.id === tpl.id && t.category === 'Editorial'), `${tpl.name} is in catalog`);
  const Comp = await prepareTemplate(tpl.code);
  assert.equal(typeof Comp, 'function', `${tpl.name} compiles in sandbox`);
}
const bound = bindDesignStyleToTemplateProps(EDITORIAL_TEMPLATES[0]!, {
  colors: [{ role: 'accent', value: '#FF5500' }, { role: 'background', value: '#101010' }],
  fonts: [{ role: 'heading', family: 'Inter' }],
});
assert.equal(bound.accentColor, '#FF5500');
assert.equal(bound.bgColor, '#101010');
assert.equal(bound.headingFont, 'Inter');

// 3. TemplateCuesField auto-renders via PropSchemaField
const cuesUi = renderToStaticMarkup(createElement(PropSchemaField, {
  spec: { key: 'cues', type: 'cues', label: 'Cues', defaultValue: [] },
  value: [{ atFrame: 15, label: 'Step 1', state: { activeRow: 1 } }],
  onChange: () => {},
  localFrame: 20,
  onSeekLocal: () => {},
}));
assert.match(cuesUi, /Add cue at playhead/);
assert.match(cuesUi, /Seek/);

// 4. Caption-anchored motion sync + layout preflight warnings
const anchoredItem: TimelineItem = {
  id: 'mg_1',
  track: 'V2',
  startFrame: 10,
  durationInFrames: 90,
  name: 'Board',
  kind: 'motion-graphic',
  props: { cues: [{ atFrame: 0, phrase: 'second step', state: { activeRow: 1 } }] },
  transform: { x: 0, y: 35, scale: 1 },
  anchor: { phrase: 'first step', offsetFrames: 3 },
};
const state: TimelineState = {
  fps: 30,
  width: 1920,
  height: 1080,
  items: [anchoredItem],
  selectedId: anchoredItem.id,
  trackOrder: ['C1', 'V2'],
  tracks: {
    C1: {
      kind: 'caption',
      captions: {
        enabled: true,
        template: 'plain',
        pacing: 'phrase',
        translation: [
          { start: 1333, end: 2667, text: 'Here is the first step' },
          { start: 3000, end: 4333, text: 'Now the second step' },
        ],
      },
    },
    V2: { kind: 'video' },
  },
};

const resolved = resolveCaptionAnchor(state, anchoredItem.anchor);
assert.equal(resolved?.targetStartFrame, 43);
const syncPlan = planAnchoredMotionSync(state);
assert.equal(syncPlan.synced.length, 1);
assert.equal(syncPlan.synced[0]!.toStartFrame, 43);
assert.ok(syncPlan.actions.some((a) => a.type === 'move' && a.startFrame === 43));

const preflight = checkLayoutPreflight(state);
assert.equal(preflight.ok, false);
assert.ok(preflight.warnings.some((w) => w.code === 'caption_overlap'));

// 5. MCP parity + SafeZoneOverlay warnings + CaptionAnchorControl UI
assert.equal(validateGenericUpdate(state, {
  type: 'motion-graphic', itemId: anchoredItem.id, anchor: { phrase: 'first step', offsetFrames: 5 },
}).error, undefined);
assert.equal(validateSlipUpdate(state, { operation: 'sync_anchored_motion', itemId: anchoredItem.id }).plan, 'syncAnchoredMotion');
assert.match(renderToStaticMarkup(createElement(SafeZoneOverlay, { warnings: preflight.warnings })), /data-safe-zone-warnings="1"/);
assert.match(renderToStaticMarkup(createElement(CaptionAnchorControl, {
  item: anchoredItem,
  captionCues: [{ trackId: 'C1', cueIndex: 0, text: 'Here is the first step', startFrame: 40 }],
  onChange: () => {},
  onResync: () => {},
})), /Re-sync to captions/);

console.log('editorialKit.verify: P2 occMotion, Editorial Kit templates, TemplateCuesField, caption anchors, and preflight passed');
