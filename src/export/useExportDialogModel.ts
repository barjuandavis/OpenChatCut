import { useEffect, useMemo, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import type { CaptionsData } from '../captions/types';
import type { IconName } from '../components/icons';
import {
  captionTrackEntries,
  type ProjectDoc,
  type TimelineItem,
  type TimelineState,
  type TrackId,
} from '../editor/types';
import { useT } from '../i18n/locale';
import { sanitizeFileName } from '../media/fileName';
import {
  DEFAULT_CUSTOM_BITRATE_MBPS,
  requestedVideoBitrateBps,
  resolveVideoBitrateBps,
  type VideoBitrateMode,
} from './bitrate';
import type { BackgroundExportJob, ExportJobStore } from './backgroundExportStore';
import type { ExportFailure } from './exportFailure';
import { browserScaledExportDimensions } from './browserExport';
import {
  EXPORT_FPS_OPTIONS,
  EXPORT_RESOLUTIONS,
  nearestExportFps,
  type ExportResolution,
} from './mediaSettings';
import {
  defaultBitrateModeForQuality,
  exportResolutionForCanvas,
  getQualityMode,
  setQualityMode,
  subscribeQualityMode,
  type QualityMode,
} from '../media/qualityPolicy';
import type { ExportDestination } from './exportDestination';
import { exportMediaExtension } from './exportMediaExtension';
import { loadServerCapabilities } from './exportRoutePlanner';
import type { ExportDelivery, ExportEncoderPreference, ExportEngineInfo, ExportEngineReason } from './exportWorkflowTypes';
import {
  effectiveIncludeMg,
  useExportWorkflow,
  type ExportProgress,
  type ExportQaUiState,
  type ExportTab,
  type RenderEngine,
} from './useExportWorkflow';

export const EXPORT_TABS = [
  { key: 'video', label: 'Final video', summary: 'MP4 / WebM', icon: 'film' },
  { key: 'audio', label: 'Audio mix', summary: 'MP3', icon: 'music' },
  { key: 'mg', label: 'Motion layers', summary: 'ProRes 4444', icon: 'sparkles' },
  { key: 'subtitles', label: 'Caption file', summary: 'SRT / TXT', icon: 'captions' },
  { key: 'xml', label: 'Edit project', summary: 'FCPXML', icon: 'clipboard' },
  { key: 'jianying', label: 'JianYing Draft', summary: 'CapCut / JianYing', icon: 'video' },
] as const satisfies ReadonlyArray<{ key: ExportTab; label: string; summary: string; icon: IconName }>;

export const EXPORT_ACTION_LABELS: Record<ExportTab, string> = {
  video: 'Export video',
  audio: 'Extract audio',
  mg: 'Export motion layers',
  subtitles: 'Download captions',
  xml: 'Create edit project',
  jianying: 'Export JianYing Draft',
};

export const EXPORT_FPS = [...EXPORT_FPS_OPTIONS];
export const EXPORT_RESOLUTION_OPTIONS = Object.keys(EXPORT_RESOLUTIONS) as ExportResolution[];
export const DEFAULT_INCLUDE_MG = true;

export type ExportVideoCodec = 'h264' | 'vp8' | 'prores';

export interface ExportVideoSettings {
  codec: ExportVideoCodec;
  setCodec: Dispatch<SetStateAction<ExportVideoCodec>>;
  resolution: ExportResolution;
  setResolution: Dispatch<SetStateAction<ExportResolution>>;
  fps: number;
  setFps: Dispatch<SetStateAction<number>>;
  bitrateMode: VideoBitrateMode;
  setBitrateMode: Dispatch<SetStateAction<VideoBitrateMode>>;
  customBitrateMbps: number;
  setCustomBitrateMbps: Dispatch<SetStateAction<number>>;
  dimensions: { width: number; height: number };
  resolvedBitrate: number;
  requestedBitrate: number | undefined;
  encoderPreference: ExportEncoderPreference;
  setEncoderPreference: Dispatch<SetStateAction<ExportEncoderPreference>>;
  availableH264Encoders: ExportEngineInfo[];
  defaultH264Encoder: ExportEngineInfo | null;
}

export interface ExportSubtitleSettings {
  tracks: Array<{ id: TrackId; captions: CaptionsData | null }>;
  trackId: string;
  setTrackId: Dispatch<SetStateAction<string>>;
  format: 'srt' | 'txt';
  setFormat: Dispatch<SetStateAction<'srt' | 'txt'>>;
  captions: CaptionsData | null;
}

export interface ExportWorkflowModel {
  autoQaEnabled: boolean;
  busy: string | null;
  cancelExport: () => void;
  /** The viewed export failed or was cancelled after rendering; its file can be saved without rendering. */
  canResave: boolean;
  chooseDestination: () => Promise<void>;
  choosingDestination: boolean;
  delivery: ExportDelivery | null;
  destination: ExportDestination;
  engineInfo: ExportEngineInfo | null;
  engineReason: ExportEngineReason;
  clock: number;
  error: string | null;
  failure: ExportFailure | null;
  jobs: readonly BackgroundExportJob[];
  progress: ExportProgress | null;
  qa: ExportQaUiState | null;
  renderEngine: RenderEngine;
  /** The timeline or settings changed since the viewed render was made. */
  outdated: boolean;
  resave: () => Promise<void>;
  resetFeedback: () => void;
  revealSaved: () => Promise<void>;
  selectedJobId: string | null;
  dismissJob: (jobId: string) => Promise<void>;
  clearFinishedJobs: () => Promise<void>;
  /** A start, save or dismissal is being set up; further clicks are ignored. */
  starting: boolean;
  cancelJob: (jobId: string) => void;
  viewJob: (jobId: string | null) => void;
  run: () => Promise<void>;
  toggleAutoQa: (enabled: boolean) => void;
}

export interface ExportDialogModel {
  tab: ExportTab;
  setTab: Dispatch<SetStateAction<ExportTab>>;
  video: ExportVideoSettings;
  subtitles: ExportSubtitleSettings;
  nleFormat: 'fcp_xml' | 'fcp_xml_resolve';
  setNleFormat: Dispatch<SetStateAction<'fcp_xml' | 'fcp_xml_resolve'>>;
  includeMg: boolean;
  setIncludeMg: Dispatch<SetStateAction<boolean>>;
  mgItems: TimelineItem[];
  base: string;
  outputName: string;
  videoSummary: string;
  workflow: ExportWorkflowModel;
  disabled: boolean;
  qualityMode: QualityMode;
  setQualityMode: (mode: QualityMode) => void;
}

const ENCODER_PREF_STORAGE_KEY = 'cc.exportEncoder.v1';

function loadEncoderPreference(): ExportEncoderPreference {
  try {
    const saved = globalThis.localStorage?.getItem(ENCODER_PREF_STORAGE_KEY);
    if (
      saved === 'auto'
      || saved === 'h264_videotoolbox'
      || saved === 'h264_nvenc'
      || saved === 'h264_qsv'
      || saved === 'h264_amf'
      || saved === 'h264_vaapi'
      || saved === 'libx264'
    ) {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'auto';
}

function useVideoSettings(state: TimelineState, qualityMode: QualityMode): ExportVideoSettings {
  const [codec, setCodec] = useState<ExportVideoCodec>('h264');
  const [resolution, setResolution] = useState<ExportResolution>(() => exportResolutionForCanvas(state, qualityMode));
  const [fps, setFps] = useState(() => nearestExportFps(state.fps));
  const [bitrateMode, setBitrateMode] = useState<VideoBitrateMode>(() => defaultBitrateModeForQuality(qualityMode));
  const [customBitrateMbps, setCustomBitrateMbps] = useState(DEFAULT_CUSTOM_BITRATE_MBPS);
  const [encoderPreference, setEncoderPreferenceState] = useState<ExportEncoderPreference>(loadEncoderPreference);
  const [availableH264Encoders, setAvailableH264Encoders] = useState<ExportEngineInfo[]>([]);
  const [defaultH264Encoder, setDefaultH264Encoder] = useState<ExportEngineInfo | null>(null);
  const setEncoderPreference: Dispatch<SetStateAction<ExportEncoderPreference>> = (next) => {
    setEncoderPreferenceState((current) => {
      const value = typeof next === 'function' ? next(current) : next;
      try { globalThis.localStorage?.setItem(ENCODER_PREF_STORAGE_KEY, value); } catch { /* ignore */ }
      return value;
    });
  };
  useEffect(() => {
    const controller = new AbortController();
    void loadServerCapabilities(controller.signal).then((caps) => {
      if (controller.signal.aborted) return;
      if (caps.h264) setDefaultH264Encoder(caps.h264);
      const encoders = Array.isArray(caps.h264Encoders) && caps.h264Encoders.length > 0
        ? caps.h264Encoders
        : caps.h264 ? [caps.h264] : [];
      if (encoders.length > 0) {
        setAvailableH264Encoders(encoders);
        setEncoderPreferenceState((current) => {
          if (current === 'auto' || encoders.some((candidate) => candidate.id === current)) return current;
          try { globalThis.localStorage?.setItem(ENCODER_PREF_STORAGE_KEY, 'auto'); } catch { /* ignore */ }
          return 'auto';
        });
      }
    }).catch(() => {});
    return () => controller.abort();
  }, []);
  // Re-apply quality defaults when the user toggles balanced ↔ master.
  useEffect(() => {
    setResolution(exportResolutionForCanvas({ width: state.width, height: state.height }, qualityMode));
    setBitrateMode(defaultBitrateModeForQuality(qualityMode));
    // Master quality keeps ProRes available but does not force it (file size).
    setCodec((current) => (qualityMode !== 'master' && current === 'prores' ? 'h264' : current));
  }, [qualityMode, state.width, state.height]);
  const dimensions = browserScaledExportDimensions(state, resolution);
  const bitrateInput = { mode: bitrateMode, ...dimensions, fps, customMbps: customBitrateMbps };
  const resolvedBitrate = resolveVideoBitrateBps(bitrateInput);
  // ProRes is mezzanine: remotion ignores bitrate; do not send a false target.
  const requestedBitrate = codec === 'prores' ? undefined : requestedVideoBitrateBps(bitrateInput);
  return {
    codec, setCodec, resolution, setResolution, fps, setFps, bitrateMode, setBitrateMode,
    customBitrateMbps, setCustomBitrateMbps, dimensions,
    resolvedBitrate,
    requestedBitrate,
    encoderPreference,
    setEncoderPreference,
    availableH264Encoders,
    defaultH264Encoder,
  };
}

function useSubtitleSettings(state: TimelineState): ExportSubtitleSettings {
  const tracks = useMemo(() => captionTrackEntries(state).filter((entry) => entry.captions), [state]);
  const [trackId, setTrackId] = useState(tracks[0]?.id ?? '');
  const [format, setFormat] = useState<'srt' | 'txt'>('srt');
  useEffect(() => {
    if (!tracks.some((entry) => entry.id === trackId)) setTrackId(tracks[0]?.id ?? '');
  }, [tracks, trackId]);
  return {
    tracks,
    trackId,
    setTrackId,
    format,
    setFormat,
    captions: tracks.find((entry) => entry.id === trackId)?.captions ?? null,
  };
}

function outputName(base: string, tab: ExportTab, video: ExportVideoSettings, subtitles: ExportSubtitleSettings, nleFormat: 'fcp_xml' | 'fcp_xml_resolve', mgOutput: string): string {
  if (tab === 'video') {
    return `${base}.${exportMediaExtension('video', video.codec)}`;
  }
  if (tab === 'audio') return `${base}.mp3`;
  if (tab === 'subtitles') return `${base}.${subtitles.format}`;
  if (tab === 'xml') return `${base}-${nleFormat === 'fcp_xml_resolve' ? 'resolve' : 'premiere'}.fcpxml`;
  if (tab === 'jianying') return `${base}-jianying`;
  return mgOutput;
}

export function useExportDialogModel({ state, project, projectId, projectName, exportJobs, onClose }: {
  state: TimelineState;
  project: ProjectDoc;
  projectId: string;
  projectName: string;
  exportJobs: ExportJobStore;
  onClose: () => void;
}): ExportDialogModel {
  const t = useT();
  const [tab, setTab] = useState<ExportTab>('video');
  const qualityMode = useSyncExternalStore(subscribeQualityMode, getQualityMode, getQualityMode);
  const video = useVideoSettings(state, qualityMode);
  const subtitles = useSubtitleSettings(state);
  const [nleFormat, setNleFormat] = useState<'fcp_xml' | 'fcp_xml_resolve'>('fcp_xml');
  const [includeMg, setIncludeMg] = useState(DEFAULT_INCLUDE_MG);
  const mgItems = useMemo(() => state.items.filter((item) => item.kind === 'motion-graphic'), [state.items]);
  const includeAvailableMg = effectiveIncludeMg(includeMg, mgItems);
  const base = sanitizeFileName(projectName, 'export');
  const workflow = useExportWorkflow({
    state, project, timelineId: project.activeTimelineId, projectId, projectName, base, tab, codec: video.codec, resolution: video.resolution,
    fps: video.fps, requestedVideoBitrate: video.requestedBitrate, encoderPreference: video.encoderPreference,
    subtitleFormat: subtitles.format, subtitleCaptions: subtitles.captions,
    nleFormat, includeMg: includeAvailableMg, mgItems, onClose,
  }, exportJobs);
  const name = outputName(base, tab, video, subtitles, nleFormat, t('{n} transparent MOV files', { n: mgItems.length }));
  const qualityTag = qualityMode === 'master' ? ` · ${t('Master quality')}` : '';
  const codecLabel = video.codec === 'prores'
    ? 'MOV · ProRes 422 HQ'
    : video.codec === 'h264' ? 'MP4 · H.264' : 'WebM · VP8';
  const rateLabel = video.codec === 'prores'
    ? t('Mezzanine')
    : `${(video.resolvedBitrate / 1_000_000).toFixed(1)} Mbps`;
  const videoSummary = `${codecLabel} · ${video.dimensions.width}×${video.dimensions.height} · ${video.fps} fps · ${rateLabel}${qualityTag}`;
  const disabled = !!workflow.busy
    || (tab === 'subtitles' && !subtitles.captions)
    || (tab === 'mg' && mgItems.length === 0);
  return {
    tab, setTab, video, subtitles, nleFormat, setNleFormat, includeMg, setIncludeMg,
    mgItems, base, outputName: name, videoSummary, workflow, disabled,
    qualityMode, setQualityMode,
  };
}
