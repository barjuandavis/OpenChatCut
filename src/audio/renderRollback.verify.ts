import assert from 'node:assert/strict';
import {
  canRollbackAudioRender,
  commitAudioRenderOrRollback,
  evaluateAudioRenderCommit,
  type AudioRenderReceipt,
} from './normalizeAudio';
import { renderVst3 } from './vst3';
import { activeEditorState, type TimelineState } from '../editor/types';
import { deleteImportedServerMedia } from '../persist/mediaBlobStore';
import { transferVerifyDoc } from '../persist/projectTransferVerifyFixtures';

function makeState(): TimelineState {
  return structuredClone(activeEditorState(transferVerifyDoc));
}

const ownedReceipt: AudioRenderReceipt = {
  src: '/media/uploads/rendered-1.wav',
  rollbackToken: 'tok-1',
  created: true,
};

// 1. Successful commit: commits src and never rolls back.
{
  const state = makeState();
  const clip = state.items[0]!;
  const committed: Array<string | undefined> = [];
  const deleted: Array<{ src: string; rollbackToken: string }> = [];
  await commitAudioRenderOrRollback({
    type: 'setNormalizedAudio',
    before: clip,
    liveState: state,
    receipt: ownedReceipt,
    commit: (src) => committed.push(src),
    errorMessage: (r) => `err:${r}`,
    rollbackMedia: async (created) => { deleted.push(created); },
  });
  assert.deepEqual(committed, [ownedReceipt.src]);
  assert.deepEqual(deleted, []);
}

// 2. Clip deleted mid-render: rolls back freshly created owned upload.
{
  const state = makeState();
  const clip = state.items[0]!;
  const afterDelete: TimelineState = { ...state, items: [] };
  const deleted: Array<{ src: string; rollbackToken: string }> = [];
  await assert.rejects(
    commitAudioRenderOrRollback({
      type: 'setProcessedAudio',
      before: clip,
      liveState: afterDelete,
      receipt: ownedReceipt,
      commit: () => { throw new Error('must not commit'); },
      errorMessage: (r) => `err:${r}`,
      rollbackMedia: async (created) => { deleted.push(created); },
    }),
    /err:deleted/,
  );
  assert.deepEqual(deleted, [{ src: ownedReceipt.src, rollbackToken: 'tok-1' }]);
}

