// Runs a FastExportPlan: short FFmpeg encodes in parallel, one PCM mix, then a stream-copy join.
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { H264_HARDWARE_MAX_DIMENSION } from '../../src/export/mediaSettings.ts';
import type { TimelineState } from '../../src/editor/types.ts';
import {
  h264EncoderProfile, h264EncodingArgs, h264FilterChain, h264GlobalArgs, resolveH264TargetBitrate,
  type H264Encoder, type H264EncoderOutcome,
} from '../media-acceleration.ts';
import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { spawnMediaProcess } from '../media-process.ts';
import { transformRect, type FastAudioSpan, type FastExportPlan, type FastLayer, type FastVideoLayer } from './export-ffmpeg-plan.ts';
import { renderFastOverlays, renderFastStills, type RenderFastStills } from './export-ffmpeg-stills.ts';

/** Three keep the GPU encoder busy; measured on AMF, more gains nothing. */
const PARALLEL_ENCODES = 3;
/** Every input is a demuxer plus a decoder, all open at once inside one process. */
const MAX_CHUNK_INPUTS = 12;
const MAX_CHUNK_SECONDS = 20;
const DECODER_THREADS = '4';
const AUDIO_BATCH = 8;
const SAMPLE_RATE = 48_000;
/** Interleaved stereo s16. */
const SAMPLE_BYTES = 4;
/** An FFmpeg that reports nothing for this long is hung, so give Remotion its turn. */
const STALL_TIMEOUT_MS = 120_000;
/** @remotion/media's frame tolerance (see offthreadTrimBefore): it also absorbs Matroska's 1 ms timestamps. */
const FRAME_TOLERANCE_US = 1000;
/** The progress feed is also what keeps the stall timer quiet. */
const BASE_ARGS = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-nostats', '-progress', 'pipe:1'];

interface Chunk { startFrame: number; frames: number; segments: ChunkSegment[] }
/** Frames here are output frames at targetFps, counted from the start of the export. */
interface ChunkSegment { startFrame: number; frames: number; layers: FastLayer[] }

interface VideoSource { width: number; height: number; colorOptions: string }
interface SourceInfo { video?: VideoSource; hasAudio: boolean }

/** Collects stdout. Settles only once the process is gone, so its files can be deleted on Windows. */
function run(command: string, args: string[], signal: AbortSignal, onOutput?: (text: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawnMediaProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let stdout = '';
    let stderr = '';
    let failure: Error | undefined;
    let timer: NodeJS.Timeout;
    const watch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        failure ??= new Error('ffmpeg stalled');
        child.kill('SIGKILL');
      }, STALL_TIMEOUT_MS);
    };
    watch();
    child.stdout.on('data', (chunk: Buffer) => {
      watch();
      if (onOutput) onOutput(String(chunk));
      else stdout += String(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = `${stderr}${chunk}`.slice(-8_000); });
    child.once('error', (error) => { failure ??= error; });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`fast export ffmpeg failed (${code}): ${stderr.slice(-1_200)}`));
      else resolve(stdout);
    });
  });
}

const GIB = 1024 ** 3;

function encodeParallelism(encoder: H264Encoder, width: number, height: number): number {
  if (encoder === 'libx264') return 1;
  const free = freemem();
  if (free < 4 * GIB || width >= 3840 || height >= 2160) return 1;
  if (free < 8 * GIB) return 2;
  return PARALLEL_ENCODES;
}

/** Run jobs with bounded parallelism; the first failure aborts siblings and waits for all to exit. */
async function pool<T>(
  jobs: readonly T[],
  limit: number,
  work: (job: T, index: number) => Promise<void>,
  onFail?: () => void,
): Promise<void> {
  let next = 0;
  let firstError: unknown;
  let failed = false;
  await Promise.allSettled(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (!failed && next < jobs.length) {
      const index = next++;
      try {
        await work(jobs[index]!, index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
          onFail?.();
        }
      }
    }
  }));
  if (failed) throw firstError;
}

