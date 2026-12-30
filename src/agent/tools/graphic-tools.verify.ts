// npx tsx src/agent/tools/graphic-tools.verify.ts
import assert from 'node:assert/strict';
import { historyReduce, type History } from '../../editor/reduce';
import { makeDraft } from '../../editor/store';
import { buildCommands } from '../../editor/storeCommandBuilder';
import { activeEditorState } from '../../editor/types';
import { docFromTimeline } from '../../persist/projectStore';
import type { AgentContext } from '../context';
import { policyForTool, validateAgentToolInvocation } from '../execution-policy';
import { isExternalReadTool, isExternalServerDirectTool } from '../external-tool-policy';
import { routedToolNames } from '../tool-routing';
import { executeOfflineTool } from '../../../server/external-agent/offline-executor';
import { offlineExternalToolSchemas } from '../../../server/external-agent/offline-tools';
import { GRAPHIC_TOOL_NAMES, GRAPHIC_TOOL_SCHEMAS } from './graphic-tools';

const draft = makeDraft(docFromTimeline({ fps: 30, width: 1920, height: 1080, items: [], selectedId: null, assets: [] }));
const ctx: AgentContext = {
  commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc, getCreativeMode: () => null, templates: [], audio: [],
};

// Every call goes through the schema an agent sees and the dispatcher a headless MCP client uses.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(name: string, args: Record<string, unknown>, context = ctx): Promise<any> {
  const schema = GRAPHIC_TOOL_SCHEMAS.find((tool) => tool.name === name)!;
  const checked = validateAgentToolInvocation(schema, args, GRAPHIC_TOOL_SCHEMAS);
  assert.ok(checked.ok, checked.ok ? '' : checked.error);
  return JSON.parse(JSON.stringify(await executeOfflineTool(name, args, context)));
}
/** Reads the clip, then edits it, as an agent does. */
async function editClip(itemId: string, args: Record<string, unknown>) {
  const { instanceRevision } = await call('inspect_graphic', { itemId });
  return call('edit_graphic', { itemId, expectedInstanceRevision: instanceRevision, ...args });
}

// Registered everywhere, with the right effect.
const offline = new Set(offlineExternalToolSchemas().map((tool) => tool.name));
for (const name of ['create_graphic', 'inspect_graphic', 'edit_graphic', 'create_motion_graphic_from_code']) {
  assert.ok(offline.has(name) && isExternalServerDirectTool(name), name);
  assert.ok(routedToolNames('add a lower third graphic', false).has(name), name);
}
assert.deepEqual([...GRAPHIC_TOOL_NAMES], ['create_graphic', 'inspect_graphic', 'edit_graphic']);
assert.ok(isExternalReadTool('inspect_graphic'));
assert.equal(policyForTool('inspect_graphic').effect, 'read');
assert.equal(policyForTool('edit_graphic').effect, 'reversible_edit');

const definition = {
  html: '<div data-part="card" class="card"><h1 data-part="title" data-bind="headline"></h1><p data-part="sub">Kicker</p></div>',
  css: '.card { background: var(--accent) }',
  propSchema: { headline: { type: 'text' }, accent: { type: 'color', cssVar: '--accent' } },
  props: { headline: 'Hello', accent: '#ff0000' },
  animations: [
    { id: 'title-in', target: 'title', split: 'char', stagger: 50, at: 0, duration: 400, ease: 'outCubic', props: { opacity: [0, 1] } },
    { id: 'sub-in', target: 'sub', at: 600, duration: 300, props: { y: [20, 0] } },
  ],
};
const box = { name: 'Lower third', width: 800, height: 200 };

// create: a bad definition reports every issue and registers nothing.
const bad = await call('create_graphic', {
  ...box, ...definition, html: '<div data-part="card" onclick="x()"><script>alert(1)</script></div>', css: '.a { transition: all 1s }',
});
assert.match(bad.error, /nothing was changed/);
assert.ok(bad.issues.length >= 4);
for (const path of ['html', 'css', 'animations.0.target']) assert.ok(bad.issues.some((issue: { path: string }) => issue.path === path), path);
assert.equal(draft.getDoc().assets.length, 0);
assert.match((await call('create_graphic', { ...box, width: 0, ...definition })).error, /positive/);

