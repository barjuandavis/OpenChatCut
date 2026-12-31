import { localized } from '../ui-locale.ts';
import { dirname, join } from 'node:path';
import { mkdir, rename, unlink } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import {
  resolveH264RenderOptions,
  resolveH264TargetBitrate,
  resolveWorkingH264Encoders,
  type H264EncoderOutcome,
} from '../media-acceleration.ts';
import { ensureRemotionBinaries } from '../../desktop/remotion-binaries.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { timePerfSpan } from '../perf-store.ts';
import type { PerfMetaRecord } from '../../shared/perf-profiler.ts';
import {
  createExportFailure,
  exportFailureFrom,
  ExportFailureError,
  type ExportCleanupStatus,
  type ExportFailureStage,
} from '../../src/export/exportFailure.ts';
import { isMp4VideoCodec, type Mp4VideoCodec, type VideoEncoderId } from '../../src/export/videoEncoders.ts';
import type { ExportPlan } from './export-plan.ts';
import { planFfmpegFastExport } from './export-ffmpeg-plan.ts';
import { runFfmpegFastExport } from './export-ffmpeg-runner.ts';
import {
  createRenderProgress,
  exportOutputSize,
  finalH264EncoderOutcome,
  retimeFps,
} from './export-runtime.ts';
import type { UpdateGenerationJob } from './generation-jobs.ts';

// @ts-expect-error — plain .mjs render pipeline has no .d.ts
import * as remotionRender from '../../remotion/render.mjs';
// @ts-expect-error — same: plain .mjs
import { resolveServerVideoDecoder } from '../../remotion/video-decoder.mjs';

export const {
  currentRenderConcurrency,
  disposeSharedStillBrowser,
  remotionHardwareFfmpegPath,
  renderTimeline,
  renderTimelineStills,
  renderClip,
  setUploadsDirProvider,
} = remotionRender;

export async function cleanupExportOutputs(paths: Array<string | null>): Promise<ExportCleanupStatus> {
  let cleanupStatus: ExportCleanupStatus = 'succeeded';
  await Promise.all(paths.filter((path): path is string => path !== null).map(async (path) => {
    try {
      await unlink(path);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) cleanupStatus = 'failed';
    }
  }));
  return cleanupStatus;
}

let devHardwareBinariesPromise: Promise<void> | null = null;

/**
 * In packaged Windows builds, `preparePackagedRuntime` sets CC_REMOTION_HARDWARE_BINARIES_DIR
 * to a mirror with `ffmpeg-static` (which includes AMD AMF / NVENC / QSV). In dev or standalone
 * server mode that env var is unset, causing Remotion to probe its stock compositor ffmpeg
 * (which lacks AMF) and silently fall back to software libx264. Lazily prepare the mirror once.
 */
async function ensureDevWindowsHardwareBinaries(): Promise<void> {
  if (process.platform !== 'win32' || process.env.CC_REMOTION_HARDWARE_BINARIES_DIR) return;
  if (!devHardwareBinariesPromise) {
    devHardwareBinariesPromise = ensureRemotionBinaries({
      userDataPath: join(tmpdir(), 'openchatcut-remotion-hw'),
      version: 'dev',
    }).then((binaries) => {
      if (!process.env.CC_REMOTION_HARDWARE_BINARIES_DIR) {
        process.env.CC_REMOTION_HARDWARE_BINARIES_DIR = binaries.hardware;
      }
    }).catch((error) => {
      devHardwareBinariesPromise = null;
      console.warn('[export] failed to prepare Windows hardware FFmpeg mirror:', error instanceof Error ? error.message : String(error));
    });
  }
  await devHardwareBinariesPromise;
}

export async function h264RenderOptions(
  codec: string,
  preferredEncoder?: VideoEncoderId,
): Promise<Partial<Awaited<ReturnType<typeof resolveH264RenderOptions>>>> {
  if (!isMp4VideoCodec(codec)) return {};
  await ensureDevWindowsHardwareBinaries();
  return resolveH264RenderOptions(ffmpegBin(), remotionHardwareFfmpegPath(), process.platform, preferredEncoder, codec);
}

