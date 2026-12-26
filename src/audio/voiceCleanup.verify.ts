// Echo reduction / Enhance voice on clips: state round trip, one undo step, stale and failed renders.
import assert from 'node:assert/strict';
import { historyReduce, type AtomicAction, type History } from '../editor/reduce';
import { activeTimeline, type ProjectDoc, type TimelineItem, type VoiceCleanup } from '../editor/types';
import { collectUploadSrcs } from '../persist/projectTransfer';
import { transferVerifyDoc } from '../persist/projectTransferVerifyFixtures';
import { migrateProjectDoc } from '../persist/projectStore';
import { applyVoiceCleanup } from './voiceCleanup';

const isolated = '/media/uploads/isolated.m4a';
let history: History = { past: [], present: transferVerifyDoc, future: [] };
let rolledBack: string[] = [];
let requests: Record<string, unknown>[] = [];
let beforeResponse: () => void = () => undefined;
const reset = (edit: (doc: ProjectDoc) => void = () => undefined) => {
  const doc = structuredClone(transferVerifyDoc);
  const clip = doc.timelines[0]!.items[0]!;
  delete clip.denoisedSrc;
  doc.timelines[0]!.items.push({ ...clip, id: 'clip_2', startFrame: 30, srcInFrame: 30 });
  edit(doc);
  history = { past: [], present: doc, future: [] };
  rolledBack = [];
  requests = [];
  beforeResponse = () => undefined;
};
const items = () => activeTimeline(history.present).items;
const dispatch = (action: Parameters<typeof historyReduce>[1]) => { history = historyReduce(history, action); };
const apply = (targets: TimelineItem[], patch: Partial<VoiceCleanup>, signal?: AbortSignal) => applyVoiceCleanup({
  items: targets, patch, signal,
  getState: () => activeTimeline(history.present),
  getDoc: () => history.present,
  commands: { batch: (actions, label) => dispatch({ type: 'batch', label: label ?? '', actions: actions as AtomicAction[] }) },
  rollback: async (receipt) => { rolledBack.push(receipt.src); },
});

