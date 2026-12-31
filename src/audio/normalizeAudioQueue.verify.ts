import assert from 'node:assert/strict';
import {
  clearNormalizedAudioSelection,
  detectNormalizedSplitIds,
  pendingNormalizeItems,
  runNormalizeAudioQueue,
  summarizeNormalizeAudioSelection,
} from './normalizeAudioQueue';
import type { AudioRenderReceipt } from './normalizeAudio';
import { reduce } from '../editor/reduce';
import { activeEditorState, type TimelineItem, type TimelineState } from '../editor/types';
import { transferVerifyDoc } from '../persist/projectTransferVerifyFixtures';

function makeMultiClipState(): TimelineState {
  const base = structuredClone(activeEditorState(transferVerifyDoc));
  const template = base.items[0]!;
  const items: TimelineItem[] = [
    { ...template, id: 'clip_1', name: 'Clip 1', kind: 'video', src: '/media/uploads/a.mp4', startFrame: 0, durationInFrames: 60, normalizedAudioSrc: undefined },
    { ...template, id: 'clip_2', name: 'Clip 2', kind: 'audio', src: '/media/uploads/b.wav', startFrame: 60, durationInFrames: 60, normalizedAudioSrc: undefined },
    { ...template, id: 'clip_3', name: 'Clip 3', kind: 'video', src: '/media/uploads/c.mp4', startFrame: 120, durationInFrames: 60, normalizedAudioSrc: '/media/uploads/c-norm.wav' },
    { ...template, id: 'clip_no_src', name: 'Missing', kind: 'audio', src: undefined, startFrame: 180, durationInFrames: 30, normalizedAudioSrc: undefined },
  ];
  return { ...base, items };
}

// 1. Selection summary: mixed, all, none, and ineligible filtering.
{
  const state = makeMultiClipState();
  const mixed = summarizeNormalizeAudioSelection(state.items);
  assert.equal(mixed.total, 3);
  assert.equal(mixed.normalizedCount, 1);
  assert.equal(mixed.allNormalized, false);
  assert.equal(mixed.mixed, true);
  assert.equal(mixed.nextEnabled, true);
  assert.deepEqual(mixed.unnormalized.map((item) => item.id), ['clip_1', 'clip_2']);

  const allOn = summarizeNormalizeAudioSelection([state.items[2]!]);
  assert.equal(allOn.allNormalized, true);
  assert.equal(allOn.mixed, false);
  assert.equal(allOn.nextEnabled, false);

  const allOff = summarizeNormalizeAudioSelection([state.items[0]!, state.items[1]!]);
  assert.equal(allOff.allNormalized, false);
  assert.equal(allOff.mixed, false);
  assert.equal(allOff.nextEnabled, true);
}

// 2. Serial execution (strictly 1 clip at a time) + per-clip commit + progress updates.
{
  let state = makeMultiClipState();
  let inFlight = 0;
  let maxInFlight = 0;
  const order: string[] = [];
  const progressLog: Array<{ currentItemId: string | null; completed: number; total: number }> = [];

  const result = await runNormalizeAudioQueue({
    targetIds: ['clip_1', 'clip_2'],
    getLiveState: () => state,
    commitItem: (id, src) => {
      state = reduce(state, { type: 'setNormalizedAudio', id, src });
    },
    errorMessage: (reason) => `err:${reason}`,
    isCancelled: () => false,
    onProgress: (p) => progressLog.push({ currentItemId: p.currentItemId, completed: p.completed, total: p.total }),
    normalizeClip: async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(item.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { src: `/media/uploads/${item.id}-norm.wav`, rollbackToken: `tok-${item.id}`, created: true };
    },
  });

  assert.equal(maxInFlight, 1, 'queue must process strictly one clip at a time');
  assert.deepEqual(order, ['clip_1', 'clip_2']);
  assert.deepEqual(result, { total: 2, completed: 2, failed: 0, skipped: 0, cancelled: false, lastError: null });
  assert.equal(state.items[0]!.normalizedAudioSrc, '/media/uploads/clip_1-norm.wav');
  assert.equal(state.items[1]!.normalizedAudioSrc, '/media/uploads/clip_2-norm.wav');
  assert.ok(progressLog.some((p) => p.currentItemId === 'clip_1' && p.completed === 0));
  assert.ok(progressLog.some((p) => p.currentItemId === 'clip_2' && p.completed === 1));
}