/** Rejects what the opaque BT.709 SDR pipeline would get wrong; the caller falls back to Remotion. */
async function probeSource(file: string, signal: AbortSignal): Promise<SourceInfo> {
  const { streams = [] } = JSON.parse(await run(ffprobeBin(), ['-v', 'error', '-show_streams', '-of', 'json', file], signal)) as {
    streams?: Array<Record<string, unknown> & { side_data_list?: Array<{ rotation?: number }>; tags?: Record<string, string>; disposition?: { attached_pic?: number } }>;
  };
  const hasAudio = streams.some((stream) => stream.codec_type === 'audio');
  const video = streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  if (!video) return { hasAudio };
  const width = Number(video.width);
  const height = Number(video.height);
  const matrix = String(video.color_space ?? 'unknown');
  const pixelFormat = String(video.pix_fmt ?? '');
  const aspect = video.sample_aspect_ratio;
  if (!(width > 0 && height > 0)) throw new Error(`unreadable video size in ${file}`);
  if (video.side_data_list?.some((data) => data.rotation) || Number(video.tags?.rotate ?? 0)) throw new Error('rotated video source');
  if (aspect !== undefined && aspect !== '1:1' && aspect !== '0:1') throw new Error('non-square pixels in video source');
  if (/2084|b67/.test(String(video.color_transfer)) || /2020/.test(matrix)) throw new Error('HDR video source');
  // Untagged video follows the browser's guess: BT.709 from HD up, BT.601 below.
  const isRgb = /^(?:gbr|rgb|bgr|pal8|0rgb|argb|abgr)/.test(pixelFormat);
  const is601 = !isRgb && (/170m|470bg/.test(matrix) || (matrix === 'unknown' && height < 720));
  const isFull = !isRgb && (video.color_range === 'pc' || pixelFormat.startsWith('yuvj'));
  return {
    hasAudio,
    video: {
      width,
      height,
      colorOptions: is601 || isFull || isRgb
        ? `:${isRgb ? '' : `in_color_matrix=${is601 ? 'bt601' : 'bt709'}:in_range=${isFull ? 'pc' : 'tv'}:`}out_color_matrix=bt709:out_range=tv`
        : '',
    },
  };
}

/** Where a timeline frame lands at the output rate: the first output frame at or after it. */
const outputFrame = (plan: FastExportPlan, frame: number): number => (
  Math.max(0, Math.ceil((frame - plan.startFrame) * plan.targetFps / plan.fps - 1e-6))
);

/** Re-time segments to targetFps and group them into encodes of bounded length and input count. */
export function chunkSegments(plan: FastExportPlan): Chunk[] {
  const maxFrames = MAX_CHUNK_SECONDS * plan.targetFps;
  const chunks: Chunk[] = [];
  let inputs = 0;
  for (const segment of plan.segments) {
    const end = outputFrame(plan, segment.endFrame);
    let start = outputFrame(plan, segment.startFrame);
    while (start < end) {
      let chunk = chunks.at(-1);
      if (!chunk || chunk.frames >= maxFrames || (inputs > 0 && inputs + segment.layers.length > MAX_CHUNK_INPUTS)) {
        chunk = { startFrame: start, frames: 0, segments: [] };
        chunks.push(chunk);
        inputs = 0;
      }
      const frames = Math.min(end - start, maxFrames - chunk.frames);
      const elapsed = start / plan.targetFps - (segment.startFrame - plan.startFrame) / plan.fps;
      chunk.segments.push({
        startFrame: start,
        frames,
        layers: segment.layers.map((layer) => {
          if (layer.kind === 'still') return layer;
          if (layer.kind === 'overlay') return { ...layer, sourceStartFrame: layer.sourceStartFrame + elapsed * plan.fps };
          return { ...layer, sourceSeconds: layer.sourceSeconds + elapsed * layer.playbackRate };
        }),
      });
      chunk.frames += frames;
      inputs += segment.layers.length;
      start += frames;
    }
  }
  return chunks;
}

interface VideoPlacement { x: number; y: number; width: number; height: number; filter: string }

const even = (value: number): number => Math.round(value / 2) * 2;

/**
 * Crop to the visible source pixels, scale, then trim the leftover fraction of a pixel. Output
 * edges sit on even pixels for 4:2:0. Null when the clip is entirely off canvas.
 */
