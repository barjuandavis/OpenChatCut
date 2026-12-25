// FFmpeg-decoded frames for the headless auto_reframe / track_subject path. The
// detection itself is the browser's (src/reframe/detect.ts, src/tracking).
import { MAX_ANALYSIS_HEIGHT, MAX_ANALYSIS_WIDTH, trackFrames, type TrackingFrame, type TrackingFrameSource } from '../src/tracking/analyzeMotion.ts';
import type { TrackingRequest, TrackingResult } from '../src/tracking/types.ts';
import type { ReframeFrames } from '../src/agent/tools/reframe-tools.ts';
import { resolveUploadMedia } from './audio-analysis.ts';
import { ffmpegBin } from './media-binaries.ts';
import { ffmpegThreadArgs, spawnMediaProcess } from './media-process.ts';
import { probe } from './plugins/media-preview-transforms.ts';

const FRAME_TIMEOUT_MS = 30_000;

/** Binary PGM ("P5 <w> <h> 255\n" + bytes): carries the decoded size, so rotated phone video needs no metadata. */
function parsePgm(data: Buffer): TrackingFrame | null {
  const header = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(data.toString('latin1', 0, 64));
  if (!header) return null;
  const width = Number(header[1]);
  const height = Number(header[2]);
  const gray = new Uint8Array(data.subarray(header[0].length, header[0].length + width * height));
  return gray.length === width * height ? { gray, width, height } : null;
}

// ponytail: one seek per sample (≤151); decode in a single pass if long-GOP sources get too slow.
function grabFrame(file: string, timeSec: number, signal?: AbortSignal): Promise<TrackingFrame | null> {
  // -ss returns the first frame at or after the time; 1ms early keeps a rounded-up time on its own frame.
  const seekSec = timeSec - 0.001;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawnMediaProcess(ffmpegBin(), [
      '-nostdin', '-hide_banner', '-loglevel', 'error', ...ffmpegThreadArgs(),
      ...(seekSec > 0 ? ['-ss', seekSec.toFixed(4)] : []),
      '-i', file, '-an', '-sn', '-frames:v', '1',
      '-vf', `scale=w='min(iw,${MAX_ANALYSIS_WIDTH})':h='min(ih,${MAX_ANALYSIS_HEIGHT})':force_original_aspect_ratio=decrease`,
      '-pix_fmt', 'gray', '-c:v', 'pgm', '-f', 'image2pipe', '-',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stderr = '';
    const kill = () => { child.kill('SIGKILL'); };
    const timer = setTimeout(kill, FRAME_TIMEOUT_MS);
    signal?.addEventListener('abort', kill, { once: true });
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', kill); };
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + String(chunk)).slice(-400); });
    child.on('error', (error) => { cleanup(); reject(error); });
    child.on('close', (code) => {
      cleanup();
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve(parsePgm(Buffer.concat(chunks))); // Nothing decoded = past the end.
      else reject(new Error(`ffmpeg frame extraction failed (${code}): ${stderr}`));
    });
  });
}

/** Open a managed upload (/media/uploads/<name>) as a source of small grayscale frames. */
export async function openAnalysisFrames(src: string, signal?: AbortSignal): Promise<TrackingFrameSource> {
  const { file } = await resolveUploadMedia(src);
  const timeout = AbortSignal.timeout(FRAME_TIMEOUT_MS);
  const [info, first] = await Promise.all([
    probe(file, signal ? AbortSignal.any([signal, timeout]) : timeout),
    grabFrame(file, 0, signal),
  ]);
  if (!info.width || !info.height || !first) throw new Error(`no readable video frames in ${src}`);
  // ffprobe reports the coded size; FFmpeg decodes rotated video upright.
  const rotated = (info.width > info.height) !== (first.width > first.height) && info.width !== info.height;
  return {
    videoWidth: rotated ? info.height : info.width,
    videoHeight: rotated ? info.width : info.height,
    grab: (timeSec) => grabFrame(file, timeSec, signal),
  };
}

export async function analyzeMotionOnServer(request: TrackingRequest): Promise<TrackingResult> {
  return trackFrames(await openAnalysisFrames(request.src, request.signal), request);
}

export async function openReframeFrames(src: string): Promise<ReframeFrames> {
  const source = await openAnalysisFrames(src);
  return {
    width: source.videoWidth,
    height: source.videoHeight,
    sampleAt: async (timeSec) => {
      const frame = await source.grab(timeSec);
      if (!frame) return null;
      const data = new Uint8ClampedArray(frame.gray.length * 4);
      frame.gray.forEach((value, i) => data.fill(value, i * 4, i * 4 + 4));
      return { data, width: frame.width, height: frame.height };
    },
  };
}
