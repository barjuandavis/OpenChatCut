// Build a labeled contact-sheet JPEG from still frames (backs the view_*_frames tools).
// Label burn-in strategy (first that works):
//   1. ffmpeg drawtext  — needs libfreetype (Homebrew `ffmpeg-full`, not stock `ffmpeg`)
//   2. Python PIL       — stamps text when drawtext is missing (common on macOS bottles)
//   3. no pixel labels  — still tiles; labels remain in the tool note
// Used by extract-frames + render-still grid mode.
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin } from './media-binaries.ts';
import { ffmpegThreadArgs, ffmpegThreadCount, killAfterStart, spawnMediaProcess } from './media-process.ts';
import { runPreviewProcess } from './preview-proxy.ts';

export { ffmpegBin } from './media-binaries.ts';

export interface GridCell {
  /** JPEG bytes */
  jpeg: Buffer;
  /** Overlay label, e.g. "12.0s" or "f90" */
  label: string;
}

export interface TileOptions {
  /** Target cell width (px). Default 320. */
  cellWidth?: number;
  /** Max columns. Default auto (ceil sqrt(n)). */
  cols?: number;
  /** JPEG quality 2-31 (ffmpeg -q:v, lower=better). Default 5. */
  quality?: number;
}

function run(cmd: string, args: string[], timeoutMs = 120_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnMediaProcess(cmd, [...ffmpegThreadArgs(), ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} timed out`));
    }, timeoutMs);
    child.stderr?.on('data', (c: Buffer) => {
      stderr += String(c);
      if (stderr.length > 8000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exit ${code}: ${stderr.slice(-500)}`));
    });
  });
}

type LabelBackend = 'drawtext' | 'pil' | 'none';

let cachedBackend: Promise<LabelBackend> | null = null;

/** Combined output of a short probe command; '' when it cannot run or exits non-zero. */
function probeOutput(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawnMediaProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    killAfterStart(child, 10_000);
    child.stdout.on('data', (chunk: Buffer) => { output += String(chunk); });
    child.stderr.on('data', (chunk: Buffer) => { output += String(chunk); });
    child.once('error', () => resolve(''));
    child.once('close', (code) => resolve(code === 0 ? output : ''));
  });
}

/** Probe once: drawtext (freetype) → PIL → none. */
export function detectLabelBackend(): Promise<LabelBackend> {
  cachedBackend ??= (async () => {
    if (/\bdrawtext\b/.test(await probeOutput(ffmpegBin(), ['-hide_banner', '-filters']))) return 'drawtext';
    const pil = await probeOutput('python3', ['-c', 'from PIL import Image, ImageDraw, ImageFont; print("ok")']);
    return pil.includes('ok') ? 'pil' : 'none';
  })().catch((error: unknown) => {
    cachedBackend = null;
    throw error;
  });
  return cachedBackend;
}

function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '%%');
}

/** Common macOS / Linux font paths for drawtext. */
function fontFile(): string | null {
  const candidates = [
    process.env.OPENCHATCUT_FONT_FILE,
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/System/Library/Fonts/Helvetica.ttc',
    '/Library/Fonts/Arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function stampWithDrawtext(
  input: string,
  output: string,
  label: string,
  cellWidth: number,
  quality: number,
): Promise<void> {
  const text = escapeDrawtext(label || '');
  const font = fontFile();
  const fontOpt = font ? `:fontfile=${font.replace(/:/g, '\\:').replace(/\\/g, '/')}` : '';
  // fontsize scales lightly with cell width
  const fs = Math.max(14, Math.round(cellWidth * 0.07));
  // cellH computed by caller; use width-only scale + pad to even box later in prepareCell
  await run(ffmpegBin(), [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-vf',
    [
      `scale=${cellWidth}:-2:force_original_aspect_ratio=decrease:force_divisible_by=2`,
      `drawtext=text='${text}':x=8:y=8:fontsize=${fs}:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=4${fontOpt}`,
    ].join(','),
    '-frames:v', '1',
    '-update', '1',
    '-q:v', String(quality),
    output,
  ]);
}

/** PIL stamp: scale+pad via ffmpeg first, then burn text with Pillow. */
async function stampWithPil(
  input: string,
  output: string,
  label: string,
  cellWidth: number,
  cellH: number,
  quality: number,
): Promise<void> {
  const scaled = `${output}.scaled.jpg`;
  await run(ffmpegBin(), [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-vf', `scale=w=${cellWidth}:h=${cellH}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${cellWidth}:${cellH}:(ow-iw)/2:(oh-ih)/2:black`,
    '-frames:v', '1',
    '-update', '1',
    '-q:v', String(quality),
    scaled,
  ]);

  const script = `
import sys
from PIL import Image, ImageDraw, ImageFont
path_in, path_out, label = sys.argv[1], sys.argv[2], sys.argv[3]
im = Image.open(path_in).convert("RGB")
draw = ImageDraw.Draw(im)
# Prefer a real TTF; fall back to default bitmap font
font = None
for fp in [
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/Library/Fonts/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]:
    try:
        font = ImageFont.truetype(fp, max(14, im.width // 14))
        break
    except Exception:
        pass
if font is None:
    font = ImageFont.load_default()
pad = 6
bbox = draw.textbbox((0, 0), label, font=font)
tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
# semi-opaque black bar
draw.rectangle([4, 4, 4 + tw + pad * 2, 4 + th + pad * 2], fill=(0, 0, 0, 180))
draw.text((4 + pad, 4 + pad), label, fill=(255, 255, 255), font=font)
im.save(path_out, "JPEG", quality=88)
`;
  await new Promise<void>((resolve, reject) => {
    const child = spawnMediaProcess('python3', ['-c', script, scaled, output, label || ''], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr?.on('data', (c: Buffer) => { err += String(c); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`PIL stamp failed: ${err.slice(-300)}`));
    });
  });
}

