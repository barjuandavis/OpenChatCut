// Last-line defence against degenerate Whisper output.
//
// Whisper is a language model, so a non-speech clip does not produce nothing:
// it produces fluent, confident text. Measured on this project's own fixtures:
// a 5 s 440 Hz tone through the browser engine (transformers.js whisper-small)
// returned ONE 445-character chunk of "!!!!…" with timestamp [-0.02, 0], which
// the caption builder then persisted as a single cue. whisper.cpp produced
// "(Bell)" / "(字幕製作:貝爾)". Silero VAD is the speech evidence that keeps
// both engines from running on that audio (local-asr.ts for the browser engine,
// whisper.cpp's own --vad for the desktop engine); this filter is the extra
// guard for degenerate output that still slips through, because a chunk that is
// one character or a short run repeated dozens of times is never speech.
//
// Pure and dependency-free so the ASR client and its checks can share it.

/** Shorter runs are plausible speech ("!!!", "hahaha") and are left alone. */
const MIN_DEGENERATE_LENGTH = 24;
/** Longest repeating unit considered ("Beeeeee…" is period 2, "abab…" period 2-4). */
const MAX_REPEATING_UNIT = 8;
/** A unit must repeat at least this many times to count as degenerate. */
const MIN_REPEATS = 4;

/**
 * Whether `text` is a degenerate repetition rather than words: every character
 * is one of at most two distinct code points, or the whole string is a unit of
 * at most {@link MAX_REPEATING_UNIT} characters repeating to the end.
 */
export function isDegenerateAsrText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < MIN_DEGENERATE_LENGTH) return false;
  const distinct = new Set(trimmed);
  if (distinct.size <= 2) return true;
  for (let unit = 2; unit <= MAX_REPEATING_UNIT; unit += 1) {
    if (trimmed.length < unit * MIN_REPEATS) continue;
    let repeats = true;
    for (let index = unit; index < trimmed.length; index += 1) {
      if (trimmed[index] !== trimmed[index % unit]) {
        repeats = false;
        break;
      }
    }
    if (repeats) return true;
  }
  return false;
}

/** Maximum number of words in a repeating hallucination phrase. */
const MAX_PHRASE_LOOP_WORDS = 12;
/** Minimum consecutive repetitions of a multi-word phrase (2..12 words) to treat as a Whisper loop. */
const MIN_MULTI_WORD_LOOP_REPEATS = 3;
/** Minimum words a multi-word loop must span, so "come on, come on, come on" survives. */
const MIN_MULTI_WORD_LOOP_WORDS = 8;
/** Minimum consecutive repetitions of a single word to treat as a Whisper loop (preserves 2-4x emphatic repeats). */
const MIN_SINGLE_WORD_LOOP_REPEATS = 5;

function normalizeLoopToken(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '');
}

/**
 * Identify indices belonging to consecutive hallucinated phrase loops across
 * word/segment tokens. Operates over non-empty normalized tokens so standalone
 * punctuation segments cannot masquerade as a 2-word phrase or break alignment.
 * Preserves intentional short emphatic repeats (e.g. "cepat, cepat!" or
 * "no, no, no!" or a 2x repeated phrase) while dropping Whisper-style loops
 * ("Thank you for watching." x3+, or a single word x5+).
 */
function findHallucinatedLoopIndices<T extends { readonly text: string }>(
  segments: readonly T[],
): Set<number> {
  const dropped = new Set<number>();
  const nonEmpty: { idx: number; tok: string }[] = [];
  for (let idx = 0; idx < segments.length; idx += 1) {
    const tok = normalizeLoopToken(segments[idx]!.text);
    if (tok) nonEmpty.push({ idx, tok });
  }
  let i = 0;
  while (i < nonEmpty.length) {
    let matchedEnd = -1;
    const maxLen = Math.min(MAX_PHRASE_LOOP_WORDS, Math.floor((nonEmpty.length - i) / 2));
    for (let len = 1; len <= maxLen; len += 1) {
      const minRepeats = len === 1
        ? MIN_SINGLE_WORD_LOOP_REPEATS
        : Math.max(MIN_MULTI_WORD_LOOP_REPEATS, Math.ceil(MIN_MULTI_WORD_LOOP_WORDS / len));
      if (i + len * minRepeats > nonEmpty.length) continue;

      let repeats = 1;
      while (i + (repeats + 1) * len <= nonEmpty.length) {
        let same = true;
        for (let k = 0; k < len; k += 1) {
          if (nonEmpty[i + k]!.tok !== nonEmpty[i + repeats * len + k]!.tok) {
            same = false;
            break;
          }
        }
        if (!same) break;
        repeats += 1;
      }
      if (repeats >= minRepeats) {
        matchedEnd = i + repeats * len;
        break;
      }
    }
    if (matchedEnd > i) {
      const firstIdx = nonEmpty[i]!.idx;
      let lastIdx = nonEmpty[matchedEnd - 1]!.idx;
      const nextWordIdx = matchedEnd < nonEmpty.length ? nonEmpty[matchedEnd]!.idx : segments.length;
      while (lastIdx + 1 < nextWordIdx && !normalizeLoopToken(segments[lastIdx + 1]!.text)) {
        lastIdx += 1;
      }
      for (let k = firstIdx; k <= lastIdx; k += 1) dropped.add(k);
      i = matchedEnd;
    } else {
      i += 1;
    }
  }
  return dropped;
}

/**
 * Remove degenerate chunks and consecutive multi-word hallucination loops from
 * a segment list, and update the joined `text` so the caption source never
 * carries the hallucination. `dropped` reports whether anything was removed.
 */
export function stripDegenerateSegments<T extends { readonly text: string }>(
  segments: readonly T[],
  text: string,
): { segments: readonly T[]; text: string; dropped: boolean } {
  const afterCharFilter = segments.filter((segment) => !isDegenerateAsrText(segment.text));
  const charDropped = afterCharFilter.length !== segments.length;
  const loopIndices = findHallucinatedLoopIndices(afterCharFilter);
  const kept = loopIndices.size > 0
    ? afterCharFilter.filter((_, idx) => !loopIndices.has(idx))
    : afterCharFilter;
  if (!charDropped && loopIndices.size === 0) return { segments, text, dropped: false };
  if (loopIndices.size > 0) {
    return {
      segments: kept,
      text: kept.map((segment) => segment.text.trim()).filter(Boolean).join(' '),
      dropped: true,
    };
  }
  let cleaned = text;
  for (const segment of segments) {
    if (isDegenerateAsrText(segment.text)) cleaned = cleaned.replace(segment.text, '');
  }
  return { segments: kept, text: cleaned.trim(), dropped: true };
}
