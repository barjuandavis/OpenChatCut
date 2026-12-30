// Keyframe diamonds along the bottom edge of a clip, in every edit mode except pen (which draws its
// own value curve). Click seeks to the keyframe; dragging one on a selected clip retimes it.
import { useEffect, useMemo, useState, type PointerEvent } from 'react';
import type { EditorCommands } from '../../editor/store';
import type { TimelineItem } from '../../editor/types';
import {
  layoutClipKeyframeMarkers, retimeClipKeyframesActions,
  type ClipKeyframeMarker, type ClipKeyframeMarkerKind,
} from './clipKeyframeMarkers';
import { timelineGestureHasDragged } from './timelineSeek';

const LOOK: Record<ClipKeyframeMarkerKind, { size: number; background: string }> = {
  keyframe: { size: 7, background: '#ffd866' },
  zoom: { size: 7, background: '#ffd866' },
  graphic: { size: 6, background: '#7fd8e8' },
};
const CENTER_FROM_BOTTOM = 6;

interface Press {
  marker: ClipKeyframeMarker;
  startX: number;
  startY: number;
  canRetime: boolean;
  moved: boolean;
  frame: number;
}

export function ClipKeyframesBar({
  item, markers, px, width, visibleLeft, visibleRight, selected, locked, interactive, commands, onSeekFrame,
}: {
  item: TimelineItem;
  markers: readonly ClipKeyframeMarker[];
  /** Pixels per clip-local frame. */
  px: number;
  width: number;
  /** On-screen part of the clip, in clip-local px. */
  visibleLeft: number;
  visibleRight: number;
  selected: boolean;
  locked: boolean;
  /** False in modes where a press on the clip means something else (blade, slip, reference picking). */
  interactive: boolean;
  commands: EditorCommands;
  onSeekFrame?: (frame: number) => void;
}) {
  const [press, setPress] = useState<Press | null>(null);
  const { inset, roomy, placed } = useMemo(() => layoutClipKeyframeMarkers(markers, px, width), [markers, px, width]);
  const live = interactive && roomy;

  const pressed = press !== null;
  useEffect(() => {
    if (!pressed) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setPress(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pressed]);

  const advance = (current: Press, event: PointerEvent): Press => {
    const moved = current.moved
      || timelineGestureHasDragged(current.startX, current.startY, event.clientX, event.clientY);
    const frame = moved && current.canRetime
      ? current.marker.frame + Math.round((event.clientX - current.startX) / px)
      : current.marker.frame;
    return { ...current, moved, frame };
  };

  return placed.map(({ marker, x }) => {
    const dragged = press?.marker.kind === marker.kind && press.marker.frame === marker.frame ? press : null;
    const canRetime = marker.kind === 'keyframe' && selected && !locked;
    const center = dragged?.moved
      ? Math.max(inset, Math.min(width - inset, x + (dragged.frame - marker.frame) * px))
      : x;
    if (!dragged && (center < visibleLeft - inset || center > visibleRight + inset)) return null;
    const { size, background } = LOOK[marker.kind];
    return (
      <div
        // Keyed by the committed frame, so the pointer capture survives the drag.
        key={`${marker.kind}:${marker.frame}`}
        data-clip-keyframe={marker.kind}
        title={marker.title}
        onPointerDown={(event) => {
          // Right-click and additive selection belong to the clip underneath.
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          if (!selected) commands.selectItem(item.id);
          setPress({ marker, startX: event.clientX, startY: event.clientY, canRetime, moved: false, frame: marker.frame });
        }}
        onPointerMove={(event) => { if (dragged) setPress(advance(dragged, event)); }}
        onPointerUp={(event) => {
          if (!dragged) return;
          setPress(null);
          const end = advance(dragged, event);
          if (!end.moved) {
            // Runs after the timeline's own click-to-seek, which only knows the frame under the cursor.
            onSeekFrame?.(item.startFrame + marker.frame);
            return;
          }
          const actions = retimeClipKeyframesActions(item, marker.frame, end.frame);
          if (actions.length) commands.batch(actions, 'Move keyframes');
        }}
        onPointerCancel={() => setPress(null)}
        style={{
          position: 'absolute', left: center - size / 2, bottom: CENTER_FROM_BOTTOM - size / 2,
          width: size, height: size, boxSizing: 'border-box',
          background, border: '0.5px solid rgba(0,0,0,0.85)',
          transform: dragged?.moved && dragged.canRetime ? 'rotate(45deg) scale(1.25)' : 'rotate(45deg)',
          cursor: canRetime ? 'ew-resize' : 'pointer', pointerEvents: live ? undefined : 'none',
          zIndex: dragged ? 4 : 3, touchAction: 'none',
        }}
      />
    );
  });
}
