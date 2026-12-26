// POST /api/enhance-voiceover — optional local clean-up of one recorded take.
// Body: the recording itself. Response: a 48 kHz mono WAV of the same length.
// Works in its own temp folder and never touches the media library, so a failure
// costs nothing: the client keeps the raw take (src/audio/micCapture.ts).
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ffmpegBin } from '../media-binaries.ts';
import { ffmpegThreadArgs, spawnMediaProcess } from '../media-process.ts';

const MAX_BYTES = 1024 * 1024 * 1024; // ~3 h of 48 kHz mono WAV
const FFMPEG_TIMEOUT_MS = 10 * 60_000;

/**
 * Rumble out, gentle levelling, then speech loudness. Every stage keeps the
 * source clock: a filter that adds delay would move the voice off its punch-in.
 */
export const VOICEOVER_ENHANCE_FILTER = [
  'highpass=f=80',
  'acompressor=threshold=0.125:ratio=2.5:attack=10:release=180',
  'loudnorm=I=-16:TP=-1.5:LRA=11',
].join(',');

export function voiceoverEnhanceArgs(input: string, output: string): string[] {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-map', '0:a:0', '-vn',
    '-af', VOICEOVER_ENHANCE_FILTER,
    // loudnorm works at 192 kHz internally; without -ar the file would stay there.
    '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le',
    output,
  ];
}

export function enhanceVoiceover(input: string, output: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnMediaProcess(ffmpegBin(), [...ffmpegThreadArgs(), ...voiceoverEnhanceArgs(input, output)], {
      stdio: ['ignore', 'ignore', 'pipe'],
      signal,
      timeout: FFMPEG_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + String(chunk)).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-500)}`));
    });
  });
}

function sendError(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent) { res.destroy(); return; }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error }));
}

function limitBytes(max: number): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > max) done(new RangeError('Recording is too large to enhance'));
      else done(null, chunk);
    },
  });
}

export async function handleEnhanceVoiceover(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') return sendError(res, 405, 'Use POST');
  const abort = new AbortController();
  res.once('close', () => abort.abort()); // the editor went away: stop ffmpeg too
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), 'occ-voiceover-'));
    const input = join(directory, 'take');
    const output = join(directory, 'enhanced.wav');
    await pipeline(req, limitBytes(MAX_BYTES), createWriteStream(input));
    if (!(await stat(input)).size) return sendError(res, 400, 'Empty recording');
    await enhanceVoiceover(input, output, abort.signal);
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', (await stat(output)).size);
    await pipeline(createReadStream(output), res);
  } catch (error) {
    sendError(res, error instanceof RangeError ? 413 : 422, error instanceof Error ? error.message : String(error));
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

export function voiceoverEnhancePlugin(): Plugin {
  return {
    name: 'openchatcut-voiceover-enhance',
    configureServer(server) {
      server.middlewares.use('/api/enhance-voiceover', handleEnhanceVoiceover);
    },
  };
}
