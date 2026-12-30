import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TimelineItem, TimelineState } from '../../src/editor/types.ts';
// @ts-expect-error — plain .mjs render pipeline has no .d.ts
import { renderTimelineStills } from '../../remotion/render.mjs';
// @ts-expect-error — same: plain .mjs
import { renderTransparentFrames } from '../../remotion/render-overlays.mjs';

/** renderTimelineStills renders at most this many frames per call. */
const BATCH = 16;

export type RenderFastStills = (
  state: TimelineState, stills: readonly TimelineItem[], scale: number, directory: string, signal?: AbortSignal,
) => Promise<string[]>;

/** A timeline that shows nothing but these clips, on the canvas of the exported one. */
const isolated = (state: TimelineState, items: TimelineItem[]): TimelineState => ({
  fps: state.fps, width: state.width, height: state.height, fit: state.fit, assets: state.assets,
  // The planner already left out the graphics that go away with the captions.
  captionsHidden: false,
  items, trackOrder: ['V1'], tracks: { V1: { kind: 'video' } }, selectedId: null,
});

/**
 * Draw each static text or image clip once, as a full-canvas transparent PNG at output size.
 * Remotion does the drawing, so fonts, strokes, shadows, fit and crop are the export's own.
 * One synthetic timeline shows still n on frame n, which costs one composition for the whole batch.
 */
export const renderFastStills: RenderFastStills = async (state, stills, scale, directory, signal) => {
  const files: string[] = [];
  for (let offset = 0; offset < stills.length; offset += BATCH) {
    const items = stills.slice(offset, offset + BATCH).map((item, index) => ({ ...item, startFrame: index }));
    const frames: Array<{ base64: string }> = await renderTimelineStills({
      state: isolated(state, items),
      frames: items.map((item) => item.startFrame),
      pngScale: scale,
      signal,
    });
    for (const { base64 } of frames) {
      const file = join(directory, `still-${files.length}.png`);
      await writeFile(file, Buffer.from(base64, 'base64'));
      files.push(file);
    }
  }
  return files;
};

/**
 * Draw the needed frames of the moving graphics, laid end to end on one synthetic timeline by the
 * planner, as full-canvas transparent PNGs. Returns the printf-style path of the sequence.
 */
export async function renderFastOverlays(
  state: TimelineState, overlays: TimelineItem[], frames: readonly number[], scale: number, directory: string,
  onFrame: () => void, signal: AbortSignal,
): Promise<string> {
  const outputDir = join(directory, 'overlays');
  await mkdir(outputDir);
  return renderTransparentFrames({ state: isolated(state, overlays), frames, outputDir, scale, onFrame, signal });
}