export function placeVideo(
  layer: FastVideoLayer, source: { width: number; height: number }, plan: Pick<FastExportPlan, 'canvas' | 'output'>,
): VideoPlacement | null {
  const { geometry } = layer;
  const { box } = geometry;
  // `cover` keeps the source aspect and overflows the box; `contain` fills it exactly (object-fit: fill).
  const ratio = Math.max(box.width / source.width, box.height / source.height);
  const picture = geometry.cover ? {
    x: box.x + (box.width - source.width * ratio) / 2,
    y: box.y + (box.height - source.height * ratio) / 2,
    width: source.width * ratio,
    height: source.height * ratio,
  } : box;
  const content = transformRect(picture, geometry, plan.canvas);
  const visible = transformRect(geometry.window, geometry, plan.canvas);
  const axis = (position: number, size: number, from: number, length: number, canvas: number, output: number, pixels: number) => {
    const scale = output / canvas;
    const start = Math.max(0, even(from * scale));
    const end = Math.min(output, even((from + length) * scale));
    if (end <= start) return null;
    const perPixel = size * scale / pixels;
    const origin = position * scale;
    const cropStart = Math.min(pixels - 2, Math.max(0, Math.floor((start - origin) / perPixel / 2) * 2));
    const cropEnd = Math.max(cropStart + 2, Math.min(pixels, Math.ceil((end - origin) / perPixel / 2) * 2));
    const offset = Math.max(0, Math.round(start - origin - cropStart * perPixel));
    return {
      start, length: end - start, offset,
      crop: cropEnd - cropStart, cropStart,
      scaled: Math.max(offset + end - start, Math.round((cropEnd - cropStart) * perPixel)),
    };
  };
  const h = axis(content.x, content.width, visible.x, visible.width, plan.canvas.width, plan.output.width, source.width);
  const v = axis(content.y, content.height, visible.y, visible.height, plan.canvas.height, plan.output.height, source.height);
  if (!h || !v) return null;
  return {
    x: h.start, y: v.start, width: h.length, height: v.length,
    filter: [
      ...(h.crop !== source.width || v.crop !== source.height ? [`crop=${h.crop}:${v.crop}:${h.cropStart}:${v.cropStart}`] : []),
      `scale=${h.scaled}:${v.scaled}:flags=bicubic@COLOR@`,
      ...(h.scaled !== h.length || v.scaled !== v.length ? [`crop=${h.length}:${v.length}:${h.offset}:${v.offset}:exact=1`] : []),
    ].join(','),
  };
}

/** The checkerboard TimelineComposition paints wherever no clip covers the canvas (GRID). */
function gridFilter(plan: FastExportPlan, frames: number): string {
  const { width, height } = plan.output;
  const cell = (axis: 'X' | 'Y', canvas: number) => (
    `lt(mod((${axis}+0.5)/${plan.scale}+${40 - (((canvas - 40) / 2) % 40 + 40) % 40},40),20)`
  );
  // #242424 and #1c1c1c as limited-range luma.
  const luma = `if(abs(${cell('X', plan.canvas.width)}-${cell('Y', plan.canvas.height)}),47,40)`;
  return `color=black:s=${width}x${height}:r=${plan.targetFps},format=yuv420p,trim=end_frame=1,geq=lum='${luma}':cb=128:cr=128,`
    + `loop=-1:1:0,settb=1/${plan.targetFps},setpts=N,trim=end_frame=${frames}`;
}

/** A PNG with straight alpha, in the colours of the video it goes over. */
const ALPHA_PICTURE = 'scale=out_color_matrix=bt709:out_range=tv,format=yuva420p';

interface EncodeContext {
  plan: FastExportPlan;
  sources: ReadonlyMap<string, SourceInfo>;
  stills: readonly string[];
  /** printf-style path of the rendered overlay frames, numbered as on the overlay timeline. */
  overlaySequence: string;
  encoder: H264Encoder;
  bitrate: number | undefined;
}

