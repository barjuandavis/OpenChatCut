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
  serverScaledExportDimensions,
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
import { loadServerCapabilities, serverEncoders, type ServerCapabilities } from './exportRoutePlanner';
import { isBrowserVideoCodec, isEncoderForCodec, isMp4VideoCodec, VIDEO_CODEC_LABELS, VIDEO_ENCODERS, type ExportVideoCodec, type Mp4VideoCodec } from './videoEncoders';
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
  setEncoderPreference: (preference: ExportEncoderPreference) => void;
  /** For the selected codec; empty for one without a choice of encoder. */
  availableEncoders: ExportEngineInfo[];
  defaultEncoder: ExportEngineInfo | null;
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

/** H.264 keeps the key it had when it was the only codec with a choice of encoder. */
const encoderStorageKey = (codec: Mp4VideoCodec) => codec === 'h264' ? 'cc.exportEncoder.v1' : `cc.exportEncoder.${codec}.v1`;

type EncoderPreferences = Record<Mp4VideoCodec, ExportEncoderPreference>;

function loadEncoderPreferences(): EncoderPreferences {
  const load = (codec: Mp4VideoCodec): ExportEncoderPreference => {
    try {
      const saved = globalThis.localStorage?.getItem(encoderStorageKey(codec));
      if (isEncoderForCodec(codec, saved)) return saved;
    } catch {
      // ignore storage errors
    }
    return 'auto';
  };
  return { h264: load('h264'), h265: load('h265'), av1: load('av1') };
}

function saveEncoderPreference(codec: Mp4VideoCodec, preference: ExportEncoderPreference): void {
  try { globalThis.localStorage?.setItem(encoderStorageKey(codec), preference); } catch { /* ignore */ }
}

function useVideoSettings(state: TimelineState, qualityMode: QualityMode): ExportVideoSettings {
  const [codec, setCodec] = useState<ExportVideoCodec>('h264');
  const [resolution, setResolution] = useState<ExportResolution>(() => exportResolutionForCanvas(state, qualityMode));
  const [fps, setFps] = useState(() => nearestExportFps(state.fps));
  const [bitrateMode, setBitrateMode] = useState<VideoBitrateMode>(() => defaultBitrateModeForQuality(qualityMode));
  const [customBitrateMbps, setCustomBitrateMbps] = useState(DEFAULT_CUSTOM_BITRATE_MBPS);
  const [encoderPreferences, setEncoderPreferences] = useState(loadEncoderPreferences);
  const [capabilities, setCapabilities] = useState<ServerCapabilities>({});
  const availableEncoders = serverEncoders(capabilities, codec);
  const setEncoderPreference = (preference: ExportEncoderPreference) => {
    if (!isMp4VideoCodec(codec)) return;
    saveEncoderPreference(codec, preference);
    setEncoderPreferences((current) => ({ ...current, [codec]: preference }));
  };
  useEffect(() => {
    const controller = new AbortController();
    void loadServerCapabilities(controller.signal).then((caps) => {
      if (controller.signal.aborted) return;
      setCapabilities(caps);
      // A saved encoder that no longer works here (driver, GPU swap) goes back to automatic.
      setEncoderPreferences((current) => {
        const next = { ...current };
        for (const candidate of Object.keys(VIDEO_ENCODERS) as Mp4VideoCodec[]) {
          const encoders = serverEncoders(caps, candidate);
          if (next[candidate] === 'auto' || !encoders.length || encoders.some(({ id }) => id === next[candidate])) continue;
          saveEncoderPreference(candidate, 'auto');
          next[candidate] = 'auto';
        }
        return next;
      });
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
  // The two renderers reach a preset through different sizes; show the one this codec gets.
  const dimensions = isBrowserVideoCodec(codec)
    ? browserScaledExportDimensions(state, resolution)
    : serverScaledExportDimensions(state, resolution);
  const bitrateInput = { mode: bitrateMode, ...dimensions, fps, customMbps: customBitrateMbps };
  const resolvedBitrate = resolveVideoBitrateBps(bitrateInput);
  // ProRes is mezzanine: remotion ignores bitrate; do not send a false target.
  const requestedBitrate = codec === 'prores' ? undefined : requestedVideoBitrateBps(bitrateInput);
  return {
    codec, setCodec, resolution, setResolution, fps, setFps, bitrateMode, setBitrateMode,
    customBitrateMbps, setCustomBitrateMbps, dimensions,
    resolvedBitrate,
    requestedBitrate,
    encoderPreference: isMp4VideoCodec(codec) ? encoderPreferences[codec] : 'auto',
    setEncoderPreference,
    availableEncoders,
    defaultEncoder: (codec === 'h264' ? capabilities.h264 : availableEncoders[0]) ?? null,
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
  const codecLabel = video.codec === 'prores' ? 'MOV · ProRes 422 HQ'
    : video.codec === 'vp8' ? 'WebM · VP8' : `MP4 · ${VIDEO_CODEC_LABELS[video.codec]}`;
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