/**
 * Plain cuts-and-overlays timelines go straight through FFmpeg, with the browser drawing only the
 * graphics on top, already at the final frame rate. Null means "use Remotion": not eligible, switched
 * off, or failed on the way.
 */
async function renderFastExport(
  plan: ExportPlan,
  filepath: string,
  update: UpdateGenerationJob,
  meta: PerfMetaRecord,
  signal?: AbortSignal,
  jobMeta: PerfMetaRecord = {},
): Promise<H264EncoderOutcome | null> {
  if (process.env.OPENCHATCUT_DISABLE_FFMPEG_FAST_EXPORT === '1') return null;
  const fast = planFfmpegFastExport(plan);
  if (!fast.eligible) {
    console.info(`[export] fast FFmpeg export not used: ${fast.reason}`);
    return null;
  }
  jobMeta.route = 'ffmpeg-fastpath';
  const fastMeta: PerfMetaRecord = { ...meta, engine: 'ffmpeg-fast', segments: fast.segments.length, overlayFrames: fast.overlayFrames.length };
  try {
    return await timePerfSpan({ cat: 'export', op: 'export.render', minMs: 0, meta: fastMeta }, async () => {
      const { h264Profile } = await h264RenderOptions(plan.media.codec, plan.encoder);
      jobMeta.encoder = fastMeta.encoder = h264Profile?.id ?? 'libx264';
      const outcome = await runFfmpegFastExport({
        plan: fast,
        state: plan.state,
        output: filepath,
        encoder: h264Profile!.id,
        videoBitrate: plan.videoBitrate,
        onProgress: createRenderProgress(update, plan.totalFrames, 90),
        signal,
      });
      fastMeta.encoder = outcome.encoder.id;
      return outcome;
    });
  } catch (error) {
    signal?.throwIfAborted();
    console.warn('[export] fast FFmpeg export failed, rendering with Remotion instead:', error instanceof Error ? error.message : String(error));
    return null;
  }
}

