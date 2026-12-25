import type { TranscriptWord } from './types';

export interface BoundaryRefineOptions {
  /** Maximum shift in ms for each word edge (default 80ms). */
  maxShiftMs?: number;
  /** Fraction of 90th-percentile speech peak used as quiet/onset threshold (default 0.12). */
  silenceRatio?: number;
  /** Never shrink a word shorter than this duration in ms (default 40ms). */
  minWordDurationMs?: number;
}

const DEFAULT_MAX_SHIFT_MS = 80;
const DEFAULT_SILENCE_RATIO = 0.12;
const DEFAULT_MIN_WORD_MS = 40;
const ABSOLUTE_FLOOR = 0.015;

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

/**
 * Refine ASR word start/end timestamps using a waveform peak envelope so cut
 * boundaries land on low-energy onset/release edges instead of clipping speech.
 * Preserves word monotonicity and never introduces overlaps.
 */
export function refineWordBoundariesWithWaveform(
  words: readonly TranscriptWord[],
  peaks: readonly number[],
  peaksPerSecond: number,
  opts: BoundaryRefineOptions = {},
): TranscriptWord[] {
  if (!words.length || !peaks.length || !(peaksPerSecond > 0)) {
    return words.map((w) => ({ ...w }));
  }
  const maxShiftMs = Math.max(0, opts.maxShiftMs ?? DEFAULT_MAX_SHIFT_MS);
  const silenceRatio = Math.max(0.02, Math.min(0.5, opts.silenceRatio ?? DEFAULT_SILENCE_RATIO));
  const minWordDurationMs = Math.max(10, opts.minWordDurationMs ?? DEFAULT_MIN_WORD_MS);

  const refPeak = percentile(peaks, 0.9);
  if (refPeak <= ABSOLUTE_FLOOR) return words.map((w) => ({ ...w }));
  const threshold = Math.max(ABSOLUTE_FLOOR, refPeak * silenceRatio);

  const binMs = 1000 / peaksPerSecond;
  const msToBin = (ms: number) => Math.max(0, Math.min(peaks.length - 1, Math.round((ms / 1000) * peaksPerSecond)));
  const binToMs = (bin: number) => Math.round(bin * binMs);

  const refined: TranscriptWord[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const prevEnd = i > 0 ? refined[i - 1]!.end : 0;
    const nextStart = i + 1 < words.length ? words[i + 1]!.start : Number.POSITIVE_INFINITY;
    const origDur = word.end - word.start;

    let start = Math.max(prevEnd, word.start);
    let end = Math.min(nextStart, Math.max(start, word.end));

    // Snap start: if currently in speech, walk backward to onset; if in silence, walk forward to onset.
    const startMin = Math.max(prevEnd, word.start - maxShiftMs);
    const startMax = Math.min(end - minWordDurationMs, word.start + maxShiftMs);
    if (startMax > startMin) {
      const b0 = msToBin(word.start);
      const bMin = msToBin(startMin);
      const bMax = msToBin(startMax);
      if ((peaks[b0] ?? 0) >= threshold) {
        let b = b0;
        while (b > bMin && (peaks[b - 1] ?? 0) >= threshold) b--;
        // No quiet edge in reach (continuous speech, music bed): keep the ASR time.
        if ((peaks[b - 1] ?? 0) < threshold) start = Math.max(startMin, binToMs(b));
      } else {
        let b = b0;
        while (b < bMax && (peaks[b] ?? 0) < threshold) b++;
        if ((peaks[b] ?? 0) >= threshold) start = Math.max(startMin, binToMs(Math.max(bMin, b - 1)));
      }
    }

    // Snap end: if currently in speech, walk forward to release; if in silence, walk backward to release.
    const endMin = Math.max(start + Math.min(minWordDurationMs, Math.max(0, origDur)), word.end - maxShiftMs);
    const endMax = Math.min(nextStart, word.end + maxShiftMs);
    if (endMax > endMin) {
      const b0 = msToBin(word.end);
      const bMin = msToBin(endMin);
      const bMax = msToBin(endMax);
      if ((peaks[b0] ?? 0) >= threshold) {
        let b = b0;
        while (b < bMax && (peaks[b + 1] ?? 0) >= threshold) b++;
        if ((peaks[b + 1] ?? 0) < threshold) end = Math.min(endMax, binToMs(Math.min(bMax, b + 1)));
      } else {
        let b = b0;
        while (b > bMin && (peaks[b] ?? 0) < threshold) b--;
        if ((peaks[b] ?? 0) >= threshold) end = Math.min(endMax, binToMs(Math.min(bMax, b + 1)));
      }
    }

    refined.push({
      ...word,
      start: Math.max(prevEnd, Math.min(start, end)),
      end: Math.max(start, Math.min(nextStart, end)),
    });
  }

  return refined;
}