export function chunkArgs(chunk: Chunk, { plan, sources, stills, overlaySequence, encoder, bitrate }: EncodeContext, output: string): string[] {
  const { targetFps, output: size } = plan;
  const inputs: string[] = [];
  const graph: string[] = [];
  let inputCount = 0;
  // Each output frame shows the last source frame at or before it, held if the source ends early.
  const retime = (frames: number) => `fps=${targetFps}:start_time=0:round=up,tpad=stop=-1:stop_mode=clone,trim=end_frame=${frames}`;
  chunk.segments.forEach((segment, index) => {
    const pictures = segment.layers.flatMap((layer): Array<{ layer: FastLayer; place: VideoPlacement | null }> => {
      if (layer.kind !== 'video') return [{ layer, place: null }];
      const place = placeVideo(layer, sources.get(layer.file)!.video!, plan);
      return place ? [{ layer, place }] : [];
    });
    let current = `b${index}`;
    const base = pictures[0]?.place;
    const filled = base && base.x === 0 && base.y === 0 && base.width === size.width && base.height === size.height;
    if (!filled) graph.push(`${gridFilter(plan, segment.frames)}[${current}]`);
    pictures.forEach(({ layer, place }, depth) => {
      const input = inputCount++;
      const label = filled && depth === 0 ? current : `l${index}_${depth}`;
      if (layer.kind === 'still') {
        inputs.push('-i', stills[layer.still]!);
        graph.push(`[${input}:v:0]${ALPHA_PICTURE}[${label}]`);
      } else if (layer.kind === 'overlay') {
        const first = Math.floor(layer.sourceStartFrame + 1e-6);
        const lead = Math.round((layer.sourceStartFrame - first) / plan.fps * 1e6) + FRAME_TOLERANCE_US;
        // Chromium drops the alpha channel of a fully opaque frame. The scale filter copes with that change
        // of format; rebuilding the graph for it, as FFmpeg does by default, would restart every layer.
        // By default a missing first PNG makes FFmpeg start at a later one, shifting the overlay; range 1 makes it fail.
        inputs.push('-reinit_filter', '0', '-threads', DECODER_THREADS, '-framerate', String(plan.fps),
          '-start_number', String(first), '-start_number_range', '1', '-i', overlaySequence);
        graph.push(`[${input}:v:0]${ALPHA_PICTURE},settb=AVTB,setpts=PTS-STARTPTS-${lead},`
          + `${retime(segment.frames)},settb=1/${targetFps},setpts=N[${label}]`);
      } else {
        // Decode from the keyframe with absolute timestamps and let fps pick the last frame at or before
        // each output time. FFmpeg's own accurate seek would drop the frame already on screen at the cut.
        inputs.push('-threads', DECODER_THREADS, '-an', '-noaccurate_seek', '-seek_timestamp', '1', '-ss', layer.sourceSeconds.toFixed(6), '-i', layer.file);
        graph.push(`[${input}:V:0]settb=AVTB,setpts=(PTS-${FRAME_TOLERANCE_US})/${layer.playbackRate},`
          + `${retime(segment.frames)},`
          + `${place!.filter.replace('@COLOR@', sources.get(layer.file)!.video!.colorOptions)},`
          + `format=yuv420p,setsar=1,settb=1/${targetFps},setpts=N[${label}]`);
      }
      if (label === current) return;
      const next = `o${index}_${depth}`;
      graph.push(`[${current}][${label}]overlay=${place?.x ?? 0}:${place?.y ?? 0}:format=yuv420[${next}]`);
      current = next;
    });
    graph.push(`[${current}]setsar=1[s${index}]`);
  });
  const joined = chunk.segments.map((_, index) => `[s${index}]`).join('');
  graph.push(`${joined}concat=n=${chunk.segments.length}:v=1:a=0,settb=1/${targetFps},setpts=N,${
    h264FilterChain(encoder, ['setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709'])}[v]`);
  return [
    ...BASE_ARGS, ...h264GlobalArgs(encoder), ...inputs,
    '-filter_complex', graph.join(';'), '-map', '[v]', '-fps_mode', 'passthrough',
    ...h264EncodingArgs({ encoder, targetBitrate: bitrate }),
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    output,
  ];
}

async function encodeChunk(chunk: Chunk, context: EncodeContext, output: string, signal: AbortSignal, onFrames: (frames: number) => void): Promise<void> {
  let encoded = 0;
  let pending = '';
  await run(ffmpegBin(), chunkArgs(chunk, context, output), signal, (text) => {
    const lines = `${pending}${text}`.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      const frame = /^frame=\s*(\d+)/.exec(line);
      if (!frame) continue;
      onFrames(Number(frame[1]) - encoded);
      encoded = Number(frame[1]);
    }
  });
  // One missing frame would slide everything after it out of sync.
  if (encoded !== chunk.frames) throw new Error(`fast export encoded ${encoded} of ${chunk.frames} frames`);
}

