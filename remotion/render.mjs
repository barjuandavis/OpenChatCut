// Shared server-side render pipeline: bundle → selectComposition → renderMedia.
// Used by the server export endpoint and Electron packaging.
// Headless Lambda-style render: templates are compiled
// at render time in headless Chrome exactly as the Player does, so audio muxes
// natively and no template porting is needed.
import { makeCancelSignal, RenderInternals, selectComposition, renderMedia, renderStill } from '@remotion/renderer';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  codecFfmpegOverride,
  h264FfmpegOverride,
  remotionHardwareAcceleration,
  resolveH264VideoBitrate,
  resolveMediaCacheSizeInBytes,
  resolveOffthreadVideoCacheSizeInBytes,
  resolveOffthreadVideoThreads,
  resolveRenderConcurrency,
  withEncoderProfileFallback,
  h264HardwareSupportsDimensions,
  HARDWARE_FRAME_LIMITS,
} from './performance.mjs';
import { compensateAacEncoderDelay, remotionFfRunner, rendersRemotionAacTrack } from './aac-encoder-delay.mjs';
import { renderDirectHardware } from './direct-hardware.mjs';
import { openBrowserOffThread } from './open-browser.mjs';
import { assertMaterializedRenderSnapshot, normalizeH264Profile } from './render-contract.mjs';
import { prepareRenderInputProps } from './render-props.mjs';
import { resolveRenderTimeout } from './render-timeout.mjs';
import { getServeUrl } from './serve-bundle.mjs';
import {
  abortSharedStillBrowserIfSoleLease,
  acquireSharedStillBrowser,
  disposeSharedStillBrowser,
  releaseSharedStillBrowser,
} from './still-browser-pool.mjs';
import { resolveServerVideoDecoder } from './video-decoder.mjs';

export { prebuildServeBundle, setUploadsDirProvider } from './serve-bundle.mjs';
export { disposeSharedStillBrowser };

export { assertMaterializedRenderSnapshot } from './render-contract.mjs';

export const COMPOSITION_ID = 'timeline';
export const renderTimeoutInMilliseconds = () => resolveRenderTimeout();

/** Renderer GL backend. Default angle (Metal on macOS, D3D on Windows);
 *  Linux prefers angle-egl (works without X11). CC_RENDER_GL overrides for
 *  diagnosis or GPU-less machines ('swangle' forces software). */
const RENDER_GL_OVERRIDES = new Set(['angle', 'angle-egl', 'egl', 'vulkan', 'swangle', 'null']);
export function resolveRenderGlBackend() {
  const override = process.env.CC_RENDER_GL;
  if (override && RENDER_GL_OVERRIDES.has(override)) return override;
  return process.platform === 'linux' ? 'angle-egl' : 'angle';
}
export const browserExecutable = () => process.env.CC_BROWSER_EXECUTABLE || undefined;
export const binariesDirectory = () => process.env.CC_REMOTION_BINARIES_DIR || null;
// The direct hardware attempt needs an ffmpeg with the platform's hardware encoders. The
// packaged Windows app mirrors one with the static build swapped in; elsewhere it is the
// ordinary directory. Nothing else may render from it: the static build has no libfdk_aac,
// so Remotion's own AAC encode fails there (issue #223).
const hardwareBinariesDirectory = () => process.env.CC_REMOTION_HARDWARE_BINARIES_DIR || binariesDirectory();

/** Every server render tells the composition which decoder feeds its video
 *  frames (see video-decoder.mjs); the Player and browser export never set it. */
export function serverInputProps(props) {
  return prepareRenderInputProps({ ...props, serverVideoDecoder: resolveServerVideoDecoder() });
}

export function currentRenderConcurrency() {
  return resolveRenderConcurrency();
}

/** The ffmpeg the direct hardware attempt renders with, for the H.264 encoder probe. */
export function remotionHardwareFfmpegPath() {
  return RenderInternals.getExecutablePath({
    type: 'ffmpeg',
    indent: false,
    logLevel: 'error',
    binariesDirectory: hardwareBinariesDirectory(),
  });
}

const offthreadVideoThreads = () => resolveOffthreadVideoThreads();
const offthreadVideoCacheSizeInBytes = () => resolveOffthreadVideoCacheSizeInBytes();
const mediaCacheSizeInBytes = (concurrency = currentRenderConcurrency()) =>
  resolveMediaCacheSizeInBytes({ concurrency });