// 3. Source or audio effects changed mid-render: rolls back owned upload.
{
  const state = makeState();
  const clip = state.items[0]!;
  const afterEffectChange: TimelineState = {
    ...state,
    items: state.items.map((it) => it.id === clip.id ? { ...it, processedAudioSrc: '/media/uploads/other.wav' } : it),
  };
  const deleted: Array<{ src: string; rollbackToken: string }> = [];
  await assert.rejects(
    commitAudioRenderOrRollback({
      type: 'setNormalizedAudio',
      before: clip,
      liveState: afterEffectChange,
      receipt: ownedReceipt,
      commit: () => { throw new Error('must not commit'); },
      errorMessage: (r) => `err:${r}`,
      rollbackMedia: async (created) => { deleted.push(created); },
    }),
    /err:stale/,
  );
  assert.deepEqual(deleted, [{ src: ownedReceipt.src, rollbackToken: 'tok-1' }]);

  const afterSrcChange: TimelineState = {
    ...state,
    items: state.items.map((it) => it.id === clip.id ? { ...it, src: '/media/uploads/relinked.mp4' } : it),
  };
  assert.deepEqual(
    evaluateAudioRenderCommit('setProcessedAudio', clip, afterSrcChange, ownedReceipt),
    { ok: false, reason: 'stale', rollback: true },
  );

  // Voice isolation finishing mid-VST3-render rejects stale VST3 and rolls back its upload.
  const afterVoiceIsolation: TimelineState = {
    ...state,
    items: state.items.map((it) => it.id === clip.id
      ? { ...it, denoisedSrc: '/media/uploads/isolated.wav', denoiseStrength: 75 }
      : it),
  };
  const voiceRollback: Array<{ src: string; rollbackToken: string }> = [];
  await assert.rejects(
    commitAudioRenderOrRollback({
      type: 'setProcessedAudio',
      before: clip,
      liveState: afterVoiceIsolation,
      receipt: ownedReceipt,
      commit: () => { throw new Error('must not commit'); },
      errorMessage: (r) => `err:${r}`,
      rollbackMedia: async (created) => { voiceRollback.push(created); },
    }),
    /err:stale/,
  );
  assert.deepEqual(voiceRollback, [{ src: ownedReceipt.src, rollbackToken: 'tok-1' }]);

  // Overlapping VST3 apply finishing mid-render rejects older VST3 and rolls back its upload.
  const afterOtherVst3: TimelineState = {
    ...state,
    items: state.items.map((it) => it.id === clip.id ? { ...it, processedAudioSrc: '/media/uploads/newer-vst3.wav' } : it),
  };
  const vst3Rollback: Array<{ src: string; rollbackToken: string }> = [];
  await assert.rejects(
    commitAudioRenderOrRollback({
      type: 'setProcessedAudio',
      before: clip,
      liveState: afterOtherVst3,
      receipt: ownedReceipt,
      commit: () => { throw new Error('must not commit'); },
      errorMessage: (r) => `err:${r}`,
      rollbackMedia: async (created) => { vst3Rollback.push(created); },
    }),
    /err:stale/,
  );
  assert.deepEqual(vst3Rollback, [{ src: ownedReceipt.src, rollbackToken: 'tok-1' }]);

  // Normalization finishing mid-VST3-render marks older VST3 stale.
  const afterNormalize: TimelineState = {
    ...state,
    items: state.items.map((it) => it.id === clip.id ? { ...it, normalizedAudioSrc: '/media/uploads/norm.wav' } : it),
  };
  assert.deepEqual(
    evaluateAudioRenderCommit('setProcessedAudio', clip, afterNormalize, ownedReceipt),
    { ok: false, reason: 'stale', rollback: true },
  );
}

// 3b. A background refresh of normalization that was already on lands mid-render: the effect still commits.
{
  const state = makeState();
  const withAudio = (patch: Partial<TimelineState['items'][number]>): TimelineState => ({
    ...state, items: state.items.map((it, index) => index === 0 ? { ...it, ...patch } : it),
  });
  const refreshed = withAudio({ normalizedAudioSrc: '/media/uploads/refreshed.m4a' });
  for (const before of [withAudio({ normalizeAudioPending: true }), withAudio({ normalizedAudioSrc: '/media/uploads/parent.m4a' })]) {
    const committed: Array<string | undefined> = [];
    await commitAudioRenderOrRollback({
      type: 'setProcessedAudio',
      before: before.items[0]!,
      liveState: refreshed,
      receipt: ownedReceipt,
      commit: (src) => committed.push(src),
      errorMessage: (r) => `err:${r}`,
      rollbackMedia: async () => { throw new Error('must not delete the finished effect'); },
    });
    assert.deepEqual(committed, [ownedReceipt.src]);
  }
}

// 4. Track locked mid-render (reducer no-op): rolls back owned upload and throws.
{
  const state = makeState();
  const clip = state.items[0]!;
  const lockedState: TimelineState = {
    ...state,
    tracks: {
      ...state.tracks,
      [clip.track]: { ...state.tracks?.[clip.track], locked: true },
    },
  };
  const deleted: Array<{ src: string; rollbackToken: string }> = [];
  await assert.rejects(
    commitAudioRenderOrRollback({
      type: 'setProcessedAudio',
      before: clip,
      liveState: lockedState,
      receipt: ownedReceipt,
      commit: () => { throw new Error('must not commit'); },
      errorMessage: (r) => `err:${r}`,
      rollbackMedia: async (created) => { deleted.push(created); },
    }),
    /err:rejected/,
  );
  assert.deepEqual(deleted, [{ src: ownedReceipt.src, rollbackToken: 'tok-1' }]);
}