function atempo(rate: number): string[] {
  const filters: string[] = [];
  let rest = rate;
  for (; rest < 0.5; rest /= 0.5) filters.push('atempo=0.5');
  for (; rest > 2; rest /= 2) filters.push('atempo=2');
  return rest === 1 ? filters : [...filters, `atempo=${rest}`];
}

/** Decode spans to raw PCM, several per process: a cut-heavy timeline has hundreds of them. */
async function decodeSpans(spans: readonly FastAudioSpan[], fps: number, files: readonly string[], signal: AbortSignal): Promise<void> {
  await run(ffmpegBin(), [
    ...BASE_ARGS,
    ...spans.flatMap((span) => [
      '-vn', '-seek_timestamp', '1', '-ss', span.sourceSeconds.toFixed(6),
      '-t', (span.gains.length / fps * span.playbackRate + 0.1).toFixed(6), '-i', span.file,
    ]),
    ...spans.flatMap((span, index) => [
      '-map', `${index}:a:0`,
      '-af', [`aresample=${SAMPLE_RATE}:async=1:first_pts=0`, ...atempo(span.playbackRate), 'aformat=sample_fmts=s16:channel_layouts=stereo'].join(','),
      '-t', (span.gains.length / fps).toFixed(6), '-f', 's16le', files[index]!,
    ]),
  ], signal);
}

/** Sum the decoded spans, one second at a time, applying each span's per-frame gain. */
async function mixSpans(plan: FastExportPlan, spans: readonly FastAudioSpan[], files: readonly string[], output: string, signal: AbortSignal): Promise<void> {
  const sampleAt = (frame: number) => Math.round(frame * SAMPLE_RATE / plan.fps);
  const totalFrames = plan.endFrame - plan.startFrame;
  const out = await open(output, 'w');
  try {
    for (let from = 0; from < totalFrames; from += plan.fps) {
      signal.throwIfAborted();
      const to = Math.min(totalFrames, from + plan.fps);
      const origin = sampleAt(from);
      const mix = new Float32Array((sampleAt(to) - origin) * 2);
      for (const [index, span] of spans.entries()) {
        const offset = span.startFrame - plan.startFrame;
        const first = Math.max(from, offset);
        const last = Math.min(to, offset + span.gains.length);
        if (first >= last) continue;
        const pcm = new Int16Array((sampleAt(last) - sampleAt(first)) * 2);
        const handle = await open(files[index]!, 'r');
        try {
          // A source that ends early leaves the rest of the buffer silent.
          await handle.read(pcm, 0, pcm.byteLength, (sampleAt(first) - sampleAt(offset)) * SAMPLE_BYTES);
        } finally {
          await handle.close();
        }
        for (let frame = first; frame < last; frame += 1) {
          const gain = span.gains[frame - offset]!;
          const read = (sampleAt(first)) * 2;
          const write = origin * 2;
          for (let sample = sampleAt(frame) * 2; sample < sampleAt(frame + 1) * 2; sample += 1) {
            mix[sample - write]! += pcm[sample - read]! * gain;
          }
        }
      }
      const pcm = Int16Array.from(mix, (value) => Math.max(-32_768, Math.min(32_767, Math.round(value))));
      await out.write(new Uint8Array(pcm.buffer));
    }
  } finally {
    await out.close();
  }
}

export interface FastExportOptions {
  plan: FastExportPlan;
  state: TimelineState;
  output: string;
  encoder: H264Encoder;
  videoBitrate?: number;
  onProgress?: (progress: number) => void;
  signal?: AbortSignal;
  renderStills?: RenderFastStills;
}