// 3. Clip extended mid-render: the outdated upload is rolled back and the clip renders again after the others.
{
  let state = makeMultiClipState();
  const rolledBack: Array<{ src: string; rollbackToken: string }> = [];

  const result = await runNormalizeAudioQueue({
    targetIds: ['clip_1', 'clip_2'],
    getLiveState: () => state,
    commitItem: (id, src) => {
      state = reduce(state, { type: 'setNormalizedAudio', id, src });
    },
    errorMessage: (reason) => `err:${reason}`,
    isCancelled: () => false,
    rollbackMedia: async (created) => { rolledBack.push(created); },
    normalizeClip: async (item): Promise<AudioRenderReceipt> => {
      if (item.id === 'clip_1') {
        state = {
          ...state,
          items: state.items.map((it) => it.id === 'clip_1' ? { ...it, durationInFrames: 90 } : it),
        };
      }
      return { src: `/media/uploads/${item.id}-norm.wav`, rollbackToken: `tok-${item.id}`, created: true };
    },
  });

  assert.deepEqual(result, { total: 2, completed: 2, failed: 0, skipped: 0, cancelled: false, lastError: null });
  assert.deepEqual(rolledBack, [{ src: '/media/uploads/clip_1-norm.wav', rollbackToken: 'tok-clip_1' }]);
  assert.equal(state.items[0]!.normalizedAudioSrc, '/media/uploads/clip_1-norm.wav');
  assert.equal(state.items[1]!.normalizedAudioSrc, '/media/uploads/clip_2-norm.wav');
}

// 4. Track locked mid-render rolls back owned upload and continues remaining clips.
{
  let state = makeMultiClipState();
  state = {
    ...state,
    items: state.items.map((it) => it.id === 'clip_1' ? { ...it, track: 'V1' } : it.id === 'clip_2' ? { ...it, track: 'A1' } : it),
  };
  const rolledBack: Array<{ src: string; rollbackToken: string }> = [];

  const result = await runNormalizeAudioQueue({
    targetIds: ['clip_1', 'clip_2'],
    getLiveState: () => state,
    commitItem: (id, src) => {
      state = reduce(state, { type: 'setNormalizedAudio', id, src });
    },
    errorMessage: (reason) => `err:${reason}`,
    isCancelled: () => false,
    rollbackMedia: async (created) => { rolledBack.push(created); },
    normalizeClip: async (item) => {
      if (item.id === 'clip_1') {
        state = {
          ...state,
          tracks: { ...state.tracks, V1: { ...state.tracks?.V1, locked: true } },
        };
      }
      return { src: `/media/uploads/${item.id}-norm.wav`, rollbackToken: `tok-${item.id}`, created: true };
    },
  });

  assert.equal(result.completed, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.lastError, 'err:rejected');
  assert.deepEqual(rolledBack, [{ src: '/media/uploads/clip_1-norm.wav', rollbackToken: 'tok-clip_1' }]);
  assert.equal(state.items[0]!.normalizedAudioSrc, undefined);
  assert.equal(state.items[1]!.normalizedAudioSrc, '/media/uploads/clip_2-norm.wav');
}

// 5. Cancellation mid-render lets in-flight render return its receipt, rolls it back, and stops remaining clips.
{
  let state = makeMultiClipState();
  const rolledBack: Array<{ src: string; rollbackToken: string }> = [];
  const processed: string[] = [];
  let cancelled = false;

  const result = await runNormalizeAudioQueue({
    targetIds: ['clip_1', 'clip_2'],
    getLiveState: () => state,
    commitItem: (id, src) => {
      state = reduce(state, { type: 'setNormalizedAudio', id, src });
    },
    errorMessage: (reason) => `err:${reason}`,
    isCancelled: () => cancelled,
    rollbackMedia: async (created) => { rolledBack.push(created); },
    normalizeClip: async (item) => {
      processed.push(item.id);
      cancelled = true;
      return { src: `/media/uploads/${item.id}-norm.wav`, rollbackToken: `tok-${item.id}`, created: true };
    },
  });

  assert.deepEqual(processed, ['clip_1'], 'second clip must not start after cancellation');
  assert.equal(result.cancelled, true);
  assert.equal(result.completed, 0);
  assert.deepEqual(rolledBack, [{ src: '/media/uploads/clip_1-norm.wav', rollbackToken: 'tok-clip_1' }]);
  assert.equal(state.items[0]!.normalizedAudioSrc, undefined);
}

// 6. Timeline switch mid-render (duplicated timeline sharing identical item IDs) rolls back receipt and never commits to the new timeline.
{
  const timelineA = makeMultiClipState();
  const timelineB = makeMultiClipState();
  let activeTimelineId: 'tl_a' | 'tl_b' = 'tl_a';
  const rolledBack: Array<{ src: string; rollbackToken: string }> = [];
  const committed: string[] = [];

  const result = await runNormalizeAudioQueue({
    targetIds: ['clip_1', 'clip_2'],
    getLiveState: () => (activeTimelineId === 'tl_a' ? timelineA : timelineB),
    commitItem: (id) => { committed.push(`${activeTimelineId}:${id}`); },
    errorMessage: (reason) => `err:${reason}`,
    isCancelled: () => false,
    isScopeValid: () => activeTimelineId === 'tl_a',
    rollbackMedia: async (created) => { rolledBack.push(created); },
    normalizeClip: async (item) => {
      activeTimelineId = 'tl_b';
      return { src: `/media/uploads/${item.id}-norm.wav`, rollbackToken: `tok-${item.id}`, created: true };
    },
  });

  assert.equal(result.cancelled, true);
  assert.equal(result.completed, 0);
  assert.deepEqual(committed, [], 'must not commit into switched timeline even when clip IDs match');
  assert.deepEqual(rolledBack, [{ src: '/media/uploads/clip_1-norm.wav', rollbackToken: 'tok-clip_1' }]);
}

