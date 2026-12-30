import { memo, useMemo } from 'react';
import { playedWaveformSegments, sameTranscriptEdits } from '../../audio/waveformSegments';
import type { TimelineItem } from '../../editor/types';
import { filmstripBackground, peaksPath, useClipPreview } from '../../media/clipPreview';
import type { TimelineFrameWindow } from './timelineUtil';
import { clipMediaGeometry, type ClipMediaGeometry } from './clipMediaGeometry';

// Media preview layer within the clip: The video track displays thumbnail frame bars and the sound waves of the clip's own audio track.
// Data comes from /api/waveform, /api/filmstrip (see src/media/clipPreview.ts); geometry button
// srcIn/playbackRate/px mapping, so the frames and waves are in the right position after cropping, speed changing, and timeline scaling.
// The layer is under the label (z-index 0), the pointer is not blocked, and the drag/cropping feel remains unchanged.

const STRIP_RATIO = 0.62; // Video with sound: upper 62% frame bar, lower 38% sound wave

interface FilmstripStyle {
  backgroundImage: string;
  backgroundSize: string;
  backgroundPositionX: string;
}

function FilmstripLayer({ geometry, hasWave, strip }: {
  geometry: ClipMediaGeometry;
  hasWave: boolean;
  strip: FilmstripStyle;
}) {
  return (
    <div
      aria-hidden
      style={{
        position: 'absolute', left: geometry.leftPx, width: geometry.widthPx, top: 0,
        height: hasWave ? `${STRIP_RATIO * 100}%` : '100%',
        zIndex: 0, pointerEvents: 'none', overflow: 'hidden', opacity: 0.92,
        backgroundRepeat: 'no-repeat',
        ...strip,
      }}
    />
  );
}

function WaveLayer({ geometry, height, path, strip, video }: {
  geometry: ClipMediaGeometry;
  height: number;
  path: string;
  strip: boolean;
  video: boolean;
}) {
  return (
    <svg
      aria-hidden
      className={`cc-clip-wave${video ? ' on-video' : ''}`}
      viewBox={`0 0 ${geometry.widthPx.toFixed(1)} ${height.toFixed(1)}`}
      preserveAspectRatio="none"
      style={{
        position: 'absolute', left: geometry.leftPx, width: geometry.widthPx, bottom: 0,
        height: strip ? `${(1 - STRIP_RATIO) * 100}%` : '100%',
        zIndex: 0, pointerEvents: 'none', overflow: 'hidden',
      }}
    >
      <path d={path} />
    </svg>
  );
}

interface ClipMediaLayersProps {
  item: TimelineItem;
  px: number;
  /** The height of the fragment content area (px), the amplitude of the sound wave path is calculated based on it */
  height: number;
  fps: number;
  clipStartFrame: number;
  durationInFrames: number;
  srcInFrame: number;
  playbackRate: number;
  visibleWindow: TimelineFrameWindow;
  /** Length of the underlying media, when the pool knows it: the same value AudioClip gets. */
  sourceDurationInFrames?: number;
}

export const ClipMediaLayers = memo(function ClipMediaLayers({ item, px, fps, height, clipStartFrame, durationInFrames,
  srcInFrame, playbackRate, visibleWindow, sourceDurationInFrames }: ClipMediaLayersProps) {
  const preview = useClipPreview(item.src, item.kind, item.sourceRevision);
  const geometry = useMemo(() => clipMediaGeometry({
    clipStartFrame, durationInFrames, srcInFrame, playbackRate, px, visibleWindow,
  }), [clipStartFrame, durationInFrames, srcInFrame, playbackRate, px, visibleWindow.startFrame, visibleWindow.endFrame]);

  const isVideo = item.kind === 'video';
  const strip = useMemo(() => (
    preview && geometry && height > 0 && isVideo
      ? filmstripBackground(preview, {
          px, fps, srcInFrame: geometry.srcInFrame, playbackRate,
        })
      : null
  ), [preview, geometry, height, isVideo, px, fps, playbackRate]);

  const hasWave = Boolean(preview && preview.peaks.length > 0);
  const waveH = strip && hasWave ? Math.max(6, height * (1 - STRIP_RATIO)) : height;
  // Placed from the clip's left edge, so moving the clip does not recompute them.
  const segments = useMemo(() => playedWaveformSegments(
    { ...item, startFrame: 0, srcInFrame, durationInFrames },
    fps,
    sourceDurationInFrames,
  ), [item, srcInFrame, durationInFrames, fps, sourceDurationInFrames]);
  const d = useMemo(() => {
    if (!preview || !geometry || height <= 0 || !hasWave) return '';
    if (!segments) {
      return peaksPath(preview, {
        widthPx: geometry.widthPx, height: waveH, fps,
        srcInFrame: geometry.srcInFrame, durationInFrames: geometry.durationInFrames, playbackRate,
      });
    }
    return segments.flatMap((segment) => {
      const slice = clipMediaGeometry({
        clipStartFrame: clipStartFrame + segment.fromFrame, durationInFrames: segment.durFrames,
        srcInFrame: segment.srcStartFrame, playbackRate: 1, px, visibleWindow,
      });
      return slice ? [peaksPath(preview, {
        widthPx: slice.widthPx, height: waveH, fps,
        srcInFrame: slice.srcInFrame, durationInFrames: slice.durationInFrames, playbackRate: 1,
        xOffset: segment.fromFrame * px + slice.leftPx - geometry.leftPx,
      })] : [];
    }).join(' ');
  }, [preview, geometry, height, hasWave, segments, waveH, fps, playbackRate,
    clipStartFrame, px, visibleWindow]);

  if (!preview || !geometry || height <= 0) return null;

  return (
    <>
      {strip && <FilmstripLayer geometry={geometry} hasWave={hasWave} strip={strip} />}
      {d && <WaveLayer geometry={geometry} height={waveH} path={d} strip={!!strip} video={isVideo} />}
    </>
  );
}, (prev, next) => (
  prev.item.src === next.item.src
  && prev.item.kind === next.item.kind
  && prev.item.sourceRevision === next.item.sourceRevision
  && sameTranscriptEdits(prev.item, next.item)
  && prev.px === next.px
  && prev.height === next.height
  && prev.fps === next.fps
  && prev.clipStartFrame === next.clipStartFrame
  && prev.durationInFrames === next.durationInFrames
  && prev.srcInFrame === next.srcInFrame
  && prev.playbackRate === next.playbackRate
  && prev.sourceDurationInFrames === next.sourceDurationInFrames
  && prev.visibleWindow.startFrame === next.visibleWindow.startFrame
  && prev.visibleWindow.endFrame === next.visibleWindow.endFrame
));