const created = await call('create_graphic', { ...box, ...definition });
assert.equal(created.ok, true);
assert.equal(created.durationInFrames, 90);
assert.equal(created.animationEndMs, 900);
assert.deepEqual(created.parts[1], { id: 'title', svg: false, bind: 'headline', tracks: ['title-in'] });
const asset = () => draft.getDoc().assets.find(({ id }) => id === created.assetId)!;
assert.equal(asset().kind, 'motion-graphic');
assert.equal(asset().graphicRevision, created.definitionRevision);
assert.equal(asset().code, undefined);
const short = await call('create_graphic', { ...box, ...definition, durationInSeconds: 0.5 });
assert.equal(short.durationInFrames, 15);
assert.match(short.warning, /900 ms/);
assert.equal(short.definitionRevision, created.definitionRevision, 'the revision identifies the content');

// Place two clips and one that a human edits.
const clipId = draft.commands.addMediaItem(asset(), { startFrame: 0 }) as string;
const otherId = draft.commands.addMediaItem(asset(), { startFrame: 200 }) as string;
const clip = (id = clipId) => draft.getState().items.find((item) => item.id === id)!;
assert.equal(clip().graphic?.definitionRevision, created.definitionRevision);

draft.commands.updateGraphicInstance(clipId, {
  propOverrides: { headline: 'Human title' },
  partOverrides: { title: { color: '#00ff00' }, sub: { fontSize: '20px' } },
  trackOverrides: { 'title-in': { at: 100 } },
});
const seen = await call('inspect_graphic', { itemId: clipId });
assert.deepEqual(seen.propOverrides, { headline: 'Human title' });
assert.deepEqual(seen.partOverrides.sub, { fontSize: '20px' });
assert.deepEqual(seen.trackOverrides, { 'title-in': { at: 100 } });
assert.equal(seen.definition.props.headline, 'Hello');
assert.deepEqual(seen.sourceAsset, { assetId: created.assetId, definitionRevision: created.definitionRevision });
const pool = await call('inspect_graphic', { assetId: created.assetId });
assert.deepEqual(pool.clips.map((entry: { upToDate: boolean }) => entry.upToDate), [true, true]);

// edit: guards.
assert.match((await call('inspect_graphic', {})).error, /exactly one/);
assert.match((await call('inspect_graphic', { assetId: 'nope' })).error, /not found/);
assert.match((await call('edit_graphic', { assetId: created.assetId, definition: { css: '' } })).error, /expectedRevision/);
const stale = await call('edit_graphic', { assetId: created.assetId, expectedRevision: 'old', definition: { css: '' } });
assert.equal(stale.currentRevision, created.definitionRevision);
assert.match((await editClip(clipId, {})).error, /nothing to change/);
assert.match((await call('edit_graphic', { assetId: created.assetId, propOverrides: { headline: 'x' } })).error, /itemId/);

// edit: targeted overrides merge with the human's, and null resets.
const patched = await editClip(clipId, {
  partOverrides: { title: { letterSpacing: '1px', customCss: { filter: 'blur(1px)' } } },
  trackOverrides: { 'title-in': { stagger: 20 } },
});
assert.deepEqual(patched.partOverrides.title, { color: '#00ff00', letterSpacing: '1px', customCss: { filter: 'blur(1px)' } });
assert.deepEqual(clip().graphic?.trackOverrides, { 'title-in': { at: 100, stagger: 20 } });
assert.notEqual(patched.instanceRevision, seen.instanceRevision);
assert.equal(patched.definitionRevision, seen.definitionRevision);
const reset = await call('edit_graphic', {
  itemId: clipId, expectedInstanceRevision: patched.instanceRevision, partOverrides: { title: { letterSpacing: null, customCss: null } },
});
assert.deepEqual(reset.partOverrides.title, { color: '#00ff00' });
const before = clip().graphic;
const refused = await editClip(clipId, { partOverrides: { title: { customCss: { transform: 'none' } } } });
assert.match(refused.issues[0].path, /partOverrides\.title\.customCss\.transform/);
assert.equal(clip().graphic, before, 'a refused edit changes nothing');

