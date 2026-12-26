// POST /api/voice-cleanup — Echo reduction and Enhance voice for a clip that is already
// on the timeline. Renders the whole source, so the file shares the clip's source clock
// and trims, splits and speed changes keep working. The source itself is never changed.
//
// Body: { src, echoReduction, enhanceVoice, sourceRevision, wet?, strength? }
// wet/strength: the clip's voice isolation render and mix, cleaned instead of the raw source.
import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { voiceIsolationMix } from '../../src/audio/voiceMix.ts';
import type { VoiceCleanup } from '../../src/editor/clipTypes.ts';
import { enqueueUploadMutation, resolveUploadFile, uploadDir } from '../media-dir.ts';
import { alignAudio, publishAudioRender, readJson, runFfmpeg, sendJson, uploadNameFromSrc } from './isolate-voice.ts';
import { deleteLocalUploadIfOwned } from './upload-route-storage.ts';
import { VOICEOVER_ENHANCE_FILTER } from './voiceover-enhance.ts';

const FFMPEG_TIMEOUT_MS = 30 * 60_000;

/**
 * Hum and hiss out, then a soft downward expander that pulls room tails down between words.
 * afftdn answers 25 ms late: feed it 25 ms more and cut that off the front, so the voice stays put.
 */
export const ECHO_REDUCTION_FILTER = [
  'highpass=f=80',
  'apad=pad_dur=0.025', 'afftdn=nr=12:nf=-40:tn=1', 'atrim=start=0.025', 'asetpts=PTS-STARTPTS',
  // ponytail: fixed -36 dBFS threshold, so very quiet speech (under about -39 dBFS) is turned down too; measure the level first if that matters.
  'agate=threshold=0.015:ratio=2:range=0.25:attack=5:release=150',
].join(',');

/** Echo goes first: levelling a voice before its room is gone would raise the room too. */
export function voiceCleanupFilter({ echoReduction, enhanceVoice }: VoiceCleanup): string {
  return [echoReduction && ECHO_REDUCTION_FILTER, enhanceVoice && VOICEOVER_ENHANCE_FILTER].filter(Boolean).join(',');
}

export async function renderVoiceCleanup(
  input: string, output: string, cleanup: VoiceCleanup, isolated?: { wet: string; strength?: number },
  signal?: AbortSignal,
): Promise<void> {
  const align = `aresample=48000,${alignAudio}`;
  const mix = voiceIsolationMix(isolated?.strength);
  const source = isolated
    ? `[0:a:0]${align}[dry];[1:a:0]${align}[wet];[dry][wet]amix=inputs=2:duration=first:normalize=0:weights='${mix.dry} ${mix.wet}'`
    : `[0:a:0]${align}`;
  await runFfmpeg([
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', input, ...(isolated ? ['-i', isolated.wet] : []),
    '-filter_complex', `${source},${voiceCleanupFilter(cleanup)}[out]`,
    '-map', '[out]', '-ar', '48000', '-c:a', 'pcm_s16le', '-rf64', 'auto', '-n', output,
  ], FFMPEG_TIMEOUT_MS, signal);
}

async function handleVoiceCleanup(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use POST' });
  const part = join(uploadDir(), `.${randomUUID()}.part.wav`);
  const abort = new AbortController();
  res.once('close', () => abort.abort()); // cancelled or the editor went away: stop ffmpeg too
  try {
    const body = await readJson(req) as Record<string, unknown>;
    const resolve = (src: unknown) => {
      const file = uploadNameFromSrc(String(src));
      return file && resolveUploadFile(file);
    };
    const cleanup = { echoReduction: body.echoReduction === true, enhanceVoice: body.enhanceVoice === true };
    const input = resolve(body.src);
    const wet = body.wet ? resolve(body.wet) : undefined;
    if (!voiceCleanupFilter(cleanup)) return sendJson(res, 400, { error: 'Turn on Echo reduction or Enhance voice' });
    if (!input || (body.wet && !wet) || typeof body.sourceRevision !== 'string' || !body.sourceRevision) {
      return sendJson(res, 400, { error: 'Invalid audio source' });
    }
    await renderVoiceCleanup(input, part, cleanup,
      wet ? { wet, strength: typeof body.strength === 'number' ? body.strength : undefined } : undefined, abort.signal);
    abort.signal.throwIfAborted();
    const name = `voice-cleanup-${randomUUID()}.wav`;
    const rollbackToken = await publishAudioRender(part, name);
    if (abort.signal.aborted) { // nobody is left to use or delete it
      await enqueueUploadMutation(name, () => deleteLocalUploadIfOwned(uploadDir(), name, rollbackToken));
      return;
    }
    // The client compares this with the clip's source once more before it applies the render.
    sendJson(res, 200, { path: `/media/uploads/${name}`, rollbackToken, sourceRevision: body.sourceRevision });
  } catch (error) {
    if (abort.signal.aborted) return;
    console.error('[voice-cleanup]', error);
    sendJson(res, 422, { error: 'Could not process this audio track' });
  } finally {
    await unlink(part).catch(() => {});
  }
}

export function voiceCleanupPlugin(): Plugin {
  return {
    name: 'openchatcut-voice-cleanup',
    configureServer(server) {
      server.middlewares.use('/api/voice-cleanup', handleVoiceCleanup);
    },
  };
}
