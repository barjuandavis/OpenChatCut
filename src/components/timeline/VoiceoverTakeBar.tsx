import { useEffect, useRef } from 'react';
import type { TrackId } from '../../editor/types';
import { useT } from '../../i18n/locale';
import type { VoiceoverMarker } from './timelineTypes';
import { HEADER_W, RULER_H } from './timelineUtil';

/** The take being recorded, growing from its punch-in at recording speed. */
export function VoiceoverTakeBar({ marker, trackIds, rowHeightOf, px, fps }: {
  marker: VoiceoverMarker; trackIds: readonly TrackId[]; rowHeightOf: (id: TrackId) => number; px: number; fps: number;
}) {
  const t = useT();
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    const paint = () => {
      const seconds = ((marker.stoppedAt ?? performance.now()) - marker.startedAt) / 1000;
      if (barRef.current) barRef.current.style.width = `${Math.max(2, seconds * fps * px)}px`;
      if (marker.stoppedAt === undefined) raf = requestAnimationFrame(paint);
    };
    paint();
    return () => cancelAnimationFrame(raf);
  }, [marker, px, fps]);
  const row = marker.trackId ? trackIds.indexOf(marker.trackId) : -1;
  const isNewTrack = row < 0;
  const top = RULER_H + (isNewTrack ? trackIds : trackIds.slice(0, row)).reduce((sum, id) => sum + rowHeightOf(id), 0);
  const height = rowHeightOf(trackIds[row] ?? '');
  return (
    <>
      {/* Every audio track is busy here: show the row the new track will take. */}
      {isNewTrack && <div aria-hidden style={{ height }} />}
      <div ref={barRef} className="cc-voiceover-take" aria-hidden
        style={{ left: HEADER_W + marker.punchIn * px, top: top + 3, height: height - 6 }}>
        <span>{marker.stoppedAt !== undefined ? t('Unsaved take') : isNewTrack ? t('Recording to a new track…') : t('Recording…')}</span>
      </div>
    </>
  );
}
