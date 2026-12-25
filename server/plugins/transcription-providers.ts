import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { APICallError, RetryError, transcribe, type TranscriptionResult } from 'ai';
import { createCartesia } from '@ai-sdk/cartesia';
import { createDeepgram } from '@ai-sdk/deepgram';
import { createElevenLabs } from '@ai-sdk/elevenlabs';
import { createGoogle } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import { createOpenAI } from '@ai-sdk/openai';

import { asrConfidence } from '../../shared/asr-confidence.ts';
import { extractAsrAudio, splitAsrAudio } from './extract-audio.ts';
import { versionedApiBaseUrl } from './media-provider-config.ts';
import { probeMediaDurationSeconds } from './sonilo-media.ts';

import type {
  CloudTranscriptionProvider,
  CloudTranscriptionRequest,
  NormalizedTranscriptResult,
  NormalizedTranscriptUtterance,
  NormalizedTranscriptWord,
  TranscriptionOptions,
} from './transcription-types.ts';

export class TranscriptionConfigurationError extends Error {}

/** The audio or the returned transcript is unusable. The message is safe to show. */
export class TranscriptionResultError extends Error {}

/** HTTP status behind a provider failure, including one that was already retried. */
export function providerErrorStatus(error: unknown): number | undefined {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  return APICallError.isInstance(cause) ? cause.statusCode : undefined;
}

/** Why a provider call failed, in words that are safe to show: the status and a
 *  category only, never the provider's own text, which can quote the request. */
export function providerFailureMessage(error: unknown): string {
  const cause = RetryError.isInstance(error) ? error.lastError : error;
  const status = providerErrorStatus(error);
  if (status === undefined) {
    return APICallError.isInstance(cause) || (cause instanceof Error && /abort|timeout/i.test(cause.name))
      ? 'Could not reach the transcription provider, or it took too long to answer. Check your connection and the base URL in Settings, then try again.'
      : 'The transcription failed before the provider gave a usable answer. Try again, or choose another provider in Settings.';
  }
  const code = ` (HTTP ${status}).`;
  // Google answers a bad key with 400, not 401.
  const badKey = APICallError.isInstance(cause) && /api[ _-]?key/i.test(cause.responseBody ?? '');
  if (status === 401 || status === 403 || (status === 400 && badKey)) {
    return `The transcription provider refused the API key${code} Check the key and its permissions in Settings.`;
  }
  if (status === 404) return `The transcription provider does not know this model or address${code} Check the model name and base URL in Settings.`;
  if (status === 413) return `The audio is too large for the transcription provider${code} Split the recording into shorter clips.`;
  if (status === 429) return 'transcription provider limit reached — wait and try again, or choose another provider in Settings';
  if (status === 408 || status === 504) return `The transcription provider took too long${code} Try again, or split the recording into shorter clips.`;
  if (status >= 500) return `The transcription provider is overloaded or unavailable${code} Your settings are not the cause. Try again later, or choose another provider in Settings.`;
  return `The transcription provider rejected the request${code} Check the model name, the language and the audio format.`;
}

function requireProviderKey(options: TranscriptionOptions, provider: CloudTranscriptionProvider): string {
  if (provider === 'cartesia' && /^ink-2(?:-|$)/i.test(options.cartesiaModel)) {
    throw new TranscriptionConfigurationError(
      'Cartesia ink-2 is streaming-only; use ink-whisper for batch transcription',
    );
  }
  const key = provider === 'openai' ? options.openaiApiKey
    : provider === 'mistral' ? options.mistralApiKey
      : provider === 'deepgram' ? options.deepgramApiKey
        : provider === 'groq' ? options.groqApiKey
          : provider === 'elevenlabs' ? options.elevenApiKey
            : provider === 'gemini' ? options.geminiApiKey
              : options.cartesiaApiKey;
  if (key) return key;
  const label = provider === 'elevenlabs' ? 'ElevenLabs' : provider[0]!.toUpperCase() + provider.slice(1);
  throw new TranscriptionConfigurationError(`${label} API key is not configured`);
}

export function assertTranscriptionProviderConfigured(
  options: TranscriptionOptions,
  provider: CloudTranscriptionProvider,
): void {
  requireProviderKey(options, provider);
}

