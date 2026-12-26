import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { PlayerRef } from '@remotion/player';
import type { EditorCommands } from '../../editor/store';
import type { TimelineState, TrackId } from '../../editor/types';
import type { SlipPreview } from '../../editor/slip';
import type { CaptionSelectOptions, CaptionSelectionRef } from '../../captions/captionSelection';
import type { TimelineShortcutApi } from '../../shortcuts/timelineApi';

/** A voiceover that reached the project. */
export interface VoiceoverTake {
  assetId: string;
  startFrame: number;
  durationInFrames: number;
  /** false = only in the media library, because another timeline is open now. */
  placed: boolean;
}

/** The take being recorded, drawn on the timeline as a growing bar. */
export interface VoiceoverMarker {
  punchIn: number;
  /** null = it will land on a new audio track. */
  trackId: TrackId | null;
  /** performance.now() clock. */
  startedAt: number;
  stoppedAt?: number;
}

export interface TimelineProps {
  state: TimelineState;
  commands: EditorCommands;
  /** Magnetic snapping (S): edges lock to guides. Owned by the editor so the preview canvas shares it. */
  snapping: boolean;
  setSnapping: Dispatch<SetStateAction<boolean>>;
  /** projectFrameRateLock(doc): why the project frame rate is fixed, or null while it can change */
  frameRateLock?: string | null;
  playerRef: RefObject<PlayerRef | null>;
  /** project id for playhead continuity across reloads */
  projectId?: string;
  /** Upload a recorded voiceover and place it exactly at startFrame. Rejects when it could not be saved. */
  onRecordVoiceover?: (file: File, at: { startFrame: number; timelineId?: string }) => Promise<VoiceoverTake>;
  /** Filled by Timeline so Editor can bind the global shortcut dispatcher. */
  shortcutApiRef?: RefObject<TimelineShortcutApi | null>;
  onReviewItem?: (request: { itemId: string; frame: number; clientX: number; clientY: number }) => void;
  onSlipPreview?: (preview: SlipPreview | null) => void;
  /** Read-only frame under the pointer; never mutates the formal playhead. */
  onHoverPreviewFrameChange?: (frame: number | null) => void;
  selectedCaptions?: CaptionSelectionRef[];
  onSelectCaption?: (selection: CaptionSelectionRef | null, options?: CaptionSelectOptions) => void;
  onMarqueeCaptionSelect?: (
    selections: CaptionSelectionRef[],
    options: { additive: boolean; preserveWithItems: boolean },
  ) => void;
  onDropExternalFiles?: (files: File[], trackId: TrackId, startFrame: number) => void;
}
