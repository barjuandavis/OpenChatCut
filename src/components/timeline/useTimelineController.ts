import {
  startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { theme } from '../../theme';
import {
  captionOverlayVisible, captionsOnTrack, defaultTrackId, selectedIdsOf,
  timelineTrackIds, trackAlias, trackKind, type TimelineItem, type TrackId,
} from '../../editor/types';
import { slipPreview as buildSlipPreview } from '../../editor/slip';
import { usePersistedState } from '../../hooks/usePersistedState';
import type { FxClip } from './ClipContextMenu';
import { captionsForTrack } from '../../captions/captionTrack';
import {
  captionSelectionKey, captionSelectionsInFrameRange, resolveCaptionSelection,
  type CaptionSelectionRef,
} from '../../captions/captionSelection';
import {
  moveTimelineSelectionByDelta, type TimelineSelectionMovePreview,
} from '../../captions/captionGroupMove';
import {
  createCaptionTimelineClipboard, createCaptionTrackFromClipboard,
  type CaptionTimelineClipboard,
} from '../../captions/captionTimelineClipboard';
import { newManualCaptions } from '../../captions/manualCaptions';
import { createFrameCoalescer, type FrameCoalescer } from './frameCoalescer';
import { useTimelineShortcuts } from './useTimelineShortcuts';
import { useTimelinePointer } from './useTimelinePointer';
import { normalizedAudioOffsetFrame } from '../../audio/normalizeAudio';
import { isWordDriven } from '../../transcript/types';
import { usePlayheadPaint, type AudibleAudioItem } from './usePlayheadPaint';
import { useTimelineZoomController } from './useTimelineZoomController';
import { timelineFitTotalFrames } from './timelineFitRange';
import {
  seekTimelineFromPointer, timelineGestureHasDragged, timelinePointerShouldSeek,
  timelineSeekFrameAtClientX,
} from './timelineSeek';
import { collectTimelineSnapPoints, sortTimelineSnapPoints, type SnapHold } from '../../editor/snap';
import {
  HOVER_SETTLE_MS, snapHoverFrame, snapScrubFrame, trackPointerSpeed, type PointerSpeed,
} from './timelineHeadSnap';
import { isTimelineDragOverChat } from './timelineChatDrop';
import {
  HEADER_W, MAX_ROW, MIN_ROW, RULER_H, TRACK_ROW, buildTimelineIndexes,
  rulerMajorSeconds, rulerMinorCount, timelineContentWidth, timelineFrameWindow, timelinePinnedItemIds,
  type EditMode,
} from './timelineUtil';
import {
  emitSelectionRef, itemRef, timerangeRef, useSelectionRefMode,
} from '../../agent/selection-refs';
import { getLocale, useT } from '../../i18n/locale';
import type { TimelineProps } from './timelineTypes';
import { useTimelineTrackMenus } from './useTimelineTrackMenus';
import { useTimelineMediaActions } from './useTimelineMediaActions';

type HoverPointer = Pick<ReactPointerEvent, 'clientX' | 'altKey'>;

export function useTimelineController({
  state, commands, snapping, setSnapping, playerRef, projectId, shortcutApiRef,
  onReviewItem, onSlipPreview, onHoverPreviewFrameChange,
  selectedCaptions = [], onSelectCaption = () => {}, onMarqueeCaptionSelect = () => {},
  onDropExternalFiles,
}: TimelineProps) {
  const t = useT();
  const locale = getLocale();
  const total = useMemo(() => timelineFitTotalFrames(state), [state]);
  const empty = total === 0;
  const liveStateRef = useRef(state);
  liveStateRef.current = state;
  const trackIds = timelineTrackIds(state);
  const indexes = useMemo(
    () => buildTimelineIndexes(state),
    [state],
  );
  const innerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const seekGestureRef = useRef<{
    pointerId: number;
    button: number;
    startX: number;
    startY: number;
    dragged: boolean;
    /** Frame the hover guide showed at pointer-down; null when there was none (touch, playback). */
    hoverFrame: number | null;
  } | null>(null);
  const [hoverPreviewFrame, setHoverPreviewFrame] = useState<number | null>(null);
  const hoverPreviewFrameRef = useRef<number | null>(null);
  /** Snap target the hover guide or the scrubbed playhead is locked onto. */
  const [headSnapFrame, setHeadSnapFrame] = useState<number | null>(null);
  const scrubSnapHold = useRef<SnapHold | null>(null);
  const pointerSpeed = useRef<PointerSpeed | null>(null);
  const [captionSelectionMovePreview, setCaptionSelectionMovePreview] = useState<TimelineSelectionMovePreview | null>(null);
  const captionClipboardRef = useRef<CaptionTimelineClipboard | null>(null);
  const timelineId = (state as { id?: string }).id;
  const commitTimelineSelectionMove = useCallback((
    itemIds: readonly string[],
    captionSelections: readonly CaptionSelectionRef[],
    deltaFrames: number,
  ) => {
    setCaptionSelectionMovePreview(null);
    if (!deltaFrames) return;
    const current = liveStateRef.current;
    const next = moveTimelineSelectionByDelta(current, itemIds, captionSelections, deltaFrames);
    if (next !== current) commands.applyState(next);
  }, [commands]);
  const { zoom, setZoom, zoomBy, fitToView, pixelsPerFrame: px, trackScale } =
    useTimelineZoomController({
      scrollRef, totalFrames: total, fps: state.fps, projectId, timelineId,
      getPlayheadFrame: () => playheadRef.current,
    });
  const metaOf = (id: TrackId) => {
    const kind = trackKind(state, id);
    const color = kind === 'caption' ? theme.trackCaption
      : kind === 'video' ? theme.trackVideo
        : trackAlias(state, id) === 'A1' ? theme.trackAudioA1 : theme.trackAudioA2;
    return { kind, color };
  };
  // Playhead drawing machine: rAF frame direct drawing + Player watchdog + breakpoint resume (usePlayheadPaint)
  // Marking mode: expose the audible audio item at a playhead frame so the
  // playhead / marker placement can follow the media element's own clock during
  // playback (see usePlayheadPaint). Audio items are the source of truth for
  // beat marking; video timelines keep the wall-clock behavior.
  const getAudibleItem = useCallback((playheadFrame: number): AudibleAudioItem | null => {
    const s = liveStateRef.current;
    const audible = s.items.find((it) =>
      it.kind === 'audio' && !!it.src && (it.volume ?? 1) > 0
      && playheadFrame >= it.startFrame && playheadFrame < it.startFrame + it.durationInFrames
      && !s.tracks?.[it.track]?.muted && !s.tracks?.[it.track]?.hidden,
    );
    // A word-driven clip plays reordered/cut source spans, so its media clock is not linear in
    // timeline frames: leave the playhead on the Player's frame clock.
    if (!audible || isWordDriven(audible)) return null;
    return {
      startFrame: audible.startFrame,
      playbackRate: audible.playbackRate ?? 1,
      srcInFrame: Math.max(0, (audible.srcInFrame ?? 0) - normalizedAudioOffsetFrame(audible)),
      src: audible.normalizedAudioSrc
        ?? audible.processedAudioSrc
        ?? ((audible.denoisedSrc && (audible.denoiseStrength ?? 0) >= 100) ? audible.denoisedSrc : audible.src!),
    };
  }, []);
  const {
    playheadRef, playheadLineRef, toolbarTimecodeRef, rulerTimecodeRef,
    paintPlayhead, setTimecodePreviewFrame, playing,
  } =
    usePlayheadPaint({ playerRef, projectId, timelineId, fps: state.fps, total, px, getAudibleItem });
  // editing mode (Selection V / Blade B / Trim N / Pen P). selection =
  // drag/move; blade = click a clip to cut it there; trim = edge-trim ripples
  // following clips; pen = draw opacity keyframes on the selected clip.
  const [editMode, setEditMode] = usePersistedState<EditMode>('cc.editMode', 'selection');
  // insert = push later clips when dropping library media; overwrite = place without shift
  const [placeMode, setPlaceMode] = usePersistedState<'insert' | 'overwrite'>('cc.placeMode', 'overwrite');
  const captionsVisible = captionOverlayVisible(state);
  const {
    captionMenu, setCaptionMenu, trackMenu, setTrackMenu, transitionMenu, setTransitionMenu,
    captionError, setCaptionError, duckMenu, setDuckMenu,
    moveCaptionCue, openCaptionTrackMenu, openDuckTrackMenu,
    closeTrackDrillMenu, backFromTrackDrillMenu,
  } = useTimelineTrackMenus({ state, commands, t });
  const toggleCaptions = (trackId: TrackId) => {
    const current = captionsOnTrack(state, trackId);
    if (current) { commands.updateCaptions({ enabled: !current.enabled }, trackId); return; }
    const captions = captionsForTrack(state, trackId);
    commands.setCaptions(captions ?? newManualCaptions(), trackId);
  };
  // selection mode: clicks/drags pick REFERENCES for the chat
  // instead of editing — clip click → item ref, ruler click → timepoint, drag
  // over ruler/lanes → timerange. Editing gestures are untouched when off.
  const pickMode = useSelectionRefMode();
  /** Clips and caption cues whose range + track lane intersect the marquee. */
  const selectionInMarquee = (left: number, top: number, right: number, bottom: number) => {
    const f0 = frameFromClientX(left);
    const f1 = frameFromClientX(right);
    const lo = Math.min(f0, f1);
    const hi = Math.max(f0, f1);
    const r = innerRef.current?.getBoundingClientRect();
    if (!r) return { itemIds: [], captionSelections: [] };
    const hitTracks = new Set<TrackId>();
    let y = r.top + RULER_H;
    for (const t of trackIds) {
      const h = rowHeightOf(t);
      if (bottom > y && top < y + h) hitTracks.add(t);
      y += h;
    }
    const itemIds = state.items
      .filter((it) => {
        if (!hitTracks.has(it.track)) return false;
        if (state.tracks?.[it.track]?.locked) return false;
        const end = it.startFrame + it.durationInFrames;
        return end > lo && it.startFrame < hi;
      })
      .map((it) => it.id);
    const captionSelections = [...hitTracks].flatMap((trackId) => {
      if (trackKind(state, trackId) !== 'caption' || state.tracks?.[trackId]?.locked) return [];
      const captions = captionsOnTrack(state, trackId);
      return captions
        ? captionSelectionsInFrameRange(trackId, captions, state.items, state.fps, lo, hi)
        : [];
    });
    return { itemIds, captionSelections };
  };
  // clip right-click menu + effect clipboard (copy effect/paste effect)
  const [ctxMenu, setCtxMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [fxClip, setFxClip] = useState<FxClip | null>(null);
  const addSelectionToChat = (selection: { items: TimelineItem[]; captions: CaptionSelectionRef[] }) => {
    const references = [
      ...selection.items.map((item) => itemRef(item, state)),
      ...selection.captions.flatMap((captionSelection) => {
        const resolved = resolveCaptionSelection(state, captionSelection);
        if (!resolved) return [];
        const cue = resolved.target.cue;
        const startFrame = Math.max(0, Math.round(cue.start * state.fps / 1000));
        const endFrame = Math.max(startFrame + 1, Math.round(cue.end * state.fps / 1000));
        const base = timerangeRef(startFrame, endFrame, state, { trackId: resolved.trackId });
        return [{ ...base, id: `caption:${captionSelectionKey(captionSelection) ?? base.id}`, name: `Captions: ${cue.text}` }];
      }),
    ];
    for (const reference of references) emitSelectionRef(reference);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-cc-chat-composer]')?.focus());
  };
  const [viewport, setViewport] = useState({ scrollLeft: 0, clientWidth: 0 });
  const innerW = timelineContentWidth(total, px, viewport.clientWidth);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    let last = { scrollLeft: 0, clientWidth: 0 };
    const measure = () => {
      raf = 0;
      const next = { scrollLeft: el.scrollLeft, clientWidth: el.clientWidth };
      // Also keeps the observer's initial callback from turning the transition below urgent.
      if (last.scrollLeft === next.scrollLeft && last.clientWidth === next.clientWidth) return;
      last = next;
      setViewport(next);
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(measure); };
    // The first measure turns an empty window into every visible clip. As a plain layout-effect
    // update React would mount them all in one blocking task; a transition mounts them in slices.
    startTransition(measure);
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    el.addEventListener('scroll', schedule, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      el.removeEventListener('scroll', schedule);
    };
  }, []);
  const visibleWindow = useMemo(
    () => timelineFrameWindow(viewport.scrollLeft, viewport.clientWidth, px),
    [px, viewport.clientWidth, viewport.scrollLeft],
  );

  // equal-height tracks; scale via Alt+wheel. (collapse UI removed — always full row)
  // Duck role is set via agent edit_track / track menu — not permanent track-header widgets.
  const rowHeightOf = (_id: TrackId) => {
    return Math.max(MIN_ROW, Math.min(MAX_ROW * trackScale, TRACK_ROW * trackScale));
  };
  const tracksHeight = trackIds.reduce((sum, id) => sum + rowHeightOf(id), 0);
  const majorSec = rulerMajorSeconds(px, state.fps);
  const majorFrames = Math.max(1, Math.round(majorSec * state.fps));
  const minorDivs = rulerMinorCount(majorSec) + 1; // subdivisions between majors
  const minorFrames = Math.max(1, Math.round(majorFrames / minorDivs));
  const minorTicksPerMajor = Math.max(1, Math.round(majorFrames / minorFrames) - 1);
  const rulerSpanFrames = Math.max(total, Math.ceil((innerW - HEADER_W) / Math.max(px, 0.001)));

  const frameFromClientX = (clientX: number): number => {
    const r = innerRef.current?.getBoundingClientRect();
    if (!r) return 0;
    return Math.max(0, Math.round((clientX - r.left - HEADER_W) / px));
  };
  const trackFromClientY = (clientY: number): TrackId => {
    const r = innerRef.current?.getBoundingClientRect();
    if (!r) return defaultTrackId(state, 'video') ?? defaultTrackId(state, 'audio') ?? '';
    let y = clientY - r.top - RULER_H;
    for (const t of trackIds) {
      y -= rowHeightOf(t);
      if (y < 0) return t;
    }
    return trackIds[trackIds.length - 1] ?? '';
  };

  const copyCaptionSelections = (selections = selectedCaptions): boolean => {
    const clipboard = createCaptionTimelineClipboard(selections.flatMap((selection) => {
      const cue = resolveCaptionSelection(state, selection)?.target.cue;
      return cue ? [{ text: cue.text, start: cue.start, end: cue.end }] : [];
    }));
    if (!clipboard) return false;
    captionClipboardRef.current = clipboard;
    return true;
  };
  const pasteCaptionClipboard = (): boolean => {
    const captions = createCaptionTrackFromClipboard(
      captionClipboardRef.current,
      playheadRef.current * 1000 / state.fps,
    );
    if (!captions) return false;
    const trackId = `track_${crypto.randomUUID()}`;
    commands.batch([
      { type: 'track.create', track: { id: trackId, kind: 'caption', name: t('Copy captions') } },
      { type: 'setCaptions', captions, track: trackId },
    ], t('Paste captions'));
    return true;
  };

  // Pointer state machine: fragment drag/crop, blank frame selection, pen point drag, reference picking (useTimelinePointer)
  const pointer = useTimelinePointer({
    state, commands, editMode, snapping, pickMode, px,
    playheadRef, scrollRef, frameFromClientX, trackFromClientY, selectionInMarquee,
    selectedCaptions, onMarqueeCaptionSelect,
    isOverChatComposer: (clientX, clientY) => {
      const composer = document.querySelector<HTMLElement>('[data-cc-chat-composer]');
      return composer ? isTimelineDragOverChat(clientX, clientY, composer.getBoundingClientRect()) : false;
    },
    onDropSelectionToChat: (selection) => {
      const itemsById = new Map(state.items.map((item) => [item.id, item]));
      addSelectionToChat({
        items: selection.itemIds.flatMap((id) => {
          const item = itemsById.get(id);
          return item ? [item] : [];
        }),
        captions: selection.captionSelections,
      });
    },
  });
  const { drag, marquee, pickDrag, startPick, onPointerMove, onPointerUp, onPointerCancel } = pointer;
  const activeSelectionMovePreview: TimelineSelectionMovePreview | null = captionSelectionMovePreview ?? (
    drag?.mode === 'move' && pointer.dragSelection.captionSelections.length > 0
      ? {
          itemIds: pointer.dragSelection.itemIds,
          captionSelections: pointer.dragSelection.captionSelections,
          deltaFrames: drag.deltaF,
        }
      : null
  );
  const activeSlipPreview = useMemo(
    () => drag?.mode === 'slip' ? buildSlipPreview(state, drag.id, drag.deltaF) : null,
    [drag, state],
  );
  useEffect(() => {
    onSlipPreview?.(activeSlipPreview);
  }, [activeSlipPreview, onSlipPreview]);
  useEffect(() => () => onSlipPreview?.(null), [onSlipPreview]);

  const {
    relinkInputRef, trackInsertInputRef, clipJob, setClipJob,
    libDropTarget, setLibDropTarget, beginRelink, relinkFile,
    beginTrackInsert, insertTrackFiles, exportMg, convertToVideo,
    applyLibraryToClip, applyLibraryToTrack,
  } = useTimelineMediaActions({
    state, commands, liveStateRef, onDropExternalFiles, placeMode, t,
  });

  const seekPointerFrame = (frame: number) => {
    const clamped = Math.max(0, Math.min(frame, total - 1));
    seekTimelineFromPointer(playerRef.current, clamped, paintPlayhead);
  };

  // Only what the timeline draws: item-scoped markers (beats, scenes) have no pin on the ruler.
  // Targets past the last frame are out of reach for both heads; the end edge of the
  // last clip clamps to the last real frame, so guide, head and seek all agree.
  const headSnapPoints = useMemo(() => sortTimelineSnapPoints(
    collectTimelineSnapPoints(
      { ...state, markers: state.markers?.filter((marker) => marker.scope === 'project') }, {},
    ).filter((point) => point.frame <= total),
  ), [state, total]);
  const clampSnap = (frame: number | null) => frame === null ? null : Math.max(0, Math.min(frame, total - 1));

  const seekTo = (clientX: number, bypassSnap: boolean) => {
    clearHoverPreview();
    const frame = frameFromClientX(clientX);
    const { snapAt, hold } = snapping && !bypassSnap
      ? snapScrubFrame(frame, headSnapPoints, px, scrubSnapHold.current)
      : { snapAt: null, hold: null };
    scrubSnapHold.current = hold;
    setHeadSnapFrame(clampSnap(snapAt));
    seekPointerFrame(snapAt ?? frame);
  };
  const endScrub = () => {
    scrubSnapHold.current = null;
    setHeadSnapFrame(null);
  };

  const seekFrame = (f: number, exactTimecode = false) => {
    const c = Math.max(0, Math.min(f, total - 1));
    playerRef.current?.seekTo(c);
    paintPlayhead(c, exactTimecode);
  };

  const frameAtClientX = (clientX: number) => {
    const rect = innerRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return timelineSeekFrameAtClientX(clientX, {
      contentLeft: rect.left,
      headerWidth: HEADER_W,
      pixelsPerFrame: px,
      totalFrames: total,
    });
  };
  // Hover updates are coalesced to one per animation frame, the way the drag
  // path in useTimelinePointer already is. The browser delivers each pointer
  // report in its own task, so without this the timeline, the timecode and the
  // preview panel all committed once per report — measured at 890 DOM mutations
  // over 60 moves, against 200 once coalesced.
  const hoverFrames = useRef<FrameCoalescer<HoverPointer> | null>(null);
  hoverFrames.current ??= createFrameCoalescer<HoverPointer>(requestAnimationFrame, cancelAnimationFrame);
  const hoverSettleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelHoverUpdate = useCallback(() => {
    clearTimeout(hoverSettleTimer.current);
    hoverFrames.current?.cancel();
  }, []);
  const clearHoverPreview = () => {
    cancelHoverUpdate();
    pointerSpeed.current = null;
    if (hoverPreviewFrameRef.current === null) return;
    hoverPreviewFrameRef.current = null;
    setHoverPreviewFrame(null);
    setHeadSnapFrame(null);
    setTimecodePreviewFrame(null);
    onHoverPreviewFrameChange?.(null);
  };
  const clearHoverPreviewRef = useRef(clearHoverPreview);
  clearHoverPreviewRef.current = clearHoverPreview;
  const applyHoverPreview = ({ clientX, altKey }: HoverPointer) => {
    const rawFrame = frameAtClientX(clientX);
    // Reference picking, the blade and the pen act on the raw frame, so their guide must not promise a snap.
    const canSnap = snapping && !altKey && !pickMode && editMode !== 'blade' && editMode !== 'pen';
    const snapAt = rawFrame !== null && canSnap
      ? clampSnap(snapHoverFrame(rawFrame, pointerSpeed.current?.pxPerSecond ?? Infinity, headSnapPoints, px))
      : null;
    setHeadSnapFrame(snapAt);
    const frame = snapAt ?? rawFrame;
    if (frame === hoverPreviewFrameRef.current) return;
    hoverPreviewFrameRef.current = frame;
    setHoverPreviewFrame(frame);
    setTimecodePreviewFrame(frame);
    onHoverPreviewFrameChange?.(frame);
  };
  const applyHoverPreviewRef = useRef(applyHoverPreview);
  applyHoverPreviewRef.current = applyHoverPreview;
  const updateHoverPreview = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Clearing stays synchronous: the moment a drag or playback starts, the
    // stale hover marker has to go, and dropping it a frame late is visible.
    if (playing || event.buttons !== 0 || drag || marquee || pickDrag) {
      clearHoverPreview();
      return;
    }
    pointerSpeed.current = trackPointerSpeed(pointerSpeed.current, event.clientX, event.timeStamp);
    const pointer = { clientX: event.clientX, altKey: event.altKey };
    hoverFrames.current?.schedule(pointer, applyHoverPreview);
    // A sweep that stops dead on a cut leaves the last measured speed high: re-evaluate at rest.
    clearTimeout(hoverSettleTimer.current);
    hoverSettleTimer.current = setTimeout(() => {
      if (pointerSpeed.current) pointerSpeed.current = { ...pointerSpeed.current, pxPerSecond: 0 };
      hoverFrames.current?.schedule(pointer, (latest) => applyHoverPreviewRef.current(latest));
    }, HOVER_SETTLE_MS);
  };
  // A scheduled frame or settle timer must not fire after unmount.
  useEffect(() => cancelHoverUpdate, [cancelHoverUpdate]);
  useEffect(() => {
    if (playing || drag || marquee || pickDrag) clearHoverPreviewRef.current();
  }, [playing, drag, marquee, pickDrag]);
  // What a click does just changed under a resting pointer: drop the guide until the next move.
  useEffect(() => clearHoverPreviewRef.current(), [editMode, pickMode, snapping]);
  const startSeekGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest('[data-timeline-track-lane], .cc-caption-track-lane')) return;
    // Settle a still-pending move, or a scroll/zoom under a resting pointer, so the
    // frame on screen at pointer-down is the one the click seeks to, and stays put until release.
    const hovering = hoverFrames.current?.pending || hoverPreviewFrameRef.current !== null;
    cancelHoverUpdate();
    if (hovering) applyHoverPreview(event);
    seekGestureRef.current = {
      pointerId: event.pointerId,
      button: event.button,
      startX: event.clientX,
      startY: event.clientY,
      dragged: false,
      hoverFrame: hoverPreviewFrameRef.current,
    };
  };
  const updateSeekGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = seekGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.dragged) return;
    gesture.dragged = timelineGestureHasDragged(
      gesture.startX,
      gesture.startY,
      event.clientX,
      event.clientY,
    );
  };
  const finishSeekGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = seekGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    seekGestureRef.current = null;
    if (!timelinePointerShouldSeek(gesture.button, pickMode, gesture.dragged)) return;
    const frame = gesture.hoverFrame ?? frameAtClientX(event.clientX);
    if (frame !== null) seekPointerFrame(frame);
  };
  useEffect(() => () => onHoverPreviewFrameChange?.(null), [onHoverPreviewFrameChange]);

  // blade (B): split the selected clip at the playhead. splitItem no-ops if the
  // playhead is outside the clip, so no guard needed here.
  const bladeSelected = () => { if (state.selectedId) commands.splitItem(state.selectedId, playheadRef.current); };
  // markers (manage_markers): add at the playhead + open its note editor
  const [editMarker, setEditMarker] = useState<string | null>(null);
  const markers = state.markers ?? [];
  // Shortcut API assembly + I/O interval/JKL shuttle/fragment clipboard (the whole machine is in useTimelineShortcuts)
  const { zoneIn, zoneOut } = useTimelineShortcuts({
    shortcutApiRef, state, commands, playerRef, playheadRef, total,
    seekFrame, paintPlayhead, setEditMode, setSnapping, fitToView, zoomBy,
    bladeSelected, setEditMarker, fxClip, setFxClip,
    copySelectedCaptions: copyCaptionSelections, pasteCaptionClipboard,
  });

  const editing = markers.find((m) => m.id === editMarker) ?? null;
  const selectedIds = selectedIdsOf(state);
  const pinnedItemIds = useMemo(() => timelinePinnedItemIds(
    selectedIds,
    [drag?.id, pointer.penDrag?.itemId, ctxMenu?.id, libDropTarget, pickDrag?.item?.id],
    state.transitions ?? [],
  ), [
    ctxMenu?.id, drag?.id, libDropTarget, pickDrag?.item?.id, pointer.penDrag?.itemId,
    selectedIds, state.transitions,
  ]);

  return {
    state, commands, playerRef, onReviewItem, onDropExternalFiles,
    selectedCaptions, onSelectCaption, onMarqueeCaptionSelect,
    t, locale, total, empty, trackIds, indexes, innerRef, scrollRef,
    relinkInputRef, trackInsertInputRef, seekGestureRef,
    hoverPreviewFrame, captionSelectionMovePreview, setCaptionSelectionMovePreview,
    commitTimelineSelectionMove, zoom, setZoom, px, trackScale, metaOf,
    playheadRef, playheadLineRef, toolbarTimecodeRef, rulerTimecodeRef,
    paintPlayhead, playing, editMode, placeMode, setPlaceMode, snapping,
    captionsVisible, captionMenu, setCaptionMenu, trackMenu, setTrackMenu, transitionMenu, setTransitionMenu,
    duckMenu, setDuckMenu, captionError, setCaptionError,
    moveCaptionCue, openCaptionTrackMenu, openDuckTrackMenu,
    closeTrackDrillMenu, backFromTrackDrillMenu, toggleCaptions,
    pickMode, addSelectionToChat, ctxMenu, setCtxMenu, fxClip, setFxClip, clipJob, setClipJob,
    beginRelink, relinkFile, beginTrackInsert, insertTrackFiles, exportMg, convertToVideo,
    innerW, visibleWindow, rowHeightOf, tracksHeight,
    majorFrames, minorFrames, minorTicksPerMajor, rulerSpanFrames,
    frameFromClientX, trackFromClientY, copyCaptionSelections, pasteCaptionClipboard,
    pointer, drag, marquee, pickDrag, startPick, onPointerMove, onPointerUp, onPointerCancel,
    activeSelectionMovePreview, libDropTarget, setLibDropTarget,
    applyLibraryToClip, applyLibraryToTrack, seekTo, endScrub, snapGuideFrame: drag ? drag.snapAt : headSnapFrame, seekFrame,
    clearHoverPreview, updateHoverPreview, startSeekGesture, updateSeekGesture, finishSeekGesture,
    markers, zoneIn, zoneOut, editing, editMarker, setEditMarker, pinnedItemIds,
  };
}