// 5. Missing rollbackToken or created: false never issues a delete.
{
  const state = makeState();
  const clip = state.items[0]!;
  const afterDelete: TimelineState = { ...state, items: [] };
  const deleted: Array<{ src: string; rollbackToken: string }> = [];
  const noToken: AudioRenderReceipt = { src: '/media/uploads/no-token.wav', created: true };
  const reused: AudioRenderReceipt = { src: '/media/uploads/existing.wav', rollbackToken: 'tok-2', created: false };

  assert.equal(canRollbackAudioRender(noToken), false);
  assert.equal(canRollbackAudioRender(reused), false);
  assert.equal(canRollbackAudioRender(undefined), false);

  for (const receipt of [noToken, reused, undefined]) {
    await assert.rejects(
      commitAudioRenderOrRollback({
        type: 'setNormalizedAudio',
        before: clip,
        liveState: afterDelete,
        receipt,
        commit: () => { throw new Error('must not commit'); },
        errorMessage: (r) => `err:${r}`,
        rollbackMedia: async (created) => { deleted.push(created); },
      }),
      /err:deleted/,
    );
  }
  assert.deepEqual(deleted, []);
}

// 6. Rollback failure is swallowed/logged and never masks the original error.
{
  const state = makeState();
  const clip = state.items[0]!;
  const afterDelete: TimelineState = { ...state, items: [] };
  const logged: unknown[] = [];
  await assert.rejects(
    commitAudioRenderOrRollback({
      type: 'setNormalizedAudio',
      before: clip,
      liveState: afterDelete,
      receipt: ownedReceipt,
      commit: () => { throw new Error('must not commit'); },
      errorMessage: () => 'Clip changed. Try again.',
      rollbackMedia: async () => { throw new Error('network down'); },
      onRollbackError: (err) => logged.push(err),
    }),
    /Clip changed\. Try again\./,
  );
  assert.equal(logged.length, 1);
  assert.match(String(logged[0]), /network down/);
}

// 7. renderVst3 uses PUT /upload?name=vst3.wav&ifAbsent=1 and captures ownership receipt.
{
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string | undefined }> = [];
  try {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, method: init?.method });
      if (url === '/api/vst3-input') return new Response(new Uint8Array([1, 2, 3]));
      return Response.json({ path: '/media/uploads/vst3-new.wav', created: true, rollbackToken: 'tok-vst3' });
    };
    const host = {
      platform: 'win32',
      listVst3Effects: async () => [],
      processVst3Effect: async () => new Uint8Array([4, 5, 6]),
    } as unknown as NonNullable<Window['openChatCutDesktop']>;
    const receipt = await renderVst3(host, '/media/uploads/in.wav', 'fx-1', { gain: 0.5 });
    assert.deepEqual(receipt, { src: '/media/uploads/vst3-new.wav', rollbackToken: 'tok-vst3', created: true });
    assert.deepEqual(requests[1], { url: '/upload?name=vst3.wav&ifAbsent=1', method: 'PUT' });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 8. deleteImportedServerMedia surfaces HTTP 200 { ownershipMatched: false } without tokenless fallback.
{
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string | undefined }> = [];
  try {
    globalThis.fetch = async (input, init) => {
      requests.push({ url: String(input), method: init?.method });
      return Response.json({ ok: true, removed: 0, ownershipMatched: false });
    };
    await assert.rejects(
      deleteImportedServerMedia({ src: '/media/uploads/owned.wav', rollbackToken: 'tok-wrong' }),
      /ownership mismatch/i,
    );
    assert.deepEqual(requests, [
      { url: '/upload?name=owned.wav&rollbackToken=tok-wrong', method: 'DELETE' },
    ]);

    globalThis.fetch = async () => Response.json({ ok: true, removed: 1, ownershipMatched: true });
    await deleteImportedServerMedia({ src: '/media/uploads/owned.wav', rollbackToken: 'tok-right' });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log('renderRollback.verify: ok');