async function prepareCell(
  rawPath: string,
  outPath: string,
  label: string,
  cellWidth: number,
  cellH: number,
  quality: number,
  backend: LabelBackend,
): Promise<void> {
  if (backend === 'drawtext' && label) {
    try {
      await stampWithDrawtext(rawPath, outPath, label, cellWidth, quality);
      // normalize height for tile
      const tmp = `${outPath}.norm.jpg`;
      await run(ffmpegBin(), [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-i', outPath,
        '-vf', `scale=${cellWidth}:${cellH}:force_original_aspect_ratio=decrease,pad=${cellWidth}:${cellH}:(ow-iw)/2:(oh-ih)/2:black`,
        '-q:v', String(quality),
        tmp,
      ]);
      await run(ffmpegBin(), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', tmp, '-q:v', String(quality), outPath]);
      return;
    } catch {
      // fall through to pil/none
    }
  }
  if (backend === 'pil' && label) {
    try {
      await stampWithPil(rawPath, outPath, label, cellWidth, cellH, quality);
      return;
    } catch {
      // fall through
    }
  }
  // no labels — just scale+pad
  await run(ffmpegBin(), [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-i', rawPath,
    '-vf', `scale=w=${cellWidth}:h=${cellH}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${cellWidth}:${cellH}:(ow-iw)/2:(oh-ih)/2:black`,
    '-frames:v', '1',
    '-update', '1',
    '-q:v', String(quality),
    outPath,
  ]);
}

/**
 * Tile cells into one contact-sheet JPEG (row-major L→R, T→B).
 * Burns labels onto pixels when drawtext or PIL is available.
 */
export async function tileContactSheet(cells: GridCell[], opts: TileOptions = {}): Promise<Buffer> {
  if (!cells.length) throw new Error('tileContactSheet: no cells');
  // Even dimensions required for yuv420 / many ffmpeg paths.
  const cellWidth = Math.max(120, Math.min(640, opts.cellWidth ?? 320)) & ~1;
  const quality = Math.max(2, Math.min(12, opts.quality ?? 5));
  const n = cells.length;
  const cols = Math.max(1, Math.min(n, opts.cols ?? Math.ceil(Math.sqrt(n))));
  const rows = Math.ceil(n / cols);
  const cellH = Math.max(2, Math.round(cellWidth * 9 / 16)) & ~1;
  const backend = await detectLabelBackend();

  const dir = await mkdtemp(join(tmpdir(), 'cc-grid-'));
  try {
    const prepared: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const raw = join(dir, `raw-${i}.jpg`);
      const out = join(dir, `cell-${i}.jpg`);
      await writeFile(raw, cells[i]!.jpeg);
      await prepareCell(raw, out, cells[i]!.label || '', cellWidth, cellH, quality, backend);
      prepared.push(out);
    }

    // Pad empty cells for incomplete last row
    const total = cols * rows;
    while (prepared.length < total) {
      const blank = join(dir, `blank-${prepared.length}.jpg`);
      await run(ffmpegBin(), [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', `color=c=black:s=${cellWidth}x${cellH}`,
        '-frames:v', '1',
        '-q:v', String(quality),
        blank,
      ]);
      prepared.push(blank);
    }

    const sheet = join(dir, 'sheet.jpg');
    for (let i = 0; i < prepared.length; i += 1) {
      const s = join(dir, `seq-${String(i).padStart(3, '0')}.jpg`);
      // cells already sized; copy/re-encode for sequence naming
      await run(ffmpegBin(), [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-i', prepared[i]!,
        '-vf', `scale=w=${cellWidth}:h=${cellH}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${cellWidth}:${cellH}:(ow-iw)/2:(oh-ih)/2:black`,
        '-frames:v', '1',
        '-update', '1',
        '-q:v', String(quality),
        s,
      ]);
    }
    if (prepared.length === 1) {
      await run(ffmpegBin(), [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-i', join(dir, 'seq-000.jpg'),
        '-frames:v', '1',
        '-update', '1',
        '-q:v', String(quality),
        sheet,
      ]);
    } else {
      await run(ffmpegBin(), [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-framerate', '1',
        '-i', join(dir, 'seq-%03d.jpg'),
        '-vf', `tile=${cols}x${rows}`,
        '-frames:v', '1',
        '-update', '1',
        '-q:v', String(quality),
        sheet,
      ]);
    }
    return await readFile(sheet);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Same cell geometry as buildFilmstrip (plugins/media-preview-transforms.ts), its fallback.
const STRIP_HEIGHT = 44;
const MAX_STRIP_WIDTH = 2048;
const STRIP_TIMEOUT_MS = 5 * 60_000;
/** Decoded pixels open at once: 16 inputs at 1080p, 4 at 4K, about 1.3 GB peak either way. */
const STRIP_BATCH_PIXELS = 16 * 1920 * 1080;

/**
 * Timeline filmstrip from batched seeks: each ffmpeg process opens the source once per
 * cell with its own fast `-ss`, so every cell is frame-accurate and no unneeded footage
 * is read. Software decode on purpose: a hardware session per input took 9 GB at 1080p.
 */
export async function buildFilmstripBatched(
  file: string,
  source: { durationMs: number; width: number; height: number },
  out: string,
  signal: AbortSignal,
): Promise<void> {
  const seconds = Math.max(0.001, source.durationMs / 1000);
  const aspect = source.width > 0 && source.height > 0 ? source.width / source.height : 16 / 9;
  const cellWidth = Math.max(24, Math.min(160, Math.round(STRIP_HEIGHT * aspect))) & ~1;
  const count = Math.min(Math.max(8, Math.min(32, Math.round(seconds / 8))), Math.floor(MAX_STRIP_WIDTH / cellWidth));
  const batch = Math.max(1, Math.floor(STRIP_BATCH_PIXELS / Math.max(1, source.width * source.height)));
  const threads = String(Math.min(8, ffmpegThreadCount()));
  const base = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
  const work = await mkdtemp(join(tmpdir(), 'cc-strip-'));
  try {
    for (let first = 0; first < count; first += batch) {
      const times = Array.from({ length: Math.min(batch, count - first) }, (_, i) => ((first + i + 0.5) / count) * seconds);
      const cells = times.map((_, i) => `[${i}:V:0]trim=end_frame=1,scale=${cellWidth}:${STRIP_HEIGHT}:force_original_aspect_ratio=increase,crop=${cellWidth}:${STRIP_HEIGHT},setsar=1[c${i}]`);
      await runPreviewProcess(ffmpegBin(), [
        ...base,
        ...times.flatMap((time) => ['-threads', threads, '-ss', String(time), '-i', file]),
        '-filter_complex', `${cells.join(';')};${times.map((_, i) => `[c${i}]`).join('')}concat=n=${times.length}`,
        '-fps_mode', 'passthrough', '-q:v', '5', '-start_number', String(first), join(work, 'f-%03d.jpg'),
      ], signal, STRIP_TIMEOUT_MS);
    }
    // Cells past the last video frame (longer audio, final partial frame) repeat it, so
    // the strip always spans the full duration.
    await runPreviewProcess(ffmpegBin(), [
      ...base, '-i', join(work, 'f-%03d.jpg'),
      '-vf', `tpad=stop=${count}:stop_mode=clone,tile=${count}x1`, '-frames:v', '1', '-q:v', '6', out,
    ], signal, STRIP_TIMEOUT_MS);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Format ms → "12.0s" or "1:23" for labels. */
export function formatTimeLabel(ms: number): string {
  const sec = Math.max(0, ms / 1000);
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatFrameLabel(frame: number, fps: number): string {
  const sec = fps > 0 ? frame / fps : 0;
  return `f${frame} · ${formatTimeLabel(sec * 1000)}`;
}