const originalFetch = globalThis.fetch;
globalThis.fetch = async (_, init) => {
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  requests.push(body);
  beforeResponse();
  init?.signal?.throwIfAborted();
  if (body.src === '/media/uploads/broken.wav') return Response.json({ error: 'no sound' }, { status: 422 });
  return Response.json({ path: `/media/uploads/render-${requests.length}.wav`, rollbackToken: 'token', sourceRevision: body.sourceRevision });
};
try {
  // Each switch works alone, then together, then both off brings the untouched clip back.
  reset();
  const original = structuredClone(items());
  assert.equal(await apply([items()[0]!], { enhanceVoice: true }), 'applied');
  assert.deepEqual(items()[0]!.voiceCleanup, { echoReduction: false, enhanceVoice: true });
  assert.equal(items()[0]!.processedAudioSrc, '/media/uploads/render-1.wav', 'playback and every export read this field');
  assert.equal(items()[0]!.src, original[0]!.src, 'the source stays');
  assert.equal(await apply([items()[0]!], { echoReduction: true }), 'applied');
  assert.deepEqual([requests[1]!.echoReduction, requests[1]!.enhanceVoice], [true, true]);
  assert.equal(requests[1]!.src, original[0]!.src, 'always rendered from the source, never on top of a render');
  const reloaded = migrateProjectDoc(JSON.parse(JSON.stringify(history.present)));
  assert.deepEqual(reloaded?.timelines[0]!.items[0]!.voiceCleanup, { echoReduction: true, enhanceVoice: true }, 'survives save and load');
  assert.ok(collectUploadSrcs(reloaded!).includes('/media/uploads/render-2.wav'), 'storage clean-up keeps the render');
  await apply([items()[0]!], { enhanceVoice: false });
  assert.deepEqual(items()[0]!.voiceCleanup, { echoReduction: true, enhanceVoice: false });
  await apply([items()[0]!], { echoReduction: false });
  assert.equal(requests.length, 3, 'turning the last one off needs no render');
  assert.deepEqual(JSON.parse(JSON.stringify(items())), original);
  dispatch({ type: 'undo' });
  assert.deepEqual(items()[0]!.voiceCleanup, { echoReduction: true, enhanceVoice: false });

  // Several clips: one shared render for the same source, one undo step.
  reset();
  assert.equal(await apply(items(), { echoReduction: true }), 'applied');
  assert.equal(requests.length, 1);
  assert.ok(items().every((item) => item.voiceCleanup?.echoReduction && item.processedAudioSrc === '/media/uploads/render-1.wav'));
  assert.equal(history.past.length, 1);
  dispatch({ type: 'undo' });
  assert.deepEqual(items(), original);

  // Isolated voice is what gets cleaned, and comes back when both are off.
  reset((doc) => Object.assign(doc.timelines[0]!.items[0]!, { denoisedSrc: isolated, denoiseStrength: 60 }));
  await apply([items()[0]!], { enhanceVoice: true });
  assert.deepEqual([requests[0]!.wet, requests[0]!.strength], [isolated, 60]);
  await apply([items()[0]!], { enhanceVoice: false });
  assert.deepEqual([items()[0]!.denoisedSrc, items()[0]!.denoiseStrength, items()[0]!.processedAudioSrc], [isolated, 60, undefined]);

  // Whatever replaces or clears the render also clears the switches.
  for (const action of [
    { type: 'setProcessedAudio', id: 'clip_1', src: '/media/uploads/vst.wav' },
    { type: 'setItemDenoise', id: 'clip_1', denoisedSrc: '/media/uploads/other.m4a', strength: 50 },
    { type: 'setItemDenoise', id: 'clip_1', denoisedSrc: null },
    { type: 'relinkTimelineItem', id: 'clip_1', src: '/media/uploads/new.wav' },
    { type: 'pool.relinkAsset', id: 'asset_1', src: '/media/uploads/new.wav' },
  ] as const) {
    reset((doc) => Object.assign(doc.timelines[0]!.items[0]!, { denoisedSrc: isolated }));
    await apply([items()[0]!], { echoReduction: true });
    dispatch(action);
    const label = JSON.stringify(action);
    assert.equal(items()[0]!.voiceCleanup, undefined, label);
    assert.notEqual(items()[0]!.processedAudioSrc, '/media/uploads/render-1.wav', label);
  }

  // Relinked, deleted, or re-rendered while rendering: nothing applies and the file goes.
  for (const change of [
    { type: 'pool.relinkAsset', id: 'asset_1', src: '/media/uploads/new.wav' },
    { type: 'pool.relinkAsset', id: 'asset_1', src: '/media/uploads/source.bin' },
    { type: 'remove', id: 'clip_1' },
    { type: 'setProcessedAudio', id: 'clip_1', src: '/media/uploads/vst.wav' },
  ] as const) {
    reset();
    beforeResponse = () => dispatch(change);
    assert.equal(await apply([items()[0]!], { enhanceVoice: true }), 'stale', JSON.stringify(change));
    assert.ok(items().every((item) => !item.voiceCleanup));
    assert.deepEqual(rolledBack, ['/media/uploads/render-1.wav']);
  }

  // Cancel during the second render: the request is dropped and the first file goes.
  reset((doc) => { doc.timelines[0]!.items[1]!.src = '/media/uploads/second.wav'; });
  const cancel = new AbortController();
  beforeResponse = () => { if (requests.length === 2) cancel.abort(); };
  await assert.rejects(apply(items(), { enhanceVoice: true }, cancel.signal), { name: 'AbortError' });
  assert.deepEqual([requests.length, history.past.length, rolledBack], [2, 0, ['/media/uploads/render-1.wav']]);

  // One failed clip leaves them all alone; a locked track never starts a render.
  reset((doc) => { doc.timelines[0]!.items[1]!.src = '/media/uploads/broken.wav'; });
  await assert.rejects(apply(items(), { enhanceVoice: true }), /no sound/);
  assert.deepEqual([history.past.length, rolledBack], [0, ['/media/uploads/render-1.wav']]);
  reset((doc) => { doc.timelines[0]!.tracks!.A1!.locked = true; });
  assert.equal(await apply(items(), { enhanceVoice: true }), 'locked');
  assert.equal(requests.length, 0);
} finally {
  globalThis.fetch = originalFetch;
}

console.log('voiceCleanup.verify: switches compose, undo in one step, stale and failed renders change nothing');