export async function renderExportPlan(
  plan: ExportPlan,
  filepath: string,
  update: UpdateGenerationJob,
  signal?: AbortSignal,
  /** Profiler details of the whole export; receives the route and encoder as they are chosen. */
  jobMeta: PerfMetaRecord = {},
): Promise<H264EncoderOutcome | undefined> {
  signal?.throwIfAborted();
  const retimed = plan.retimeFps ? `${filepath}.retimed.${plan.media.ext}` : null;
  let failureStage: ExportFailureStage = 'render';
  const perfSpan = (op: string) => ({
    cat: 'export', op, minMs: 0, meta: {
      renderId: jobMeta.renderId ?? null, codec: plan.media.codec, frames: plan.totalFrames, scale: plan.scale ?? null,
    },
  });
  try {
    update({ phase: 'preparing', progress: 4, processedFrames: 0, totalFrames: plan.totalFrames });
    await mkdir(dirname(filepath), { recursive: true });
    signal?.throwIfAborted();
    update({ phase: 'rendering', progress: 8 });
    const concurrency = currentRenderConcurrency();
    const renderMeta: PerfMetaRecord = {
      ...perfSpan('export.render').meta,
      concurrency,
      encoder: plan.encoder ?? null,
      decoder: resolveServerVideoDecoder(),
      retimeFps: plan.retimeFps ?? null,
      freeMemMB: Math.round(freemem() / 1e6),
    };
    const fastOutcome = await renderFastExport(plan, filepath, update, renderMeta, signal, jobMeta);
    signal?.throwIfAborted();
    if (fastOutcome) {
      update({ phase: 'finalizing', progress: 99, processedFrames: plan.totalFrames });
      return fastOutcome;
    }
    jobMeta.route = 'remotion';
    const rendered = await timePerfSpan({ ...perfSpan('export.render'), meta: renderMeta }, async () => {
      const h264Options = await h264RenderOptions(plan.media.codec, plan.encoder);
      // Refined as it becomes known: the attempted encoder, then the one that finished.
      if (h264Options.h264Profile) jobMeta.encoder = renderMeta.encoder = h264Options.h264Profile.id;
      const result = await renderTimeline({
        state: plan.state,
        project: plan.project,
        timelineId: plan.timelineId,
        outputLocation: filepath,
        codec: plan.media.codec,
        frameRange: plan.frameRange,
        scale: plan.scale,
        videoBitrate: plan.videoBitrate,
        ...h264Options,
        concurrency,
        onProgress: createRenderProgress(update, plan.totalFrames, plan.retimeFps ? 84 : 90),
        signal,
      }) as Partial<H264EncoderOutcome>;
      if (result.encoder) renderMeta.encoder = result.encoder.id;
      return result;
    });
    signal?.throwIfAborted();
    let outcome = rendered.encoder ? { encoder: rendered.encoder, ...(rendered.encoderFallbackReason ? { encoderFallbackReason: rendered.encoderFallbackReason } : {}) } : undefined;
    if (retimed && plan.retimeFps) {
      failureStage = 'encode';
      update({ phase: 'finalizing', progress: 93, processedFrames: plan.totalFrames });
      const outputSize = exportOutputSize(plan.state, plan.scale);
      const targetFps = plan.retimeFps;
      outcome = finalH264EncoderOutcome(outcome, await timePerfSpan(perfSpan('export.retime'), () => retimeFps(
        filepath,
        retimed,
        targetFps,
        plan.media.codec as Mp4VideoCodec | 'vp8',
        plan.videoBitrate ?? resolveH264TargetBitrate({ ...outputSize, fps: targetFps }),
        outputSize,
        signal,
        plan.encoder,
      )));
      signal?.throwIfAborted();
      await unlink(filepath).catch(() => {});
      await rename(retimed, filepath);
      signal?.throwIfAborted();
    }
    update({ phase: 'finalizing', progress: 99, processedFrames: plan.totalFrames });
    return outcome;
  } catch (error) {
    const cleanupStatus = await cleanupExportOutputs([filepath, retimed]);
    const existing = exportFailureFrom(error);
    if (existing) {
      throw new ExportFailureError({ ...existing, cleanupStatus, targetPath: filepath });
    }
    const aborted = signal?.aborted === true;
    const timedOut = error instanceof Error && /(?:timed?\s*out|timeout)/i.test(error.message);
    const message = error instanceof Error ? error.message : String(error);
    const oom = /(?:out of memory|heap|insufficient memory|memory)/i.test(message);
    throw new ExportFailureError(createExportFailure({
      stage: aborted ? 'cancel' : timedOut ? 'timeout' : failureStage,
      code: aborted ? 'export_cancelled' : timedOut ? 'export_timeout'
        : failureStage === 'encode' ? 'export_encode_failed' : 'export_render_failed',
      retryable: !aborted && !oom,
      cleanupStatus,
      targetPath: filepath,
      message: oom
        ? localized({ en: 'Export ran out of memory. Close other apps, shorten the export range, or lower the resolution and try again. If it still fails, restart the app.', zh: '导出时内存不足。请关闭其他程序、缩短导出范围或降低分辨率后重试；若仍失败，重启应用后再试。' })
        : message,
    }));
  }
}

export async function exportCapabilities() {
  await ensureDevWindowsHardwareBinaries();
  const rendererFfmpeg = remotionHardwareFfmpegPath();
  const encodersFor = (codec: Mp4VideoCodec) => (
    resolveWorkingH264Encoders(ffmpegBin(), rendererFfmpeg, process.platform, codec)
  );
  const [{ h264Profile }, h264Encoders, h265Encoders, av1Encoders] = await Promise.all([
    resolveH264RenderOptions(ffmpegBin(), rendererFfmpeg),
    encodersFor('h264'),
    encodersFor('h265'),
    encodersFor('av1'),
  ]);
  return { h264: h264Profile, h264Encoders, h265Encoders, av1Encoders, renderConcurrency: currentRenderConcurrency() };
}
