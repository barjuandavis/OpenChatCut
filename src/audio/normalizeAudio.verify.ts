import { normalizeClipAudio, normalizedAudioOffsetFrame } from './normalizeAudio';
import assert from 'node:assert/strict';
import { historyReduce, type History } from '../editor/reduce';
import { continuousVideoAudioGroups } from '../editor/transitionAudio';
import { transferVerifyDoc } from '../persist/projectTransferVerifyFixtures';
import { collectUploadSrcs } from '../persist/projectTransfer';
import { migrateProjectDoc } from '../persist/projectStore';

const id = 'clip_1';
const src = '/media/uploads/normalized.wav';
const processed = '/media/uploads/processed.wav';
let history: History = { past: [], present: structuredClone(transferVerifyDoc), future: [] };
const clip = () => history.present.timelines[0].items[0];
clip().volume = 0.3;
history = historyReduce(history, { type: 'setProcessedAudio', id, src: processed });
history = historyReduce(history, { type: 'setNormalizedAudio', id, src, startFrame: 90 });
assert.equal(clip().volume, 0.3);
assert.equal(clip().normalizedAudioStartFrame, 90);
assert.equal(normalizedAudioOffsetFrame(clip()), 90);
assert.equal(normalizedAudioOffsetFrame({ normalizedAudioSrc: src }), 0);
const loaded = migrateProjectDoc(JSON.parse(JSON.stringify(history.present)));
assert.equal(loaded?.timelines[0].items[0].normalizedAudioSrc, src);
assert.equal(loaded?.timelines[0].items[0].normalizedAudioStartFrame, 90);
assert.ok(loaded && [src, processed].every((path) => collectUploadSrcs(loaded).includes(path)));
const edited = historyReduce(history, { type: 'setSpeed', id, rate: 0.5 });
const reopened = migrateProjectDoc(JSON.parse(JSON.stringify(edited.present)));
assert.equal(reopened?.timelines[0].items[0].normalizeAudioPending, true, 'the setting survives closing the project before the new render');
const first = { ...clip(), kind: 'video' as const, normalizedAudioSrc: undefined, processedAudioSrc: undefined };
const second = { ...first, id: 'next', startFrame: 30, srcInFrame: 30 };
assert.equal(continuousVideoAudioGroups([first, second]).length, 1);
assert.equal(continuousVideoAudioGroups([first, { ...second, normalizedAudioSrc: src }]).length, 0);
history = historyReduce(history, { type: 'setProcessedAudio', id, src: undefined });
assert.equal(clip().normalizedAudioSrc, undefined);
history = historyReduce(history, { type: 'undo' });
assert.equal(clip().normalizedAudioSrc, src);
history = historyReduce(history, { type: 'setNormalizedAudio', id, src: undefined });
assert.equal(clip().processedAudioSrc, processed);
assert.equal(clip().normalizedAudioSrc, undefined);
history = historyReduce(history, { type: 'setNormalizedAudio', id, src });
history = historyReduce(history, { type: 'setItemDenoise', id, denoisedSrc: '/media/uploads/wet.wav', strength: 50 });
assert.equal(clip().processedAudioSrc, undefined);
assert.equal(clip().normalizedAudioSrc, undefined);
history = historyReduce(history, { type: 'setProcessedAudio', id, src: processed });
assert.equal(clip().denoisedSrc, null);
assert.equal(clip().denoiseStrength, null);

const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async (_, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)).ranges, [[0, 1], [2, 3]]);
    return Response.json({ path: src, rollbackToken: 'tok-norm-1' });
  };
  const receipt = await normalizeClipAudio({ ...clip(), kind: 'audio', srcInFrame: 0, durationInFrames: 60,
    transcript: [0, 1, 2].map((i) => ({ text: String(i), start: i * 1000, end: (i + 1) * 1000 })),
    deletedWordIdx: [1] }, 30);
  assert.deepEqual(receipt, { src, startFrame: 0, rollbackToken: 'tok-norm-1', created: true });

  globalThis.fetch = async () => Response.json({ path: src });
  const withoutToken = await normalizeClipAudio({ ...clip(), kind: 'audio', srcInFrame: 45, durationInFrames: 60 }, 30);
  assert.deepEqual(withoutToken, { src, startFrame: 45, created: true });
} finally {
  globalThis.fetch = originalFetch;
}