export function remotionCancelSignal(signal) {
  if (!signal) return undefined;
  const cancellation = makeCancelSignal();
  if (signal.aborted) cancellation.cancel();
  else signal.addEventListener('abort', cancellation.cancel, { once: true });
  return cancellation.cancelSignal;
}
/**
 * Own one browser across composition selection and the render which consumes it.
 * Closing that browser is the supported cancellation boundary for selectComposition.
 */
export async function withAbortableCompositionSelection({
  signal,
  selectionOptions,
  run,
  openBrowserImpl = openBrowserOffThread,
  selectCompositionImpl = selectComposition,
}) {
  signal?.throwIfAborted();
  // Lease read by the temp GC (server/storage-cache-gc.ts): Remotion scratch folders written
  // since this file are in use, however long the render takes.
  const lease = path.join(tmpdir(), `occ-render-${process.pid}-${randomUUID()}`);
  await writeFile(lease, '');
  const releaseLease = () => rm(lease, { force: true }).catch(() => undefined);
  const browser = await openBrowserImpl('chrome', {
    browserExecutable: browserExecutable(),
    chromiumOptions: { gl: resolveRenderGlBackend() },
  }).catch(async (error) => {
    await releaseLease();
    throw error;
  });
  let closePromise;
  const closeBrowser = () => closePromise ??= Promise.resolve(browser.close({ silent: true })).catch(() => undefined);
  const onAbort = () => { void closeBrowser(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    const composition = await selectCompositionImpl({
      ...selectionOptions,
      puppeteerInstance: browser,
    });
    signal?.throwIfAborted();
    return await run(composition, browser);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await closeBrowser();
    await releaseLease();
  }
}

/** renderMedia, then restore the AAC encoder delay its ADTS audio track dropped (see aac-encoder-delay.mjs). */
async function renderMediaWithAlignedAudio(options, abortSignal) {
  const result = await renderMedia(options);
  if (rendersRemotionAacTrack(options)) {
    await compensateAacEncoderDelay({
      file: options.outputLocation,
      run: remotionFfRunner({ binariesDirectory: options.binariesDirectory ?? binariesDirectory(), signal: abortSignal }),
    });
  }
  return result;
}

function directHardwareRenderer(directBinaries, hardwareOverride, abortSignal) {
  if (!directBinaries) return (attempt) => renderMediaWithAlignedAudio(attempt, abortSignal);
  // The hardware override marks the hardware attempt; the software retry drops it
  // but keeps binariesDirectory, which every attempt needs once the app ships as an asar.
  return (attempt) => attempt.ffmpegOverride === hardwareOverride
    ? renderDirectHardware({ render: renderMedia, options: attempt, binariesDirectory: directBinaries, signal: abortSignal })
    : renderMediaWithAlignedAudio(attempt, abortSignal);
}

/** Render with the selected probed engine, then make a truthful software retry. */
async function renderMediaOptimized(options) {
  const { abortSignal, h264Profile, vaapiDevice, concurrency = currentRenderConcurrency(), ...renderOptions } = options;
  const requestedProfile = normalizeH264Profile(renderOptions.codec, h264Profile);
  // The output frame, not the composition frame: `scale` is what turns a 1080p
  // timeline into a 4k render, and the encoder only ever sees the scaled size.
  const outputScale = renderOptions.scale ?? 1;
  const outputWidth = renderOptions.composition?.width * outputScale;
  const outputHeight = renderOptions.composition?.height * outputScale;
  // Hardware encoders take a limited range of frame sizes (H.264: up to 4096).
  // Discovering that mid-render costs the whole render and, with hardwareAcceleration 'required', surfaces
  // as an opaque failure rather than degrading — so rule it out up front and
  // render in software instead of not at all.
  const frameLimits = HARDWARE_FRAME_LIMITS[renderOptions.codec];
  const unfitForHardware = requestedProfile?.hardware
    && !h264HardwareSupportsDimensions(outputWidth, outputHeight, frameLimits);
  const softwareProfile = normalizeH264Profile(renderOptions.codec);
  const profile = unfitForHardware ? softwareProfile : requestedProfile;
  // Report the size Remotion actually encodes. The server renderer rounds
  // (mediaSettings.safeRenderPlan picks serverScale so the rounded result is
  // even), so ceiling here would name an odd frame the encoder never sees.
  const sizeFallbackReason = unfitForHardware
    ? `${requestedProfile.id}: frame ${Math.round(outputWidth)}x${Math.round(outputHeight)} is outside the hardware range of ${frameLimits.minWidth}x${frameLimits.minHeight} to ${frameLimits.max}`
    : null;
  if (sizeFallbackReason) {
    console.warn(`[render] ${sizeFallbackReason}; encoding with ${softwareProfile.label}`);
  }
  const hardwareAcceleration = remotionHardwareAcceleration(renderOptions.codec, { encoder: profile?.id });
  const customOverride = profile?.hardware && hardwareAcceleration === 'disable'
    ? h264FfmpegOverride(profile.id, { vaapiDevice })
    : undefined;
  const codecOverride = codecFfmpegOverride(renderOptions.codec);
  const attemptOverride = customOverride ?? codecOverride;
  const directBinaries = customOverride ? hardwareBinariesDirectory() : null;
  const automaticBitrate = profile?.hardware && !renderOptions.videoBitrate
    ? resolveH264VideoBitrate({
      width: renderOptions.composition.width,
      height: renderOptions.composition.height,
      fps: renderOptions.composition.fps,
      scale: renderOptions.scale ?? 1,
    })
    : null;
  const hardwareOptions = {
    ...renderOptions,
    concurrency,
    offthreadVideoThreads: offthreadVideoThreads(),
    offthreadVideoCacheSizeInBytes: offthreadVideoCacheSizeInBytes(),
    mediaCacheSizeInBytes: mediaCacheSizeInBytes(concurrency),
    hardwareAcceleration,
    ...(attemptOverride ? { ffmpegOverride: attemptOverride } : {}),
    // The packaged app cannot chmod or spawn the compositor inside app.asar, so every
    // attempt renders from the mirrored directory (CC_REMOTION_BINARIES_DIR); dev keeps null.
    // renderDirectHardware swaps in the hardware mirror for the direct hardware attempt.
    binariesDirectory: binariesDirectory(),
    ...(automaticBitrate ? { videoBitrate: automaticBitrate } : {}),
  };
  const render = directHardwareRenderer(directBinaries, customOverride, abortSignal);
  if (!profile) return { result: await render(hardwareOptions), encoder: undefined };
  if (sizeFallbackReason) {
    return {
      result: await render(hardwareOptions),
      encoder: profile,
      encoderFallbackReason: sizeFallbackReason,
    };
  }
  return withEncoderProfileFallback({
    render,
    hardwareOptions,
    softwareOptions: {
      ...hardwareOptions,
      hardwareAcceleration: 'disable',
      ffmpegOverride: codecOverride,
      ...(automaticBitrate ? { videoBitrate: null } : {}),
    },
    hardwareProfile: profile,
    softwareProfile,
    cleanup: async () => {
      if (renderOptions.outputLocation) {
        await rm(renderOptions.outputLocation, { force: true }).catch(() => {});
      }
    },
    onFallback: () => {
      console.warn(`[render] ${profile.label} failed; retrying ${renderOptions.codec} with software encoding`);
    },
  });
}

/**
 * Render a timeline state to video or audio at outputLocation.
 * @param {object} args
 * @param {import('../src/editor/types').TimelineState} args.state
 * @param {import('../src/editor/types').ProjectDoc} [args.project]
 * @param {string} [args.timelineId]
 * @param {string} args.outputLocation  absolute output path
 * @param {'h264'|'h265'|'av1'|'vp8'|'prores'|'mp3'|'wav'} [args.codec]
 * @param {[number, number]} [args.frameRange] inclusive Remotion frame range
 * @param {number} [args.videoBitrate] video bitrate in bits per second
 * @param {{id:string,label:string,hardware:boolean,transport:'server'}} [args.h264Profile]
 * @param {string} [args.vaapiDevice]
 * @param {number} [args.concurrency] headless render tabs; sized for this machine when omitted
 * @param {(progress: number) => void} [args.onProgress]  0..1
 * @param {AbortSignal} [args.signal]
 */
export async function renderTimeline({
  state,
  project,
  timelineId,
  outputLocation,
  onProgress,
  codec = 'h264',
  frameRange,
  scale,
  videoBitrate,
  h264Profile,
  vaapiDevice,
  concurrency,
  signal,
}) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.items)) {
    throw new Error('renderTimeline: a valid TimelineState (with items[]) is required');
  }
  if (!outputLocation) throw new Error('renderTimeline: outputLocation is required');
  signal?.throwIfAborted();
  assertMaterializedRenderSnapshot(state, 'renderTimeline');
  if (project) assertMaterializedRenderSnapshot(project, 'renderTimeline', timelineId);
  const cancelSignal = remotionCancelSignal(signal);

  const serveUrl = await getServeUrl();
  signal?.throwIfAborted();
  const inputProps = serverInputProps({ state, project, timelineId });
  // Full-timeline mezzanine: ProRes 422 HQ (not 4444 alpha — that is clip/MG only).
  const proresOptions = codec === 'prores'
    ? { proResProfile: 'hq', imageFormat: 'png' }
    : {};
  const rendered = await withAbortableCompositionSelection({
    signal,
    selectionOptions: {
      serveUrl,
      id: COMPOSITION_ID,
      inputProps,
      binariesDirectory: binariesDirectory(),
      browserExecutable: browserExecutable(),
      offthreadVideoCacheSizeInBytes: offthreadVideoCacheSizeInBytes(),
      mediaCacheSizeInBytes: mediaCacheSizeInBytes(1),
      timeoutInMilliseconds: renderTimeoutInMilliseconds(),
    },
    run: (composition, browser) => renderMediaOptimized({
      serveUrl,
      composition,
      codec,
      frameRange,
      inputProps,
      outputLocation,
      h264Profile,
      vaapiDevice,
      concurrency,
      scale: scale && Number.isFinite(scale) && scale > 0 ? scale : 1,
      videoBitrate: codec === 'prores'
        ? undefined
        : Number.isFinite(videoBitrate) && videoBitrate > 0
          ? `${Math.round(videoBitrate / 1000)}k`
          : undefined,
      ...proresOptions,
      chromiumOptions: { gl: resolveRenderGlBackend() },
      browserExecutable: browserExecutable(),
      puppeteerInstance: browser,
      onProgress: onProgress ? ({ progress }) => onProgress(progress) : undefined,
      cancelSignal,
      abortSignal: signal,
      timeoutInMilliseconds: renderTimeoutInMilliseconds(),
    }),
  });
  signal?.throwIfAborted();
  return {
    outputLocation,
    ...(rendered.encoder ? { encoder: rendered.encoder } : {}),
    ...(rendered.encoderFallbackReason
      ? { encoderFallbackReason: rendered.encoderFallbackReason }
      : {}),
  };
}