export async function runFfmpegFastExport({
  plan, state, output, encoder: requested, videoBitrate, onProgress, signal, renderStills = renderFastStills,
}: FastExportOptions): Promise<H264EncoderOutcome> {
  const { width, height } = plan.output;
  const oversized = requested !== 'libx264' && Math.max(width, height) > H264_HARDWARE_MAX_DIMENSION;
  const encoder = oversized ? 'libx264' : requested;
  // Named like a render lease so the temp GC spares it while this process lives (storage-cache-gc.ts).
  const work = await mkdtemp(join(tmpdir(), `occ-render-${process.pid}-`));
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  try {
    active.throwIfAborted();
    const sources = new Map<string, SourceInfo>();
    const videoFiles = new Set(plan.segments.flatMap(({ layers }) => layers.flatMap((layer) => layer.kind === 'video' ? [layer.file] : [])));
    await pool([...new Set([...videoFiles, ...plan.audio.map((span) => span.file)])], 4, async (file) => {
      const info = await probeSource(file, active);
      if (videoFiles.has(file) && !info.video) throw new Error(`no video stream in ${file}`);
      sources.set(file, info);
    });

    const chunks = chunkSegments(plan);
    const totalFrames = chunks.reduce((sum, chunk) => sum + chunk.frames, 0);
    const chunkFile = (index: number) => join(work, `video-${index}.mp4`);
    let doneFrames = 0;
    const advance = (frames: number) => {
      doneFrames += frames;
      onProgress?.(0.97 * doneFrames / (totalFrames + plan.overlayFrames.length));
    };
    const encodeVideo = async () => {
      const context: EncodeContext = {
        plan, sources, encoder,
        stills: plan.stills.length ? await renderStills(state, plan.stills, plan.scale, work, active) : [],
        overlaySequence: plan.overlays.length
          ? await renderFastOverlays(state, plan.overlays, plan.overlayFrames, plan.scale, work, () => advance(1), active) : '',
        // Same policy as Remotion: hardware needs a bitrate target, software Auto is constant quality.
        bitrate: videoBitrate ?? (encoder === 'libx264' ? undefined : resolveH264TargetBitrate({ width, height, fps: plan.targetFps })),
      };
      await pool(chunks, encodeParallelism(encoder, width, height), (chunk, index) => encodeChunk(chunk, context, chunkFile(index), active, advance), () => stop.abort());
    };
    const audioFile = join(work, 'audio.m4a');
    const mixAudio = async () => {
      const spans = plan.audio.filter((span) => sources.get(span.file)!.hasAudio);
      const files = spans.map((_, index) => join(work, `audio-${index}.pcm`));
      const batches = Array.from({ length: Math.ceil(spans.length / AUDIO_BATCH) }, (_, index) => index * AUDIO_BATCH);
      await pool(batches, 2, (from) => decodeSpans(spans.slice(from, from + AUDIO_BATCH), plan.fps, files.slice(from, from + AUDIO_BATCH), active), () => stop.abort());
      const mixFile = join(work, 'mix.pcm');
      await mixSpans(plan, spans, files, mixFile, active);
      // FFmpeg's AAC encoder is single-threaded, so it runs alongside the video instead of after it.
      await run(ffmpegBin(), [
        ...BASE_ARGS, '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '2', '-i', mixFile, '-c:a', 'aac', '-b:a', '320k', audioFile,
      ], active);
    };
    // Stop the other half on failure, but let both finish dying before the directory goes away.
    const halves = [encodeVideo(), mixAudio()];
    await Promise.all(halves).catch(async (error: unknown) => {
      stop.abort();
      await Promise.allSettled(halves);
      throw error;
    });

    const list = join(work, 'video.txt');
    await writeFile(list, ['ffconcat version 1.0', ...chunks.flatMap((chunk, index) => (
      [`file video-${index}.mp4`, `duration ${(chunk.frames / plan.targetFps).toFixed(6)}`]
    ))].join('\n'));
    await run(ffmpegBin(), [
      ...BASE_ARGS, '-f', 'concat', '-safe', '0', '-i', list, '-i', audioFile,
      '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart', output,
    ], active);
    onProgress?.(1);
    return {
      encoder: h264EncoderProfile(encoder),
      ...(oversized ? { encoderFallbackReason: `${requested}: frame ${width}x${height} exceeds the hardware H.264 limit of ${H264_HARDWARE_MAX_DIMENSION}` } : {}),
    };
  } finally {
    stop.abort();
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
}
