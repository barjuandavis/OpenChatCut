import type { RefObject } from 'react';
import type { PlayerRef } from '@remotion/player';
import type { Tpl } from '../../types';
import type { SelectedPreviewStatus } from '../../gl/previewAdapter';
import type { SlipPlan, SlipResult } from '../../editor/slip';
import type {
  ClipCaptionAnchor,
  ClipEffect,
  ClipFilters,
  ClipFocusWindow,
  ClipMotionPreset,
  ClipTransform,
  KeyframeEasing,
  KeyframeProp,
  TimelineItem,
  TransitionItem,
  TransitionType,
  VoiceCleanup,
  ZoomEffect,
} from '../../editor/types';
import type { FlexCropEdge } from '../../editor/flexCrop';
import type { AudioRenderReceipt } from '../../audio/normalizeAudio';
import type { SelectedCaptionInspector } from '../../captions/captionSelection';
import type { CaptionsData } from '../../captions/types';
import type { GraphicInstance } from '../../graphic-host/types';

export interface FadePatch {
  fadeInFrames?: number;
  fadeOutFrames?: number;
}

export interface AutoGradeControlProps {
  busy: boolean;
  targetCount: number;
  previewCount: number;
  failedCount: number;
  selectedPreview: {
    filters: Required<Pick<ClipFilters, 'brightness' | 'contrast' | 'saturate'>>;
    bitDepth: number;
    hdr: boolean;
  } | null;
  onAnalyze: () => void | Promise<void>;
  onApply: () => void;
  onCancel: () => void;
}

export interface NormalizeAudioControlProps {
  busy: boolean;
  total: number;
  completed: number;
  failed: number;
  skipped: number;
  cancelling: boolean;
  error: string | null;
  onToggle: (items: readonly TimelineItem[], enabled: boolean) => Promise<void>;
  onCancel: () => void;
}

export interface VoiceCleanupControlProps {
  /** The change being rendered now, and the clips it is for. */
  pending: { itemIds: readonly string[]; patch: Partial<VoiceCleanup> } | null;
  onChange: (items: readonly TimelineItem[], patch: Partial<VoiceCleanup>) => Promise<void>;
  onCancel: () => void;
}

export interface InspectorPanelProps {
  templates: Tpl[];
  selectedItem: TimelineItem | null;
  selectedCaption?: SelectedCaptionInspector | null;
  onCaptionUpdate?: (patch: Partial<CaptionsData>) => void;
  selectedIds: readonly string[];
  selectedItems: readonly TimelineItem[];
  fps: number;
  canvasWidth: number;
  canvasHeight: number;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  onItemPropChange: (key: string, value: unknown) => void;
  /** Replaces the selected clip's declarative graphic: definition and all override maps. */
  onGraphicChange?: (next: GraphicInstance) => void;
  /** Pulls the media pool's current definition into the selected clip, keeping compatible edits. */
  onSyncGraphicFromAsset?: () => void;
  normalizeAudio?: NormalizeAudioControlProps;
  voiceCleanup?: VoiceCleanupControlProps;
  onItemVolumeChange: (volume: number) => void;
  onItemFadeChange: (fade: FadePatch) => void;
  onItemMotionChange?: (motion: { entrance?: ClipMotionPreset | null; exit?: ClipMotionPreset | null }) => void;
  onItemFocusWindowsChange?: (focusWindows: ClipFocusWindow[] | null) => void;
  captionCues?: ReadonlyArray<{ trackId: string; cueIndex: number; text: string; startFrame: number }>;
  onItemAnchorChange?: (anchor: ClipCaptionAnchor | null) => void;
  onSyncAnchoredMotion?: () => void;
  onItemTransformChange: (patch: ClipTransform) => void;
  onItemCropChange: (edge: FlexCropEdge, value: number) => void;
  onItemFiltersChange: (patch: ClipFilters) => void;
  backgroundFillAvailable?: boolean;
  onItemBackgroundFillChange?: (enabled: boolean, strength?: number) => void;
  onApplyBackgroundFillToAll?: (strength: number) => void;
  autoGrade?: AutoGradeControlProps;
  onItemZoomChange: (patch: Partial<ZoomEffect> | null) => void;
  onItemEffectsChange: (effects: ClipEffect[]) => void;
  selectedPreviewStatuses?: readonly SelectedPreviewStatus[];
  onItemSpeedChange?: (rate: number) => void;
  slipPlan?: SlipPlan | null;
  onItemSlip?: (deltaInFrames: number) => SlipResult;
  onProcessedAudio?: (item: TimelineItem, receipt: AudioRenderReceipt | undefined) => void | Promise<void>;
  onNormalizeLoudness?: () => void | Promise<void>;
  onIsolateVoice?: (action: 'apply' | 'clear', strength?: number) => void | Promise<void>;
  getPlayhead: () => number;
  onSetReframeKeyframe: (frame: number, focalPointX: number, focalPointY: number, magnification: number) => void;
  onRemoveReframeKeyframe: (frame: number) => void;
  onSetItemKeyframe: (prop: KeyframeProp, frame: number, value: number, easing?: KeyframeEasing) => void;
  onRemoveItemKeyframe: (prop: KeyframeProp, frame: number) => void;
  onResetItemKeyframes: (props: readonly KeyframeProp[]) => void;
  onSeek: (frame: number) => void;
  transition: TransitionItem | null;
  onAddTransition: (type: TransitionType) => void;
  onSetTransition: (patch: Partial<TransitionItem>) => void;
  onRemoveTransition: () => void;
  playerRef: RefObject<PlayerRef | null>;
  historyGesture: { begin: () => void; end: () => void };
}