// edit: an override typed by the user after the agent's read is a conflict, though the definition is the same.
const read = await call('inspect_graphic', { itemId: clipId });
draft.commands.updateGraphicInstance(clipId, { propOverrides: { headline: 'Typed meanwhile' } });
const human = clip().graphic;
for (const args of [{ definition: { css: '' }, expectedRevision: read.definitionRevision }, { propOverrides: { headline: 'Agent' } }]) {
  const conflict = await call('edit_graphic', { itemId: clipId, expectedInstanceRevision: read.instanceRevision, ...args });
  assert.match(conflict.error, /changed since you read it/);
  assert.equal(conflict.currentRevision, read.definitionRevision);
  assert.notEqual(conflict.currentInstanceRevision, read.instanceRevision);
  assert.match((await call('edit_graphic', { itemId: clipId, ...args })).error, /expectedInstanceRevision/);
}
assert.equal(clip().graphic, human, 'the user\'s edit is untouched');
draft.commands.updateGraphicInstance(clipId, { propOverrides: { headline: 'Human title' } });
assert.equal((await call('inspect_graphic', { itemId: clipId })).instanceRevision, read.instanceRevision, 'the revision identifies the content');

// edit: a pool edit leaves placed clips alone unless propagation is asked for.
const placed = draft.getState().items;
const isolated = await call('edit_graphic', { assetId: created.assetId, expectedRevision: created.definitionRevision, definition: { css: '' } });
assert.equal(asset().graphicRevision, isolated.definitionRevision);
assert.deepEqual([isolated.updatedClips, isolated.skippedClips.length], [[], 2]);
assert.deepEqual(draft.getState().items.map((item) => item.graphic), placed.map((item) => item.graphic));
await call('edit_graphic', { assetId: created.assetId, expectedRevision: isolated.definitionRevision, definition: { css: definition.css } });
assert.equal(asset().graphicRevision, created.definitionRevision);

// edit: a diverged clip is skipped, and the human's edits survive on the other one.
const diverged = await editClip(otherId, { expectedRevision: created.definitionRevision, definition: { css: '' } });
assert.notEqual(diverged.definitionRevision, created.definitionRevision);
assert.equal(asset().graphicRevision, created.definitionRevision, 'a clip edit leaves the asset alone');
const beforeRevision = draft.getDoc();
draft.takeActions();
const revised = await call('edit_graphic', {
  assetId: created.assetId,
  expectedRevision: created.definitionRevision,
  updateClips: 'matching',
  definition: { html: '<div data-part="card" class="card"><h1 data-part="title" data-bind="headline"></h1></div>', animations: [definition.animations[0]] },
});
assert.equal(revised.ok, true);
assert.equal(asset().graphicRevision, revised.definitionRevision);
assert.deepEqual(draft.takeActions().map((action) => action.type), ['batch'], 'the asset and its clips change together');
assert.deepEqual(revised.skippedClips.map((entry: { itemId: string }) => entry.itemId), [otherId]);
assert.deepEqual(revised.updatedClips.map((entry: { itemId: string }) => entry.itemId), [clipId]);
const [dropped] = revised.updatedClips[0].droppedOverrides;
assert.deepEqual([dropped.kind, dropped.key, dropped.reason, dropped.value], ['partOverrides', 'sub', 'removed', { fontSize: '20px' }]);
assert.deepEqual(clip().graphic?.propOverrides, { headline: 'Human title' });
assert.deepEqual(clip().graphic?.partOverrides, { title: { color: '#00ff00' } });
assert.equal(clip().graphic?.definitionRevision, revised.definitionRevision);
assert.equal((await call('inspect_graphic', { itemId: clipId })).instanceRevision, revised.updatedClips[0].instanceRevision);

// The same propagation on a store with history is one undo step.
let history: History = { past: [], present: beforeRevision, future: [] };
const live: AgentContext = {
  ...ctx,
  commands: buildCommands((action) => { history = historyReduce(history, action); }, () => history.present),
  getState: () => activeEditorState(history.present),
  getDoc: () => history.present,
};
const propagated = await call('edit_graphic', {
  assetId: created.assetId, expectedRevision: created.definitionRevision, definition: { css: '' }, updateClips: 'all',
}, live);
assert.equal(propagated.updatedClips.length, 2);
assert.equal(history.past.length, 1);
live.commands.undo();
assert.deepEqual(history.present, beforeRevision, 'one undo restores the asset and every clip');
const forced = await call('edit_graphic', {
  assetId: created.assetId, expectedRevision: revised.definitionRevision, definition: { css: '.card { padding: 4px }' }, updateClips: 'all',
});
assert.equal(forced.updatedClips.length, 2);

// Locked tracks are refused rather than silently ignored.
draft.commands.toggleTrackFlag(clip().track, 'locked');
assert.match((await editClip(clipId, { propOverrides: { headline: 'x' } })).error, /locked/);

console.log('graphic-tools.verify: ok');