/** Gemini documents full locales only (`id-ID`), while the app stores short codes (`id`).
 *  Undefined leaves detection to Gemini. */
function geminiLanguageCode(language: string): string | undefined {
  if (language === 'auto') return undefined;
  const locale = new Intl.Locale(language).maximize();
  // Google lists no Traditional Mandarin locale; a Simplified hint would be wrong.
  if (locale.language === 'zh') return locale.script === 'Hant' ? undefined : 'cmn-Hans-CN';
  if (locale.language === 'yue') return 'yue-Hant-HK';
  return locale.region ? `${locale.language}-${locale.region}` : locale.language;
}

/** Re-encode to the app's compact ASR format. Uploaded files can carry a type Gemini
 *  does not list (M4A) or no real duration (raw AAC, some VBR MP3); this has both. */
async function geminiAudio(audio: Uint8Array, dir: string): Promise<{ file: string; duration: number }> {
  try {
    const source = join(dir, 'source');
    await writeFile(source, audio);
    const { file } = await extractAsrAudio(source, dir, 'gemini');
    return { file, duration: await probeMediaDurationSeconds(file) };
  } catch (cause) {
    throw new TranscriptionResultError('Could not read the audio in this file. Check that it plays, or convert it to MP3 or WAV.', { cause });
  }
}

interface GeminiTranscript { text: string; words: NormalizedTranscriptWord[] }

/** Gemini can answer "success" with only part of a recording, so check what came back. */
function completeGeminiTranscript(
  result: TranscriptionResult,
  isCutOff: (lastWordEnd: number) => boolean,
): GeminiTranscript {
  const raw = (result.responses[0] as { body?: unknown } | undefined)?.body;
  const status = at(raw, 'status');
  if (status != null && status !== 'completed') {
    throw new TranscriptionResultError('Gemini did not finish the transcription. Try again, or choose another provider in Settings.');
  }
  const text = result.text.trim();
  const words = normalizedRawWords('gemini', raw);
  if (!text) return { text, words }; // no speech
  const lastWordEnd = (words.at(-1)?.end ?? 0) / 1000;
  if (lastWordEnd === 0 || isCutOff(lastWordEnd)) {
    throw new TranscriptionResultError('Gemini returned only part of the transcript. Split the recording into shorter clips, or choose another provider in Settings.');
  }
  return { text, words };
}

/** Past 15 minutes Gemini drops most of a speaker-labeled transcript without an error. */
const GEMINI_MAX_DIARIZATION_SECONDS = 15 * 60 + 1; // encoding pads a 15:00 file by a few ms
/** When busy, gemini-transcribe-1 answers 503 to long audio while it still accepts short audio. */
const GEMINI_PIECE_SECONDS = 120;
/** Sound without words allowed at the end of a piece, such as music or typing. */
const GEMINI_PIECE_WORDLESS_SECONDS = 60;