// 7. Transport/render errors surface the localized normalizeFailureMessage instead of raw technical error text.
{
  const state = makeMultiClipState();
  const result = await runNormalizeAudioQueue({
    targetIds: ['clip_1'],
    getLiveState: () => state,
    commitItem: () => { throw new Error('must not commit'); },
    errorMessage: (reason) => `err:${reason}`,
    normalizeFailureMessage: 'Localized normalize failure',
    isCancelled: () => false,
    normalizeClip: async () => { throw new TypeError('Failed to fetch'); },
  });

  assert.equal(result.failed, 1);
  assert.equal(result.lastError, 'Localized normalize failure');
}

// 8. Batch clear skips locked tracks and clears unlocked normalized clips in one batch.
{
  let state = makeMultiClipState();
  state = {
    ...state,
    items: state.items.map((it) => it.id === 'clip_1'
      ? { ...it, track: 'V1', normalizedAudioSrc: '/media/uploads/a-norm.wav' }
      : it.id === 'clip_3'
        ? { ...it, track: 'V2', normalizedAudioSrc: '/media/uploads/c-norm.wav' }
        : it),
    tracks: {
      ...state.tracks,
      V1: { ...state.tracks?.V1, locked: true },
    },
  };
  let batchCalls = 0;
  const cleared = clearNormalizedAudioSelection({
    targetIds: ['clip_1', 'clip_3'],
    liveState: state,
    commitBatch: (actions) => {
      batchCalls += 1;
      for (const action of actions) state = reduce(state, action);
    },
  });
  assert.deepEqual(cleared, { total: 2, cleared: 1, locked: 1 });
  assert.equal(batchCalls, 1);
  assert.equal(state.items.find((it) => it.id === 'clip_1')?.normalizedAudioSrc, '/media/uploads/a-norm.wav');
  assert.equal(state.items.find((it) => it.id === 'clip_3')?.normalizedAudioSrc, undefined);
}

// 9. Splitting a normalized clip detects both halves; duplicate/non-normalized splits do not.
{
  const before = makeMultiClipState();
  const afterSplitNorm = reduce(before, { type: 'split', id: 'clip_3', atFrame: 150, newId: 'clip_3_right' });
  assert.deepEqual(
    detectNormalizedSplitIds(before.items, afterSplitNorm.items),
    ['clip_3', 'clip_3_right'],
    'splitting a normalized clip queues both halves',
  );
  const afterSplitPlain = reduce(before, { type: 'split', id: 'clip_1', atFrame: 30, newId: 'clip_1_right' });
  assert.deepEqual(
    detectNormalizedSplitIds(before.items, afterSplitPlain.items),
    [],
    'splitting an unnormalized clip queues nothing',
  );
  const afterDuplicate = reduce(before, { type: 'duplicate', id: 'clip_3', newId: 'clip_3_copy' });
  assert.deepEqual(
    detectNormalizedSplitIds(before.items, afterDuplicate.items),
    [],
    'duplicating a normalized clip does not look like a split',
  );
}

// 10. Force re-normalization replaces existing normalizedAudioSrc and drains dynamically appended splits.
{
  let state = reduce(makeMultiClipState(), { type: 'split', id: 'clip_3', atFrame: 150, newId: 'clip_3_right' });
  const pending: Array<{ id: string; force: boolean }> = [];
  const calls: string[] = [];
  const result = await runNormalizeAudioQueue({
    targetIds: [
      { id: 'clip_3', force: true },
      { id: 'clip_3_right', force: true },
    ],
    takePending: () => pending.splice(0, pending.length),
    getLiveState: () => state,
    commitItem: (id, src) => {
      state = reduce(state, { type: 'setNormalizedAudio', id, src });
    },
    errorMessage: (reason) => `err:${reason}`,
    isCancelled: () => false,
    normalizeClip: async (item) => {
      calls.push(item.id);
      if (item.id === 'clip_3') {
        // Simulate a rapid second split while the first half is rendering; detectNormalizedSplitIds
        // returns both clip_3_right (already queued) and clip_3_tail (new), which must deduplicate.
        const prevItems = state.items;
        state = reduce(state, { type: 'split', id: 'clip_3_right', atFrame: 165, newId: 'clip_3_tail' });
        for (const id of detectNormalizedSplitIds(prevItems, state.items)) {
          pending.push({ id, force: true });
        }
      }
      return { src: `/media/uploads/${item.id}-fresh.wav`, rollbackToken: `tok-${item.id}`, created: true };
    },
  });
  assert.deepEqual(calls, ['clip_3', 'clip_3_right', 'clip_3_tail']);
  assert.equal(result.total, 3);
  assert.equal(result.completed, 3);
  assert.equal(result.failed, 0);
  assert.equal(state.items.find((it) => it.id === 'clip_3')?.normalizedAudioSrc, '/media/uploads/clip_3-fresh.wav');
  assert.equal(state.items.find((it) => it.id === 'clip_3_right')?.normalizedAudioSrc, '/media/uploads/clip_3_right-fresh.wav');
  assert.equal(state.items.find((it) => it.id === 'clip_3_tail')?.normalizedAudioSrc, '/media/uploads/clip_3_tail-fresh.wav');
}