/**
 * Render a single-clip sub-timeline to a video, optionally with alpha over a
 * transparent background (export MG animation = ProRes 4444 alpha; convert to video =
 * bake to an alpha webm). `state` should be a one-item timeline (item at frame 0).
 * @param {object} args
 * @param {import('../src/editor/types').TimelineState} args.state
 * @param {string} args.outputLocation
 * @param {'prores'|'vp8'|'h264'} [args.codec]
 * @param {boolean} [args.transparent]  render over transparency + carry alpha
 */
export async function renderClip({
  state,
  outputLocation,
  codec = 'vp8',
  transparent = true,
  h264Profile,
  vaapiDevice,
  signal,
}) {
  if (!state || !Array.isArray(state.items) || !state.items.length) {
    throw new Error('renderClip: a single-item TimelineState is required');
  }
  if (!outputLocation) throw new Error('renderClip: outputLocation is required');
  signal?.throwIfAborted();
  assertMaterializedRenderSnapshot(state, 'renderClip');
  const cancelSignal = remotionCancelSignal(signal);
  const serveUrl = await getServeUrl();
  signal?.throwIfAborted();
  const inputProps = serverInputProps({ state, transparent });
  await withAbortableCompositionSelection({
    signal,
    selectionOptions: {
      serveUrl,
      id: COMPOSITION_ID,
      inputProps,
      binariesDirectory: binariesDirectory(),
      browserExecutable: browserExecutable(),
      offthreadVideoCacheSizeInBytes: offthreadVideoCacheSizeInBytes(),
      mediaCacheSizeInBytes: mediaCacheSizeInBytes(1),
      timeoutInMilliseconds: renderTimeoutInMilliseconds(),
    },
    run: (composition, browser) => renderMediaOptimized({
      serveUrl,
      composition,
      codec,
      inputProps,
      outputLocation,
      h264Profile,
      vaapiDevice,
      ...(transparent && codec === 'prores'
        ? { proResProfile: '4444', imageFormat: 'png', pixelFormat: 'yuva444p10le' }
        : {}),
      chromiumOptions: { gl: resolveRenderGlBackend() },
      browserExecutable: browserExecutable(),
      puppeteerInstance: browser,
      timeoutInMilliseconds: renderTimeoutInMilliseconds(),
      cancelSignal,
      abortSignal: signal,
    }),
  });
  signal?.throwIfAborted();
  return outputLocation;
}

