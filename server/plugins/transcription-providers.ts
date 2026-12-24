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

import { extractAsrAudio } from './extract-audio.ts';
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
async function geminiAudio(audio: Uint8Array): Promise<{ audio: Uint8Array; duration: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'occ-transcription-'));
  try {
    const source = join(dir, 'source');
    await writeFile(source, audio);
    const { file } = await extractAsrAudio(source, dir, 'gemini');
    return { audio: await readFile(file), duration: await probeMediaDurationSeconds(file) };
  } catch (cause) {
    throw new TranscriptionResultError('Could not read the audio in this file. Check that it plays, or convert it to MP3 or WAV.', { cause });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Gemini can answer "success" with only part of a recording, so check what came back. */
function assertCompleteGeminiTranscript(result: TranscriptionResult, duration: number): void {
  const raw = (result.responses[0] as { body?: unknown } | undefined)?.body;
  const status = at(raw, 'status');
  if (status != null && status !== 'completed') {
    throw new TranscriptionResultError('Gemini did not finish the transcription. Try again, or choose another provider in Settings.');
  }
  if (!result.text.trim()) return; // no speech
  const lastWordEnd = (normalizedRawWords('gemini', raw).at(-1)?.end ?? 0) / 1000;
  // ponytail: a wordless ending (music, credits) past this allowance is refused
  // too; compare against detected speech instead if that shows up in practice.
  const allowedTail = Math.min(300, Math.max(120, duration * 0.15));
  if (lastWordEnd === 0 || duration - lastWordEnd > allowedTail) {
    throw new TranscriptionResultError('Gemini returned only part of the transcript. Split the recording into shorter clips, or choose another provider in Settings.');
  }
}

/** Past 15 minutes Gemini drops most of a speaker-labeled transcript without an error. */
const GEMINI_MAX_DIARIZATION_SECONDS = 15 * 60 + 1; // encoding pads a 15:00 file by a few ms

async function runGemini(options: TranscriptionOptions, request: CloudTranscriptionRequest, apiKey: string) {
  const { audio, duration } = await geminiAudio(request.audio);
  const languageCode = geminiLanguageCode(request.language);
  const run = (diarization: boolean) => transcribe({
    audio,
    maxRetries: 1,
    model: createGoogle({ apiKey, baseURL: versionedApiBaseUrl(options.geminiBaseUrl, 'v1beta') })
      .transcription(options.geminiModel),
    providerOptions: { google: {
      ...(languageCode ? { languageCodes: [languageCode] } : {}), wordTimestamp: true, diarization } },
  });
  const diarize = request.diarize && duration <= GEMINI_MAX_DIARIZATION_SECONDS;
  let result: TranscriptionResult;
  try {
    result = await run(diarize);
  } catch (error) {
    // A transcript without speakers beats none if Gemini refuses the labels.
    if (!diarize || providerErrorStatus(error) !== 400) throw error;
    result = await run(false);
  }
  assertCompleteGeminiTranscript(result, duration);
  return result;
}

async function runProvider(options: TranscriptionOptions, request: CloudTranscriptionRequest) {
  const key = requireProviderKey(options, request.provider);
  if (request.provider === 'gemini') return runGemini(options, request, key);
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
    words.push({ text: textValue.trim(), start, end: Math.max(start, end),
      speaker: typeof speakerValue === 'string' || typeof speakerValue === 'number' ? String(speakerValue) : null });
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
  const result = await runProvider(options, request);
  const raw = (result.responses[0] as unknown as { body?: unknown } | undefined)?.body;
  const providerWords = normalizedRawWords(request.provider, raw);
  const words = providerWords.length ? providerWords : standardWords(result);
  return { text: result.text, words, utterances: groupUtterances(words) };
}