async function runGemini(options: TranscriptionOptions, request: CloudTranscriptionRequest, apiKey: string): Promise<GeminiTranscript> {
  const dir = await mkdtemp(join(tmpdir(), 'occ-transcription-'));
  const stop = new AbortController();
  try {
    const { file, duration } = await geminiAudio(request.audio, dir);
    const languageCode = geminiLanguageCode(request.language);
    const run = async (source: string, diarization: boolean, maxRetries: number) => transcribe({
      audio: await readFile(source),
      maxRetries,
      abortSignal: stop.signal,
      model: createGoogle({ apiKey, baseURL: versionedApiBaseUrl(options.geminiBaseUrl, 'v1beta') })
        .transcription(options.geminiModel),
      providerOptions: { google: {
        ...(languageCode ? { languageCodes: [languageCode] } : {}), wordTimestamp: true, diarization } },
    });
    const splittable = duration > GEMINI_PIECE_SECONDS;
    const retries = splittable ? 1 : 4;
    const diarize = request.diarize && duration <= GEMINI_MAX_DIARIZATION_SECONDS;
    try {
      const result = await run(file, diarize, retries).catch((error: unknown) => {
        // A transcript without speakers beats none if Gemini refuses the labels.
        if (!diarize || providerErrorStatus(error) !== 400) throw error;
        return run(file, false, retries);
      });
      // ponytail: a wordless ending (music, credits) past this allowance is refused
      // too; compare against detected sound, as for pieces, if that shows up in practice.
      const allowedTail = Math.min(300, Math.max(120, duration * 0.15));
      return completeGeminiTranscript(result, (lastWordEnd) => duration - lastWordEnd > allowedTail);
    } catch (error) {
      if (!splittable || (providerErrorStatus(error) ?? 0) < 500) throw error;
    }
    // Speaker labels restart in every request, so pieces go without them.
    const pieces = await splitAsrAudio(file, duration, GEMINI_PIECE_SECONDS);
    const parts: GeminiTranscript[] = [];
    let next = 0;
    let failure: unknown;
    // ponytail: two at a time suits a quota of 30 requests a minute; raise it for higher tiers.
    await Promise.all([0, 1].map(async () => {
      while (next < pieces.length && !stop.signal.aborted) {
        const index = next++;
        const piece = pieces[index]!;
        try {
          const part = completeGeminiTranscript(await run(piece.file, false, 4),
            (lastWordEnd) => piece.soundAfter(lastWordEnd) > GEMINI_PIECE_WORDLESS_SECONDS);
          const offset = Math.round(piece.start * 1000);
          parts[index] = { text: part.text,
            words: part.words.map((word) => ({ ...word, start: word.start + offset, end: word.end + offset })) };
        } catch (error) {
          if (!stop.signal.aborted) failure = error;
          stop.abort(); // one lost piece fails the transcript, so stop spending calls
        }
      }
    }));
    if (stop.signal.aborted) throw failure;
    return { text: parts.map((part) => part.text).filter(Boolean).join(' '), words: parts.flatMap((part) => part.words) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runProvider(options: TranscriptionOptions, request: CloudTranscriptionRequest) {
  const key = requireProviderKey(options, request.provider);
  const common = { audio: request.audio, maxRetries: 1 } as const;
  if (request.provider === 'openai') return transcribe({ ...common,
    model: createOpenAI({ apiKey: key, baseURL: versionedApiBaseUrl(options.openaiBaseUrl, 'v1') }).transcription(options.openaiModel),
    providerOptions: { openai: { ...(request.language === 'auto' ? {} : { language: request.language }),
      timestampGranularities: ['word', 'segment'] } },
  });
  if (request.provider === 'mistral') return transcribe({ ...common,
    model: createOpenAI({ apiKey: key, baseURL: versionedApiBaseUrl(options.mistralBaseUrl, 'v1') })
      .transcription(options.mistralModel),
    providerOptions: { openai: { ...(request.language === 'auto' ? {} : { language: request.language }),
      timestampGranularities: ['word', 'segment'] } },
  });
  if (request.provider === 'deepgram') return transcribe({ ...common,
    model: createDeepgram({ apiKey: key }).transcription(options.deepgramModel),
    providerOptions: { deepgram: { ...(request.language === 'auto' ? { detectLanguage: true } : { language: request.language }),
      smartFormat: true, punctuate: true, diarize: request.diarize, utterances: true } },
  });
  if (request.provider === 'groq') return transcribe({ ...common,
    model: createGroq({ apiKey: key, baseURL: options.groqBaseUrl }).transcription(options.groqModel),
    providerOptions: { groq: { ...(request.language === 'auto' ? {} : { language: request.language }),
      responseFormat: 'verbose_json', timestampGranularities: ['word'] } },
  });
  if (request.provider === 'elevenlabs') return transcribe({ ...common,
    model: createElevenLabs({ apiKey: key }).transcription(options.elevenModel),
    providerOptions: { elevenlabs: { ...(request.language === 'auto' ? {} : { languageCode: request.language }),
      diarize: request.diarize, timestampsGranularity: 'word' } },
  });
  return transcribe({ ...common,
    model: createCartesia({ apiKey: key }).transcription(options.cartesiaModel),
    providerOptions: { cartesia: { ...(request.language === 'auto' ? {} : { language: request.language }),
      timestampGranularities: ['word'] } },
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function at(value: unknown, ...path: Array<string | number>): unknown {
  let current = value;
  for (const part of path) {
    if (typeof part === 'number') current = Array.isArray(current) ? current[part] : undefined;
    else current = record(current)?.[part];
  }
  return current;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Gemini word annotations, with offsets like "1.200s" turned into seconds. */
function geminiWords(raw: unknown): unknown[] {
  return array(at(raw, 'steps'))
    .flatMap((step) => array(at(step, 'content')))
    .flatMap((content) => array(at(content, 'annotations')))
    .filter((annotation) => at(annotation, 'type') === 'word_info')
    .map((annotation) => ({
      text: at(annotation, 'text'),
      speaker: at(annotation, 'speaker'),
      start: Number.parseFloat(String(at(annotation, 'start_offset'))),
      end: Number.parseFloat(String(at(annotation, 'end_offset'))),
    }));
}

function rawWordList(provider: CloudTranscriptionProvider, raw: unknown): unknown[] {
  if (provider === 'gemini') return geminiWords(raw);
  if (provider === 'deepgram') return array(at(raw, 'results', 'channels', 0, 'alternatives', 0, 'words'));
  if (provider === 'elevenlabs' || provider === 'cartesia') return array(at(raw, 'words'));
  const words = array(at(raw, 'words'));
  return words.length ? words : array(at(raw, 'segments'));
}

function milliseconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value * 1000)) : null;
}

function normalizedRawWords(provider: CloudTranscriptionProvider, raw: unknown): NormalizedTranscriptWord[] {
  const words: NormalizedTranscriptWord[] = [];
  for (const value of rawWordList(provider, raw)) {
    const item = record(value);
    if (!item || (provider === 'elevenlabs' && item.type !== 'word')) continue;
    const textValue = item.punctuated_word ?? item.text ?? item.word;
    const start = milliseconds(item.start);
    const end = milliseconds(item.end);
    if (typeof textValue !== 'string' || !textValue.trim() || start == null || end == null) continue;
    const speakerValue = item.speaker_id ?? item.speaker;
    // Deepgram sends a probability, ElevenLabs a natural-log probability.
    const confidence = typeof item.logprob === 'number' ? Math.exp(item.logprob) : item.confidence;
    words.push({ text: textValue.trim(), start, end: Math.max(start, end),
      speaker: typeof speakerValue === 'string' || typeof speakerValue === 'number' ? String(speakerValue) : null,
      ...asrConfidence(confidence) });
  }
  return words;
}

function standardWords(result: TranscriptionResult): NormalizedTranscriptWord[] {
  return result.segments.flatMap((segment) => {
    const start = milliseconds(segment.startSecond);
    const end = milliseconds(segment.endSecond);
    return start == null || end == null || !segment.text.trim() ? [] : [{
      text: segment.text.trim(), start, end: Math.max(start, end), speaker: null,
    }];
  });
}

function joinedText(words: NormalizedTranscriptWord[]): string {
  return words.map((word) => word.text).join(' ')
    .replace(/\s+([,.;:!?，。；：！？])/gu, '$1')
    .replace(/([（(])\s+/gu, '$1');
}

function groupUtterances(words: NormalizedTranscriptWord[]): NormalizedTranscriptUtterance[] {
  const utterances: NormalizedTranscriptUtterance[] = [];
  let current: NormalizedTranscriptWord[] = [];
  const flush = () => {
    if (!current.length || current[0]!.speaker == null) return;
    utterances.push({ speaker: current[0]!.speaker!, text: joinedText(current), start: current[0]!.start,
      end: current[current.length - 1]!.end, words: current });
    current = [];
  };
  for (const word of words) {
    if (word.speaker == null) { flush(); continue; }
    if (current.length && current[0]!.speaker !== word.speaker) flush();
    current.push(word);
  }
  flush();
  return utterances;
}

export async function transcribeCloudAudio(
  options: TranscriptionOptions,
  request: CloudTranscriptionRequest,
): Promise<NormalizedTranscriptResult> {
  if (request.provider === 'gemini') {
    const { text, words } = await runGemini(options, request, requireProviderKey(options, 'gemini'));
    return { text, words, utterances: groupUtterances(words) };
  }
  const result = await runProvider(options, request);
  const raw = (result.responses[0] as unknown as { body?: unknown } | undefined)?.body;
  const providerWords = normalizedRawWords(request.provider, raw);
  const words = providerWords.length ? providerWords : standardWords(result);
  return { text: result.text, words, utterances: groupUtterances(words) };
}
