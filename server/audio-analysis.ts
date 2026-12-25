import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { ffmpegBin } from './media-binaries.ts';
import { ffmpegThreadArgs, spawnMediaProcess } from './media-process.ts';
import { isSafeUploadName, resolveUploadFile, uploadDir } from './media-dir.ts';
import { PEAKS_PER_SECOND, computePeaks, probe } from './plugins/media-preview-transforms.ts';
import { previewCachePath } from './plugins/media-preview.ts';

const EBUR128_TIMEOUT_MS = 5 * 60_000;
const INVALID_LUFS_FLOOR = -100;
/** BS.1770 absolute gate: FFmpeg prints exactly this when no block passed it (silence or < 400 ms). */
const ABSOLUTE_GATE_LUFS = -70;

export interface LoudnessMeasurement {
  hasAudio: boolean;
  durationMs: number;
  integratedLufs: number | null;
  thresholdLufs: number | null;
  lraLu: number | null;
  lraLowLufs: number | null;
  lraHighLufs: number | null;
  truePeakDbtp: number | null;
  momentaryMaxLufs: number | null;
  shortTermMaxLufs: number | null;
}

export interface WaveformPeaksPayload {
  peaks: number[];
  peaksPerSecond: number;
  durationMs: number;
}

export interface LoudnessWindowOptions {
  startSec?: number;
  durationSec?: number;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function parseFinite(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export interface Ebur128Accumulator {
  pushLine(line: string): void;
  finish(): Omit<LoudnessMeasurement, 'hasAudio' | 'durationMs'>;
}

export function createEbur128Accumulator(): Ebur128Accumulator {
  let inSummary = false;
  let section: 'none' | 'integrated' | 'lra' | 'peak' = 'none';
  let integratedLufs: number | null = null;
  let thresholdLufs: number | null = null;
  let lraLu: number | null = null;
  let lraLowLufs: number | null = null;
  let lraHighLufs: number | null = null;
  let truePeakDbtp: number | null = null;
  let momentaryMax: number | null = null;
  let shortTermMax: number | null = null;

  return {
    pushLine(line: string) {
      if (!inSummary) {
        if (/Summary:\s*$/.test(line)) {
          inSummary = true;
          section = 'none';
          return;
        }
        const frameMatch = line.match(/\bM:\s*(-?\d+(?:\.\d+)?)\s+S:\s*(-?\d+(?:\.\d+)?)/);
        if (frameMatch) {
          const m = parseFinite(frameMatch[1]);
          const s = parseFinite(frameMatch[2]);
          if (m !== null && m > INVALID_LUFS_FLOOR) {
            momentaryMax = momentaryMax === null ? m : Math.max(momentaryMax, m);
          }
          if (s !== null && s > INVALID_LUFS_FLOOR) {
            shortTermMax = shortTermMax === null ? s : Math.max(shortTermMax, s);
          }
        }
        return;
      }

      const trimmed = line.trim();
      if (trimmed.startsWith('Integrated loudness:')) { section = 'integrated'; return; }
      if (trimmed.startsWith('Loudness range:')) { section = 'lra'; return; }
      if (trimmed.startsWith('True peak:')) { section = 'peak'; return; }

      if (section === 'integrated') {
        const iMatch = trimmed.match(/^I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
        if (iMatch) integratedLufs = parseFinite(iMatch[1]);
        const tMatch = trimmed.match(/^Threshold:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
        if (tMatch) thresholdLufs = parseFinite(tMatch[1]);
      } else if (section === 'lra') {
        const lraMatch = trimmed.match(/^LRA:\s*(-?\d+(?:\.\d+)?)\s*LU\b/);
        if (lraMatch) lraLu = parseFinite(lraMatch[1]);
        const lowMatch = trimmed.match(/^LRA low:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
        if (lowMatch) lraLowLufs = parseFinite(lowMatch[1]);
        const highMatch = trimmed.match(/^LRA high:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
        if (highMatch) lraHighLufs = parseFinite(highMatch[1]);
      } else if (section === 'peak') {
        const peakMatch = trimmed.match(/^Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/);
        if (peakMatch) truePeakDbtp = parseFinite(peakMatch[1]);
      }
    },
    finish() {
      // FFmpeg prints placeholders, not measurements, for windows it cannot measure:
      // -70 LUFS when nothing passes the gate, 0 LUFS range bounds under 3 s.
      const hasIntegrated = integratedLufs !== null && integratedLufs > ABSOLUTE_GATE_LUFS;
      const hasRange = lraLowLufs !== 0 || lraHighLufs !== 0;
      return {
        integratedLufs: hasIntegrated && integratedLufs !== null ? round1(integratedLufs) : null,
        thresholdLufs: hasIntegrated && thresholdLufs !== null ? round1(thresholdLufs) : null,
        lraLu: hasRange && lraLu !== null ? round1(lraLu) : null,
        lraLowLufs: hasRange && lraLowLufs !== null ? round1(lraLowLufs) : null,
        lraHighLufs: hasRange && lraHighLufs !== null ? round1(lraHighLufs) : null,
        truePeakDbtp: truePeakDbtp !== null && truePeakDbtp > INVALID_LUFS_FLOOR ? round1(truePeakDbtp) : null,
        momentaryMaxLufs: momentaryMax !== null ? round1(momentaryMax) : null,
        shortTermMaxLufs: shortTermMax !== null ? round1(shortTermMax) : null,
      };
    },
  };
}

export function parseEbur128Output(stderr: string): Omit<LoudnessMeasurement, 'hasAudio' | 'durationMs'> {
  const acc = createEbur128Accumulator();
  for (const line of stderr.split(/\r?\n/)) acc.pushLine(line);
  return acc.finish();
}

export function uploadNameFromMediaSrc(src: string): string | null {
  let clean: string;
  try {
    clean = decodeURIComponent((src.split('?')[0] ?? '').trim());
  } catch {
    return null;
  }
  const match = clean.match(/^\/media\/uploads\/([^/]+)$/);
  if (!match) return null;
  return isSafeUploadName(match[1]) ? match[1] : null;
}

export async function resolveUploadMedia(src: string): Promise<{
  name: string;
  file: string;
  source: { size: number; mtimeMs: number };
}> {
  const name = uploadNameFromMediaSrc(src);
  if (!name) throw new Error(`src must be /media/uploads/<name> (got ${src})`);
  const file = resolveUploadFile(name);
  if (!file || !existsSync(file)) throw new Error(`media not found: ${src}`);
  const info = await stat(file);
  return { name, file, source: { size: info.size, mtimeMs: info.mtimeMs } };
}

export async function measureLoudnessFile(
  file: string,
  opts: LoudnessWindowOptions = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<LoudnessMeasurement> {
  const probeResult = await probe(file, signal);
  if (!probeResult.hasAudio) {
    return {
      hasAudio: false,
      durationMs: probeResult.durationMs,
      integratedLufs: null,
      thresholdLufs: null,
      lraLu: null,
      lraLowLufs: null,
      lraHighLufs: null,
      truePeakDbtp: null,
      momentaryMaxLufs: null,
      shortTermMaxLufs: null,
    };
  }

  const args: string[] = [
    '-nostdin', '-hide_banner', '-loglevel', 'info',
    ...ffmpegThreadArgs(),
  ];
  if (typeof opts.startSec === 'number' && Number.isFinite(opts.startSec) && opts.startSec > 0) {
    args.push('-ss', String(opts.startSec));
  }
  args.push('-i', file, '-vn');
  if (typeof opts.durationSec === 'number' && Number.isFinite(opts.durationSec) && opts.durationSec > 0) {
    args.push('-t', String(opts.durationSec));
  }
  args.push('-af', 'ebur128=peak=true', '-f', 'null', '-');

  const summary = await new Promise<Omit<LoudnessMeasurement, 'hasAudio' | 'durationMs'>>((resolve, reject) => {
    const child = spawnMediaProcess(ffmpegBin(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const acc = createEbur128Accumulator();
    let carry = '';
    let tail = '';
    let timedOut = false;
    const abort = () => child.kill('SIGKILL');
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, EBUR128_TIMEOUT_MS);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = String(chunk);
      tail = (tail + text).slice(-2000);
      const combined = carry + text;
      const lines = combined.split(/\r?\n/);
      carry = lines.pop() ?? '';
      for (const line of lines) acc.pushLine(line);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (carry) acc.pushLine(carry);
      if (signal.aborted) {
        const err = new Error('loudness analysis cancelled');
        err.name = 'AbortError';
        reject(err);
      } else if (timedOut) {
        reject(new Error('ffmpeg ebur128 timed out'));
      } else if (code !== 0) {
        reject(new Error(`ffmpeg ebur128 exit ${code}: ${tail.slice(-300)}`));
      } else {
        resolve(acc.finish());
      }
    });
  });

  return {
    hasAudio: true,
    durationMs: probeResult.durationMs,
    ...summary,
  };
}

export async function measureLoudnessForSrc(
  src: string,
  opts: LoudnessWindowOptions = {},
  signal?: AbortSignal,
): Promise<LoudnessMeasurement> {
  const resolved = await resolveUploadMedia(src);
  return measureLoudnessFile(resolved.file, opts, signal);
}

export async function loadWaveformPeaksForSrc(
  src: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<WaveformPeaksPayload> {
  const hit = await resolveUploadMedia(src);
  const cache = previewCachePath(hit.name, hit.source, 'waveform-v2.peaks', 'json');
  if (existsSync(cache)) {
    return JSON.parse(await readFile(cache, 'utf8')) as WaveformPeaksPayload;
  }
  const probeResult = await probe(hit.file, signal);
  const body: WaveformPeaksPayload = !probeResult.hasAudio
    ? { peaks: [], peaksPerSecond: PEAKS_PER_SECOND, durationMs: probeResult.durationMs }
    : {
        ...await computePeaks(hit.file, probeResult.durationMs, signal),
        durationMs: probeResult.durationMs,
      };
  try {
    await mkdir(join(uploadDir(), '.preview'), { recursive: true });
    const tmp = `${cache}.${randomUUID()}.tmp${extname(cache)}`;
    await writeFile(tmp, JSON.stringify(body));
    await rename(tmp, cache).catch(async () => { await unlink(tmp).catch(() => {}); });
  } catch {
    // Non-fatal: cache write failure should not fail read-only waveform extraction.
  }
  return body;
}
