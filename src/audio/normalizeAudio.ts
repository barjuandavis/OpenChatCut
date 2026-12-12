import { audibleTranscriptSegments } from '../editor/audioTranscriptGuard';
import { itemEditOpts, itemWindow, keptSegments } from '../transcript/edit';
import { hasOperationalTranscript } from '../transcript/types';
import { sourceFrameAt } from '../editor/sourceLimit';
import type { TimelineItem } from '../editor/types';

/** True when `after` can play audio that a normalization measured on `before` never saw. */
export function normalizationStale(before: TimelineItem, after: TimelineItem): boolean {
  return (before.playbackRate ?? 1) !== (after.playbackRate ?? 1)
    || sourceFrameAt(after, 0) < sourceFrameAt(before, 0)
    || sourceFrameAt(after, after.durationInFrames) > sourceFrameAt(before, before.durationInFrames)
    || before.transcript !== after.transcript || before.deletedWordIdx !== after.deletedWordIdx
    || before.silenceFrames !== after.silenceFrames || before.gapCapsMs !== after.gapCapsMs
    || before.transcriptPlayOrder !== after.transcriptPlayOrder || before.cutPadFrames !== after.cutPadFrames;
}

export async function normalizeClipAudio(item: TimelineItem, fps: number, sourceDurationInFrames?: number) {
  const segments = item.kind === 'audio' && hasOperationalTranscript(item)
    ? audibleTranscriptSegments(keptSegments(item.transcript, new Set(item.deletedWordIdx), fps, item.startFrame, {
      ...itemEditOpts(item), window: itemWindow(item),
    }), { durationInFrames: item.durationInFrames, deletedWordCount: item.deletedWordIdx?.length ?? 0, sourceDurationInFrames })
    : null;
  const response = await fetch('/api/normalize-audio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      src: item.processedAudioSrc ?? item.src,
      wet: item.processedAudioSrc ? undefined : item.denoisedSrc,
      strength: item.denoiseStrength,
      ranges: segments?.map(({ srcStartFrame, srcEndFrame }) => [srcStartFrame / fps, srcEndFrame / fps]),
      start: sourceFrameAt(item, 0) / fps,
      end: sourceFrameAt(item, item.durationInFrames) / fps,
    }),
  });
  if (!response.ok) throw new Error('Audio normalization failed');
  const { path } = await response.json();
  if (typeof path !== 'string' || !path.startsWith('/media/uploads/')) throw new Error('Missing audio file');
  return path;
}
