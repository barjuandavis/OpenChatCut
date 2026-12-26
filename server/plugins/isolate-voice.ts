// POST /api/isolate-voice — voice isolation backend for the isolate_voice tool.
// ffmpeg spectral denoise + speech band (afftdn / highpass / lowpass), no
// proprietary model. Writes a mono/stereo audio file next to the source and returns its
// /media/uploads path for setItemDenoise(denoisedSrc).
//
// Body: { src: '/media/uploads/…', strength?: 0..100 }
// strength maps to afftdn nr (noise reduction dB): 0 → light, 100 → aggressive.
import { voiceIsolationMix } from '../../src/audio/voiceMix.ts';
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { constants, existsSync } from 'node:fs';
import { copyFile, readFile, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import { deleteLocalUploadIfIdentity, publishPartIfAbsent, writeUploadOwner } from './upload-route-storage.ts';
import { enqueueUploadMutation, isSafeUploadName, resolveUploadFile, uploadDir } from '../media-dir.ts';
import { ffmpegThreadArgs, spawnMediaProcess } from '../media-process.ts';

const MAX_JSON = 8 * 1024;
const FFMPEG_TIMEOUT_MS = 30 * 60_000;
export const VOICE_ISOLATION_ENGINE_VERSION = 'ffmpeg-afftdn-v3';

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

export function readJson(req: IncomingMessage, max = MAX_JSON): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export function uploadNameFromSrc(src: string): string | null {
  const clean = decodeURIComponent((src.split('?')[0] ?? '').trim());
  const m = clean.match(/^\/media\/uploads\/([^/]+)$/);
  if (!m) return null;
  return isSafeUploadName(m[1]) ? m[1] : null;
}

function denoiseStem(sourceName: string): string {
  const stem = sourceName.replace(/\.[^.]+$/, '') || sourceName;
  return stem.replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/g, '_').slice(0, 72) || 'media';
}

const artifactSegment = (value: string): string => (
  value.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80) || 'unknown'
);

export function voiceIsolationArtifactName(
  sourceName: string,
  sourceRevision: string,
  strength: number,
  forceNonce?: string,
): string {
  const identity = [
    denoiseStem(sourceName),
    'voice',
    artifactSegment(sourceRevision),
    artifactSegment(VOICE_ISOLATION_ENGINE_VERSION),
    `s${Math.round(Math.max(0, Math.min(100, strength)))}`,
    forceNonce ? artifactSegment(forceNonce) : undefined,
  ].filter((part): part is string => part !== undefined);
  return `${identity.join('.')}.m4a`;
}

