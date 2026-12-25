import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { TimelineState } from '../editor/types';
import { requestPreviewProxy, usePreviewTimelineState } from './previewMedia';
import { setPreviewSourceMode } from './qualityPolicy';

const source = '/media/uploads/preview-force-check.mp4';
let calls = 0;
globalThis.fetch = async () => {
  calls++;
  return Response.json({
    source: { src: source, durationMs: 1_000, width: 640, height: 360, codec: 'h264', longGop: false },
    proxy: calls === 1
      ? { status: 'not-needed', reason: 'source-compatible' }
      : { status: 'ready', reason: 'forced', previewSrc: '/api/preview-proxy-file?src=check' },
  });
};

await requestPreviewProxy(source);
await requestPreviewProxy(source, true);
await requestPreviewProxy(source, true);
assert.equal(calls, 2, 'forced proxy generation is retried once and cached after it is ready');

// Timeline edits must not cancel a proxy that is still being generated.
{
  const started: string[] = [];
  const aborted: string[] = [];
  globalThis.fetch = (input, init) => new Promise((_resolve, reject) => {
    const src = new URL(String(input), 'http://localhost').searchParams.get('src')!;
    started.push(src);
    init?.signal?.addEventListener('abort', () => {
      aborted.push(src);
      reject(new DOMException('aborted', 'AbortError'));
    });
  });
  // The probe component renders nothing, so React only needs a container to listen on.
  const noop = () => undefined;
  const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop };
  const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc, addEventListener: noop, removeEventListener: noop };
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: globalThis,
    document: doc,
    HTMLIFrameElement: class {},
  });
  const timeline = (...names: string[]) => ({
    items: names.map((name) => ({ id: name, kind: 'video', src: `/media/uploads/${name}.mp4` })),
  }) as unknown as TimelineState;
  const Probe = ({ state }: { state: TimelineState }) => { usePreviewTimelineState(state); return null; };
  const root = createRoot(container as unknown as HTMLElement);
  const render = (state: TimelineState) => act(async () => { root.render(createElement(Probe, { state })); });
  const url = (name: string) => `/media/uploads/${name}.mp4`;

  setPreviewSourceMode('proxy');
  await render(timeline('a'));
  assert.deepEqual(started, [url('a')]);
  await render(timeline('a'));
  await render(timeline('a', 'a'));
  assert.deepEqual([started, aborted], [[url('a')], []], 'an edit that keeps the sources leaves the build alone');
  await render(timeline('a', 'b'));
  assert.deepEqual([started, aborted], [[url('a'), url('b')], []], 'adding a clip does not cancel the running build');
  await render(timeline('b'));
  assert.deepEqual(aborted, [url('a')], 'removing a clip cancels only its own build');
  await act(async () => { root.unmount(); });
  assert.deepEqual(aborted, [url('a'), url('b')], 'closing the timeline cancels the rest');
}

console.log('previewMedia.verify: ok');
