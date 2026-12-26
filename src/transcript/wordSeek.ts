import { sourceFramesToTimelineFrames, sourceWindowForTimelineRange } from '../editor/sourceLimit';
import { itemEditOpts, itemWindow, keptSegments, type MediaWindowItem } from './edit';
import { msToFrame, type TranscriptWord } from './types';

/** Clip fields needed to project a source word onto the timeline. */
interface WordSeekItem extends MediaWindowItem {
  kind: string;
  transcript?: TranscriptWord[];
  deletedWordIdx?: number[];
  silenceFrames?: number;
  gapCapsMs?: Record<string, number>;
  transcriptPlayOrder?: number[];
  cutPadFrames?: number;
  continuousAudio?: true;
}

/**
 * Timeline frame where a SOURCE word starts playing inside this clip — the
 * same projection the render/caption layers use (word-edited audio = kept-segment
 * stream honoring deletions/silence/playOrder/trim window; everything else = continuous
 * [srcIn, srcIn+dur×rate) media window). Naive `startFrame + msToFrame(word.start)`
 * is WRONG whenever the clip was split/trimmed/edited/rate-stretched.
 * A word whose span touches a kept segment (e.g. a deleted word at a cut)
 * maps to the cut point where playback resumes; returns null only when the
 * word cannot be located in this clip's playback at all (outside the trim
 * window / inside a fully removed span).
 */
export function wordTimelineFrame(item: WordSeekItem, word: TranscriptWord, fps: number): number | null {
  const wS = msToFrame(word.start, fps);
  const wE = msToFrame(word.end, fps);
  if (item.kind !== 'audio' || item.continuousAudio) {
    const window = sourceWindowForTimelineRange(item, 0, item.durationInFrames);
    if (wE <= window.startFrame || wS >= window.endFrame) return null;
    const local = Math.round(sourceFramesToTimelineFrames(item, Math.max(wS, window.startFrame) - window.startFrame));
    return item.startFrame + Math.min(Math.max(0, local), Math.max(0, item.durationInFrames - 1));
  }
  const deleted = new Set(item.deletedWordIdx ?? []);
  const segs = keptSegments(item.transcript ?? [], deleted, fps, 0, { ...itemEditOpts(item), window: itemWindow(item) });
  const seg = segs.find((s) => wS >= s.srcStartFrame && wS < s.srcEndFrame)
    ?? segs.find((s) => wS <= s.srcEndFrame && wE >= s.srcStartFrame);
  if (!seg) return null;
  return item.startFrame + seg.fromFrame + (Math.max(wS, seg.srcStartFrame) - seg.srcStartFrame);
}