export function runFfmpeg(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnMediaProcess(ffmpegBin(), [...ffmpegThreadArgs(), ...args], { stdio: ['ignore', 'ignore', 'pipe'], signal });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stderr?.on('data', (c: Buffer) => {
      stderr += String(c);
      if (stderr.length > 8000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => {
      // An abort is reported before ffmpeg has exited. Wait for 'close': until then Windows
      // keeps the output file open and the caller could not delete it.
      if (signal?.aborted) return;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-500)}`));
    });
  });
}

/** Map UI strength 0..100 → afftdn nr (noise reduction amount). */
function nrFromStrength(strength: number): number {
  const s = Math.max(0, Math.min(100, strength));
  // 6 dB light → 24 dB heavy
  return 6 + (s / 100) * 18;
}

/**
 * Build an open-box speech isolation filter chain.
 * afftdn may be missing on some ffmpeg builds → fall back to band + mild denoise.
 */
function filterChains(strength: number): string[] {
  const nr = nrFromStrength(strength).toFixed(1);
  const nf = (-40 + (strength / 100) * 10).toFixed(1); // noise floor estimate
  return [
    // Flush and trim afftdn's 25 ms analysis delay to keep the wet signal on the source clock.
    `highpass=f=80,lowpass=f=8000,apad=pad_dur=0.025,afftdn=nr=${nr}:nf=${nf}:tn=1,atrim=start=0.025,asetpts=PTS-STARTPTS`,
    // Fallback without afftdn
    `highpass=f=100,lowpass=f=7000,anlmdn=s=0.0001:p=0.02:r=0.002:m=15`,
    // Last resort: band-limit only (still clarifies voice vs rumble)
    `highpass=f=120,lowpass=f=6500,acompressor=threshold=-20dB:ratio=3:attack=5:release=50`,
  ];
}

/** Put the first audio sample back at its container time, so a render shares the source clock. */
export const alignAudio = 'aresample=async=1:first_pts=0';

export async function isolateToFile(
  inputPath: string,
  finalPath: string,
  strength: number,
): Promise<number> {
  const partPath = finalPath.replace(/(\.(m4a|mp3|ogg|wav))$/i, `.${randomUUID()}.tmp$1`);
  let lastErr: Error | null = null;
  for (const af of filterChains(strength)) {
    try {
      await runFfmpeg(
        [
          '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
          '-i', inputPath,
          '-vn',
          '-map', '0:a:0?',
          '-af', `${alignAudio},${af}`,
          '-c:a', 'aac', '-b:a', '128k',
          partPath,
        ],
        FFMPEG_TIMEOUT_MS,
      );
      try {
        await copyFile(partPath, finalPath, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      } finally {
        await unlink(partPath).catch(() => {});
      }
      return (await stat(finalPath)).size;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      await unlink(partPath).catch(() => {});
    }
  }
  throw lastErr ?? new Error('isolate-voice failed');
}

// Trim normalized audio to the clip's [start, end] span (enclosing all measured
// ranges) and encode compact AAC .m4a (or PCM WAV when explicitly requested by
// a .wav output path). The client records normalizedAudioStartFrame so playback
// and export align the trimmed file back onto the original source clock.
export async function normalizeAudioFile(
  input: string, output: string, start: number, end: number, wet?: string, strength?: number,
  ranges: [number, number][] = [[start, end]],
): Promise<void> {
  const mix = voiceIsolationMix(strength);
  const inputs = ['-hide_banner', '-nostats', '-i', input];
  if (wet) inputs.push('-i', wet);
  const source = wet
    ? `[0:a:0]${alignAudio}[dry];[1:a:0]${alignAudio}[wet];[dry][wet]amix=inputs=2:duration=first:normalize=0:weights='${mix.dry} ${mix.wet}',`
    : `[0:a:0]${alignAudio},`;
  const chain = source + 'acompressor=threshold=0.125:ratio=3:attack=10:release=150:link=maximum';
  // Bound filter graph size for Windows command lines. Each batch measures
  // the same compressed source, with sample-accurate cuts before peak analysis.
  let peak = -Infinity;
  for (let offset = 0; offset < ranges.length; offset += 100) {
    const batch = ranges.slice(offset, offset + 100);
    const cuts = batch.map(([from, to]) => `atrim=start=${from}:end=${to}`);
    const selection = cuts.length === 1 ? cuts[0] : [
      `asplit=${cuts.length}` + cuts.map((_, i) => `[s${i}]`).join(''),
      ...cuts.map((cut, i) => `[s${i}]${cut},asetpts=PTS-STARTPTS[c${i}]`),
      cuts.map((_, i) => `[c${i}]`).join('') + `concat=n=${cuts.length}:v=0:a=1`,
    ].join(';');
    const log = await runFfmpeg([...inputs, '-filter_complex',
      `${chain},${selection},astats=measure_perchannel=none:measure_overall=Peak_level[out]`,
      '-map', '[out]', '-f', 'null', '-'], FFMPEG_TIMEOUT_MS);
    const level = log.match(/Peak level dB: (-?inf|-?[\d.]+)/)?.[1];
    if (!level || level === 'inf') throw new Error('No audio samples in clip');
    if (level !== '-inf') peak = Math.max(peak, Number(level));
  }
  const gain = peak === -Infinity ? 0 : -1 - peak;
  const trimStart = Math.max(0, Math.min(start, ...ranges.map(([from]) => from)));
  const trimEnd = Math.max(end, ...ranges.map(([, to]) => to));
  const codecArgs = output.toLowerCase().endsWith('.wav')
    ? ['-c:a', 'pcm_s24le', '-rf64', 'auto']
    : ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
  await runFfmpeg([
    ...inputs,
    '-filter_complex',
    `${chain},atrim=start=${trimStart}:end=${trimEnd},asetpts=PTS-STARTPTS,volume=${gain}dB:precision=double[out]`,
    '-map', '[out]', ...codecArgs, '-n', output,
  ], FFMPEG_TIMEOUT_MS);
}

// Decode the original media with the same FFmpeg as export. This also works
// for video containers that Chromium cannot decode via decodeAudioData.
export async function vst3InputWav(input: string): Promise<Buffer> {
  const output = join(tmpdir(), `occ-vst3-${randomUUID()}.wav`);
  const limit = 128 * 1024 * 1024;
  try {
    await runFfmpeg(['-nostdin', '-loglevel', 'error', '-i', input, '-map', '0:a:0',
      '-af', alignAudio, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', '-fs', String(limit + 1), '-n', output], FFMPEG_TIMEOUT_MS);
    if ((await stat(output)).size > limit) throw new RangeError('Decoded audio exceeds the 128 MiB VST3 limit.');
    return await readFile(output);
  } finally {
    await unlink(output).catch(() => {});
  }
}

async function vst3Input(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' });
  try {
    const { src } = await readJson(req) as { src: string };
    const file = uploadNameFromSrc(src);
    const input = file && resolveUploadFile(file);
    if (!input) return sendJson(res, 400, { error: 'Select imported media with audio.' });
    const wav = await vst3InputWav(input);
    res.setHeader('Content-Type', 'audio/wav');
    res.end(wav);
  } catch (error) {
    sendJson(res, 422, { error: error instanceof RangeError ? error.message : 'Could not decode the audio track.' });
  }
}

/** Move a finished render into the uploads; the returned token lets the client delete an unused one. */
export async function publishAudioRender(part: string, name: string): Promise<string> {
  const directory = uploadDir();
  const output = join(directory, name);
  const rollbackToken = randomUUID();
  await enqueueUploadMutation(name, async () => {
    const identity = await publishPartIfAbsent(part, output);
    if (!identity) throw new Error('Rendered audio file already exists');
    try {
      if (!await writeUploadOwner(directory, name, output, rollbackToken, identity)) {
        throw new Error('Rendered audio file replaced');
      }
    } catch (error) {
      await deleteLocalUploadIfIdentity(output, identity);
      throw error;
    }
  });
  return rollbackToken;
}

async function normalizeAudio(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' });
  const name = `normalized-${randomUUID()}.m4a`;
  const part = join(uploadDir(), `.${randomUUID()}.part.m4a`);
  try {
    const body = await readJson(req, 128 * 1024) as Record<string, unknown>;
    const resolve = (src: unknown) => {
      const file = uploadNameFromSrc(String(src));
      return file && resolveUploadFile(file);
    };
    const input = resolve(body.src);
    const wet = body.wet ? resolve(body.wet) : undefined;
    const start = Number(body.start);
    const end = Number(body.end);
    const ranges = body.ranges;
    if (ranges !== undefined && (!Array.isArray(ranges) || !ranges.length || ranges.some((pair) =>
      !Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isFinite) || pair[0] < 0 || pair[1] <= pair[0]))) {
      return sendJson(res, 400, { error: 'Invalid audio ranges' });
    }
    if (!input || (body.wet && !wet) || !Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start) {
      return sendJson(res, 400, { error: 'Invalid audio source or clip range' });
    }
    await normalizeAudioFile(input, part, start, end, wet || undefined,
      typeof body.strength === 'number' ? body.strength : undefined, ranges as [number, number][] | undefined);
    const rollbackToken = await publishAudioRender(part, name);
    sendJson(res, 200, { path: `/media/uploads/${name}`, rollbackToken });
  } catch {
    sendJson(res, 422, { error: 'Could not normalize this audio track' });
  } finally {
    await unlink(part).catch(() => {});
  }
}

export function isolateVoicePlugin(): Plugin {
  return {
    name: 'openchatcut-isolate-voice',
    configureServer(server) {
      server.middlewares.use('/api/vst3-input', vst3Input);
      server.middlewares.use('/api/normalize-audio', normalizeAudio);
      server.middlewares.use('/api/isolate-voice', async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed — use POST' });
          return;
        }
        try {
          const body = (await readJson(req)) as {
            src?: string;
            strength?: number;
            force?: boolean;
            sourceRevision?: string;
          };
          const src = String(body.src ?? '').trim();
          const name = uploadNameFromSrc(src);
          if (!name) {
            sendJson(res, 400, { error: 'src must be /media/uploads/<safe-name>' });
            return;
          }
          const inputPath = resolveUploadFile(name);
          if (!inputPath) {
            sendJson(res, 404, { error: `media not found: ${name}` });
            return;
          }

          const strength = Number.isFinite(Number(body.strength))
            ? Math.max(0, Math.min(100, Number(body.strength)))
            : 70;
          const sourceInfo = await stat(inputPath);
          const sourceRevision = typeof body.sourceRevision === 'string' && body.sourceRevision.trim()
            ? body.sourceRevision.trim()
            : `legacy-${sourceInfo.size}-${Math.round(sourceInfo.mtimeMs)}`;
          const outName = voiceIsolationArtifactName(
            name,
            sourceRevision,
            strength,
            body.force ? randomUUID() : undefined,
          );
          const finalPath = join(uploadDir(), outName);

          if (!body.force && existsSync(finalPath)) {
            try {
              const info = await stat(finalPath);
              if (info.isFile() && info.size > 0) {
                sendJson(res, 200, {
                  ok: true,
                  path: `/media/uploads/${outName}`,
                  bytes: info.size,
                  cached: true,
                  strength,
                  engine: VOICE_ISOLATION_ENGINE_VERSION,
                  sourceRevision,
                  source: src,
                });
                return;
              }
            } catch { /* re-run */ }
          }

          const bytes = await isolateToFile(inputPath, finalPath, 100);
          if (bytes <= 0) {
            sendJson(res, 422, { error: 'isolated audio is empty (source may have no audio track)' });
            return;
          }
          server.config.logger.info(
            `[isolate-voice] ${name} → ${basename(finalPath)} (${bytes} bytes, strength=${strength})`,
          );
          sendJson(res, 200, {
            ok: true,
            path: `/media/uploads/${outName}`,
            bytes,
            cached: false,
            strength,
            engine: VOICE_ISOLATION_ENGINE_VERSION,
            sourceRevision,
            note: 'Immutable full-wet ffmpeg isolation artifact. Playback applies strength as a dry/wet mix; master src is unchanged.',
            source: src,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          server.config.logger.error(`[isolate-voice] ${message}`);
          const status = /ENOENT|spawn ffmpeg/i.test(message) ? 503
            : /no audio|empty|exit/i.test(message) ? 422
              : 500;
          sendJson(res, status, { error: message });
        }
      });
    },
  };
}