/**
 * Render still frames of a timeline as small JPEGs (backs view_timeline_frames
 * — the agent "sees" its own draft edits). Returns [{frame, base64}].
 * @param {object} args
 * @param {import('../src/editor/types').TimelineState} args.state
 * @param {number[]} args.frames  frame numbers to render
 * @param {unknown} [args.puppeteerInstance] Reused headless browser (when rendering thumbnails in batches
 *   Every cold start of Chrome is too slow); the caller passes in openBrowser once and closes it after use.
 * @param {AbortSignal} [args.signal]
 * @param {number} [args.pngScale] render transparent PNGs at this scale instead of thumbnail JPEGs
 */
/** Cap stills per call (contact-sheet path further compresses into one image). */
const STILL_MAX_FRAMES = 16;

export async function renderTimelineStills({
  state,
  project,
  timelineId,
  frames,
  puppeteerInstance,
  signal,
  pngScale,
}) {
  if (!state || !Array.isArray(state.items)) throw new Error('renderTimelineStills: state.items required');
  if (!Array.isArray(frames) || !frames.length) throw new Error('renderTimelineStills: frames[] required');
  signal?.throwIfAborted();
  assertMaterializedRenderSnapshot(state, 'renderTimelineStills');
  if (project) assertMaterializedRenderSnapshot(project, 'renderTimelineStills', timelineId);
  const serveUrl = await getServeUrl();
  signal?.throwIfAborted();
  const inputProps = serverInputProps({ state, project, timelineId, ...(pngScale ? { transparent: true } : {}) });
  // Lease the shared still browser (30 s idle timeout) when caller doesn't pass one —
  // spawning and tearing down Chrome per poster/still request was the dominant cost.
  const pooledBrowser = !puppeteerInstance;
  const browser = puppeteerInstance ?? await acquireSharedStillBrowser({
    browserExecutable: browserExecutable(),
    gl: resolveRenderGlBackend(),
  });
  let discardOnRelease = false;
  const closeOnAbort = () => {
    if (pooledBrowser) {
      discardOnRelease = true;
      abortSharedStillBrowserIfSoleLease(browser);
    }
  };
  signal?.addEventListener('abort', closeOnAbort, { once: true });
  try {
    signal?.throwIfAborted();
    const composition = await selectComposition({
      serveUrl, id: COMPOSITION_ID, inputProps,
      puppeteerInstance: browser,
      browserExecutable: browserExecutable(),
      binariesDirectory: binariesDirectory(),
      offthreadVideoCacheSizeInBytes: offthreadVideoCacheSizeInBytes(),
      mediaCacheSizeInBytes: mediaCacheSizeInBytes(1),
      timeoutInMilliseconds: renderTimeoutInMilliseconds(),
    });
    signal?.throwIfAborted();
    const out = [];
    const list = frames.slice(0, STILL_MAX_FRAMES);
    for (const frame of list) {
      signal?.throwIfAborted();
      const f = Math.max(0, Math.min(composition.durationInFrames - 1, Math.round(frame)));
      const { buffer } = await renderStill({
        serveUrl, composition, inputProps, frame: f,
        ...(pngScale ? { imageFormat: 'png' } : { imageFormat: 'jpeg', jpegQuality: 72 }),
        // Slightly smaller cells when many frames → cheaper vision payload
        scale: pngScale ?? (list.length > 6 ? 480 : 640) / composition.width,
        chromiumOptions: { gl: resolveRenderGlBackend() },
        browserExecutable: browserExecutable(),
        binariesDirectory: binariesDirectory(),
        offthreadVideoThreads: offthreadVideoThreads(),
        offthreadVideoCacheSizeInBytes: offthreadVideoCacheSizeInBytes(),
        mediaCacheSizeInBytes: mediaCacheSizeInBytes(1),
        output: null,
        puppeteerInstance: browser,
        timeoutInMilliseconds: renderTimeoutInMilliseconds(),
      });
      signal?.throwIfAborted();
      out.push({ frame: f, base64: buffer.toString('base64') });
    }
    return out;
  } catch (error) {
    if (pooledBrowser) discardOnRelease = true;
    throw error;
  } finally {
    signal?.removeEventListener('abort', closeOnAbort);
    if (pooledBrowser) {
      releaseSharedStillBrowser(browser, { discard: discardOnRelease });
    }
  }
}