// 11. An edited clip stays on, renders again, and what happens to it meanwhile decides whether the result is kept.
{
  const src = '/media/uploads/c-norm.wav';
  const base = makeMultiClipState();
  const normalized = { ...base, items: base.items.filter((item) => item.id === 'clip_3') }; // room to grow
  const extended = reduce(normalized, { type: 'retime', id: 'clip_3', durationInFrames: 90 });
  const find = (state: TimelineState) => state.items.find((item) => item.id === 'clip_3');
  assert.deepEqual(pendingNormalizeItems(extended).map((item) => item.id), ['clip_3']);
  assert.equal(summarizeNormalizeAudioSelection([find(extended)!]).allNormalized, true, 'checkbox stays on');
  const track = find(extended)!.track;
  assert.deepEqual(pendingNormalizeItems({ ...extended, tracks: { ...extended.tracks, [track]: { ...extended.tracks?.[track], locked: true } } }), []);

  const renderWhile = async (start: TimelineState, meanwhile: (state: TimelineState) => TimelineState, force = false) => {
    let state = start;
    let renders = 0;
    const rolledBack: string[] = [];
    const result = await runNormalizeAudioQueue({
      targetIds: [{ id: 'clip_3', force }],
      getLiveState: () => state,
      commitItem: (id, next, startFrame) => { state = reduce(state, { type: 'setNormalizedAudio', id, src: next, startFrame }); },
      errorMessage: (reason) => `err:${reason}`,
      isCancelled: () => false,
      rollbackMedia: async (created) => { rolledBack.push(created.src); },
      normalizeClip: async () => {
        renders += 1;
        if (renders === 1) state = meanwhile(state);
        return { src: `/media/uploads/fresh-${renders}.wav`, rollbackToken: 'tok', created: true };
      },
    });
    assert.equal(result.failed, 0);
    assert.equal(rolledBack.length, renders - result.completed, 'every unused render is deleted');
    return { renders, item: find(state) };
  };

  const moved = await renderWhile(extended, (state) => reduce(state, { type: 'move', id: 'clip_3', startFrame: 600 }));
  assert.equal(moved.renders, 1, 'a move during the render does not waste it');
  assert.equal(moved.item?.normalizedAudioSrc, '/media/uploads/fresh-1.wav');
  assert.equal(moved.item?.normalizeAudioPending, undefined);

  const extendMore = (state: TimelineState) => reduce(state, { type: 'retime', id: 'clip_3', durationInFrames: 120 });
  for (const run of [await renderWhile(extended, extendMore), await renderWhile(normalized, extendMore, true)]) {
    assert.equal(run.renders, 2);
    assert.equal(run.item?.normalizedAudioSrc, '/media/uploads/fresh-2.wav');
  }

  const undone = await renderWhile(extended, () => normalized);
  assert.equal(undone.item?.normalizedAudioSrc, src, 'undo restores the render that fits');
  const isolated = await renderWhile(extended, (state) => reduce(state, { type: 'setItemDenoise', id: 'clip_3', denoisedSrc: '/media/uploads/v.wav' }));
  assert.equal(isolated.item?.normalizedAudioSrc, undefined, 'voice isolation still turns normalization off');
  assert.equal(isolated.item?.normalizeAudioPending, undefined);
  assert.equal((await renderWhile(extended, (state) => reduce(state, { type: 'remove', id: 'clip_3' }))).item, undefined);

  const off = clearNormalizedAudioSelection({ targetIds: ['clip_3'], liveState: extended, commitBatch: () => undefined });
  assert.equal(off.cleared, 1, 'a clip waiting for its render can be switched off');
}

console.log('normalizeAudioQueue.verify: selection summary, serial queue, rollback, mid-render lock, cancel, timeline scope, batch clear, split re-normalize, and re-render after edits ok');
