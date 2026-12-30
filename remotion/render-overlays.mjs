// Transparent PNG frames on disk: the overlay half of the FFmpeg fast export.
import { renderFrames } from '@remotion/renderer';
import {
  assertMaterializedRenderSnapshot, binariesDirectory, browserExecutable, COMPOSITION_ID, currentRenderConcurrency,
  remotionCancelSignal, renderTimeoutInMilliseconds, resolveRenderGlBackend, serverInputProps,
  withAbortableCompositionSelection,
} from './render.mjs';
import { getServeUrl } from './serve-bundle.mjs';

/**
 * Render only `frames` of a timeline into `outputDir`, each file named after its own frame number.
 * @param {object} args
 * @param {import('../src/editor/types').TimelineState} args.state
 * @param {number[]} args.frames  ascending, unique frame numbers
 * @param {string} args.outputDir
 * @param {number} args.scale
 * @param {() => void} [args.onFrame]
 * @param {AbortSignal} [args.signal]
 * @returns {Promise<string>} printf-style path of the sequence, for FFmpeg's image2 demuxer
 */
export async function renderTransparentFrames({ state, frames, outputDir, scale, onFrame, signal }) {
  signal?.throwIfAborted();
  assertMaterializedRenderSnapshot(state, 'renderTransparentFrames');
  const serveUrl = await getServeUrl();
  signal?.throwIfAborted();
  const inputProps = serverInputProps({ state, transparent: true });
  const shared = {
    serveUrl,
    inputProps,
    binariesDirectory: binariesDirectory(),
    browserExecutable: browserExecutable(),
    timeoutInMilliseconds: renderTimeoutInMilliseconds(),
  };
  const { assetsInfo } = await withAbortableCompositionSelection({
    signal,
    selectionOptions: { ...shared, id: COMPOSITION_ID },
    run: (composition, browser) => renderFrames({
      ...shared,
      composition,
      frames,
      outputDir,
      scale,
      imageFormat: 'png',
      muted: true,
      concurrency: currentRenderConcurrency(),
      chromiumOptions: { gl: resolveRenderGlBackend() },
      puppeteerInstance: browser,
      onStart: () => undefined,
      onFrameUpdate: () => onFrame?.(),
      cancelSignal: remotionCancelSignal(signal),
    }),
  });
  signal?.throwIfAborted();
  return assetsInfo.imageSequenceName;
}
