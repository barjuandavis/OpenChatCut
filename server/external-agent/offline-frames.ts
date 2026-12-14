import type { AgentContext } from '../../src/agent/context.js';
import {
  execFramesToolWithOptions,
  renderStillBudgetMs,
  type FramesToolExecutionOptions,
} from '../../src/agent/tools/frames-tool.js';

type Args = Record<string, unknown>;

async function defaultRenderStills(
  input: Parameters<NonNullable<FramesToolExecutionOptions['renderStills']>>[0],
) {
  const { renderTimelineStillsWithGrid } = await import('../plugins/export-render-routes.ts');
  return renderTimelineStillsWithGrid({
    state: input.state,
    project: input.project,
    timelineId: input.timelineId,
    frames: input.frames,
    grid: input.grid,
    fps: input.fps,
    signal: AbortSignal.timeout(renderStillBudgetMs(input.frames.length)),
  });
}

async function defaultExtractAssetFrames(
  body: Parameters<NonNullable<FramesToolExecutionOptions['extractAssetFrames']>>[0],
) {
  const { extractFramesContactSheet } = await import('../plugins/extract-frames.ts');
  try {
    return await extractFramesContactSheet(body);
  } catch {
    // Match the HTTP route fallback: if ffmpeg extraction fails, fall back to Remotion.
    return null;
  }
}

/** Execute view_timeline_frames / view_asset_frames in headless offline MCP sessions. */
export async function executeOfflineFramesTool(
  name: string,
  args: Args,
  ctx: AgentContext,
  overrides?: Partial<FramesToolExecutionOptions>,
): Promise<unknown> {
  return execFramesToolWithOptions(name, args, ctx, {
    renderStills: overrides?.renderStills ?? defaultRenderStills,
    extractAssetFrames: overrides?.extractAssetFrames ?? defaultExtractAssetFrames,
    skipVisionBypass: true,
  });
}
