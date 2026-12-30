import { audibleTranscriptSegments } from '../editor/audioTranscriptGuard';
import type { TimelineItem } from '../editor/types';
import { itemEditOpts, itemWindow, keptSegments, type KeptSegment } from '../transcript/edit';
import { isWordDriven } from '../transcript/types';

/**
 * The source spans a transcript-edited clip plays, placed from `item.startFrame`,
 * always at 1x. Null means the clip plays its media straight through.
 * Must stay in step with AudioClip (editor/TimelineMediaLayer.tsx).
 */
export function playedWaveformSegments(
  item: TimelineItem,
  fps: number,
  sourceDurationInFrames?: number,
): KeptSegment[] | null {
  if (!isWordDriven(item)) return null;
  return audibleTranscriptSegments(
    keptSegments(item.transcript, new Set(item.deletedWordIdx ?? []), fps, item.startFrame, {
      ...itemEditOpts(item),
      window: itemWindow(item),
    }),
    {
      durationInFrames: item.durationInFrames,
      deletedWordCount: item.deletedWordIdx?.length ?? 0,
      sourceDurationInFrames,
    },
  );
}

/** Everything playedWaveformSegments reads apart from the clip's position, trim and length. */
const EDIT_FIELDS = [
  'transcript', 'transcriptStale', 'deletedWordIdx', 'silenceFrames', 'gapCapsMs',
  'transcriptPlayOrder', 'cutPadFrames', 'continuousAudio',
] as const satisfies ReadonlyArray<keyof TimelineItem>;

export function sameTranscriptEdits(a: TimelineItem, b: TimelineItem): boolean {
  return EDIT_FIELDS.every((field) => a[field] === b[field]);
}
