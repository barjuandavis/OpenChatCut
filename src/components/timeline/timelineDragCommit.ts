import { trackKind, type TimelineItem, type TimelineState, type TrackId } from '../../editor/types';
import { expandSyncLockShifts, linkedItemIds, moveLockedItemIds } from '../../editor/linkGroups';
import { isMagnetisedTrack } from '../../editor/reducerTrackActions';
import { groupMoveIds, moveItemsByDelta } from '../../editor/multiSelect';
import { rateStretchItem } from '../../editor/rateStretch';
import { sourceFramesToTimelineFrames, sourceWindowForTimelineRange } from '../../editor/sourceLimit';
import type { EditorCommands } from '../../editor/store';
import { isWordDriven } from '../../transcript/types';
import type { Drag, EditMode } from './timelineUtil';
import { isWindowedMotionGraphic } from '../../editor/motionGraphicTime';

function isSourceTimedItem(item: TimelineItem): boolean {
  return item.kind === 'video' || item.kind === 'audio' || item.kind === 'sequence'
    || isWindowedMotionGraphic(item);
}

function sourceBacktrackFrames(item: TimelineItem, srcInFrame: number): number {
  const wordDriven = isWordDriven(item);
  return wordDriven ? srcInFrame : sourceFramesToTimelineFrames(item, srcInFrame);
}

/** True when the trimmed clip (or any linked partner) lives on a magnetised track. */
export function isMagnetisedTrimTarget(state: TimelineState, id: string): boolean {
  const linked = new Set(linkedItemIds(state, [id]));
  return state.items.some((item) => linked.has(item.id) && isMagnetisedTrack(state, item.track));
}

/**
 * The minimum (most-negative) delta the left handle may reach.
 * On non-magnetised tracks it stops at timeline zero and the nearest predecessor's right edge;
 * on magnetised tracks the left edge stays anchored and pushes downstream clips forward, so
 * it is bounded only by available earlier source frames across the clip and its linked partners.
 */
export function leftTrimFloor(
  state: TimelineState,
  id: string,
  baseStart: number,
  baseSrcIn: number,
  baseTrack: TrackId | undefined,
  editMode: EditMode,
): number {
  const target = state.items.find((item) => item.id === id);
  if (!target) return -baseStart;
  if (editMode !== 'rate-stretch' && isMagnetisedTrimTarget(state, id)) {
    let floor = -Infinity;
    const linked = new Set(linkedItemIds(state, [id]));
    for (const member of state.items) {
      if (!linked.has(member.id) || !isSourceTimedItem(member)) continue;
      const memberSrcIn = member.id === id ? baseSrcIn : (member.srcInFrame ?? 0);
      floor = Math.max(floor, -Math.floor(sourceBacktrackFrames(member, memberSrcIn)));
    }
    return floor;
  }
  let floor = -baseStart;
  if (isSourceTimedItem(target)) {
    floor = Math.max(floor, -Math.floor(sourceBacktrackFrames(target, baseSrcIn)));
  }
  return Math.max(floor, predecessorRightEdge(state, id, baseTrack, baseStart) - baseStart);
}

export interface MagnetisedTrimPreview {
  mode: 'trim-left' | 'trim-right';
  linkedIds: ReadonlySet<string>;
  deltaDur: number;
  deltaF: number;
  rippleShifts: ReadonlyMap<string, number>;
}

/** Clips that travel with the gesture. Where they were is no snap target: a linked pair would stick to its own old place. */
export function gestureSnapExcludeIds(
  state: TimelineState,
  id: string,
  mode: Drag['mode'],
  selectedIds: readonly string[],
  editMode: EditMode,
): string[] {
  if (mode === 'move') return moveLockedItemIds(state, selectedIds.includes(id) ? selectedIds : [id]);
  if (editMode === 'rate-stretch') return [id];
  return isMagnetisedTrimTarget(state, id) ? magnetisedTrimSnapExcludeIds(state, id) : linkedItemIds(state, [id]);
}

/** The lane change a move would commit, or null when it stays on (or falls back to) its own lane. */
export function dragTrackShift(
  state: TimelineState,
  from: TrackId,
  to: TrackId | undefined,
): { from: TrackId; to: TrackId } | null {
  return to && to !== from && trackKind(state, to) === trackKind(state, from) && !state.tracks?.[to]?.locked
    ? { from, to }
    : null;
}

/** All item IDs that move or resize during a magnetised trim (excluded from snap targets). */
export function magnetisedTrimSnapExcludeIds(state: TimelineState, id: string): string[] {
  const linkedIds = new Set(linkedItemIds(state, [id]));
  const linkedMembers = state.items.filter((item) => linkedIds.has(item.id));
  const initialShifts = new Map<string, number>();
  for (const item of state.items) {
    if (linkedIds.has(item.id)) continue;
    if (linkedMembers.some((member) =>
      item.track === member.track && item.startFrame >= member.startFrame + member.durationInFrames)) {
      initialShifts.set(item.id, 1);
    }
  }
  const expanded = expandSyncLockShifts(state, initialShifts, true) ?? initialShifts;
  return [...linkedIds, ...expanded.keys()];
}

/** Live neighbor-shift preview while trimming a clip on a magnetised track. */
export function computeMagnetisedTrimPreview(
  state: TimelineState,
  drag: Drag | null,
  editMode: EditMode,
): MagnetisedTrimPreview | null {
  if (!drag || (drag.mode !== 'trim-left' && drag.mode !== 'trim-right') || editMode === 'rate-stretch') {
    return null;
  }
  if (!isMagnetisedTrimTarget(state, drag.id)) return null;
  const linkedIds = new Set(linkedItemIds(state, [drag.id]));
  const linkedMembers = state.items.filter((item) => linkedIds.has(item.id));
  const zeroPreview: MagnetisedTrimPreview = {
    mode: drag.mode,
    linkedIds,
    deltaDur: 0,
    deltaF: 0,
    rippleShifts: new Map(),
  };
  if (linkedMembers.some((member) => state.tracks?.[member.track]?.locked)) return zeroPreview;
  const nextDur = drag.mode === 'trim-left'
    ? Math.max(1, drag.baseDur - drag.deltaF)
    : Math.max(1, drag.baseDur + drag.deltaF);
  const deltaDur = nextDur - drag.baseDur;
  if (deltaDur === 0) return zeroPreview;
  if (linkedMembers.some((member) => member.durationInFrames + deltaDur < 1)) return zeroPreview;
  const initialShifts = new Map<string, number>();
  for (const item of state.items) {
    if (linkedIds.has(item.id)) continue;
    if (linkedMembers.some((member) =>
      item.track === member.track && item.startFrame >= member.startFrame + member.durationInFrames)) {
      initialShifts.set(item.id, deltaDur);
    }
  }
  const rippleShifts = expandSyncLockShifts(state, initialShifts, true);
  if (!rippleShifts) return zeroPreview;
  for (const item of state.items) {
    const delta = rippleShifts.get(item.id);
    if (delta === undefined) continue;
    if (linkedIds.has(item.id) || state.tracks?.[item.track]?.locked || item.startFrame + delta < 0) {
      return zeroPreview;
    }
  }
  const clampedDeltaF = drag.mode === 'trim-left' ? -deltaDur : deltaDur;
  return { mode: drag.mode, linkedIds, deltaDur, deltaF: clampedDeltaF, rippleShifts };
}

/**
 * The right edge of the nearest same-track clip that ends at or before `baseStart`.
 * Used to clamp a left-extend trim so the dragged edge never overlaps its predecessor
 * (which would be rolled back by the overlap guard and "bounce" on release).
 */
export function predecessorRightEdge(state: TimelineState, id: string, track: TrackId | undefined, baseStart: number): number {
  let rightEdge = -Infinity;
  for (const item of state.items) {
    if (item.id === id || item.track !== track) continue;
    const end = item.startFrame + item.durationInFrames;
    if (end > baseStart) continue;
    if (end > rightEdge) rightEdge = end;
  }
  return rightEdge;
}

function commitMoveGesture(state: TimelineState, commands: EditorCommands, drag: Drag) {
  const { id, baseStart, deltaF, targetTrack, baseTrack } = drag;
  const validTrack = !!targetTrack
    && trackKind(state, targetTrack) === trackKind(state, baseTrack)
    && !state.tracks?.[targetTrack]?.locked;
  const track = validTrack ? targetTrack : baseTrack;
  if (deltaF === 0 && track === baseTrack) return;
  const ids = groupMoveIds(state, id);
  if (ids.length === 1) {
    commands.moveItem(id, { startFrame: Math.max(0, baseStart + deltaF), track });
    return;
  }
  const next = moveItemsByDelta(
    state,
    ids,
    deltaF,
    track !== baseTrack ? { from: baseTrack, to: track } : null,
  );
  if (next !== state) commands.applyState(next);
}

function commitTrimGesture(
  state: TimelineState,
  commands: EditorCommands,
  drag: Drag,
  editMode: EditMode,
) {
  const { id, mode, baseStart, baseDur, baseSrcIn, deltaF, baseTrack } = drag;
  if (editMode === 'rate-stretch') {
    const next = rateStretchItem(state, id, mode === 'trim-left' ? 'left' : 'right', deltaF);
    if (next !== state) commands.applyState(next);
    return;
  }
  const magnetised = isMagnetisedTrimTarget(state, id);
  if (mode === 'trim-left') {
    const target = state.items.find((item) => item.id === id);
    if (!target) return;
    const sourceTimed = isSourceTimedItem(target);
    const wordDriven = isWordDriven(target);
    const earliestDelta = leftTrimFloor(state, id, baseStart, baseSrcIn, baseTrack, editMode);
    const delta = Math.max(Math.min(deltaF, baseDur - 1), earliestDelta);
    if (delta === 0) return;
    const timing = {
      startFrame: magnetised ? baseStart : baseStart + delta,
      durationInFrames: baseDur - delta,
      ...(sourceTimed ? {
        srcInFrame: wordDriven
          ? sourceWindowForTimelineRange(
              { srcInFrame: baseSrcIn, playbackRate: 1 },
              delta,
              baseDur - delta,
            ).startFrame
          : sourceWindowForTimelineRange(
              { ...target, srcInFrame: baseSrcIn },
              delta,
              baseDur - delta,
            ).startFrame,
      } : {}),
      ...(magnetised ? { ripple: true } : {}),
    };
    commands.setItemTiming(id, timing);
    return;
  }
  const durationInFrames = Math.max(1, baseDur + deltaF);
  const actual = durationInFrames - baseDur;
  if (actual === 0) return;
  if (magnetised) {
    commands.setItemTiming(id, { durationInFrames, ripple: true });
    return;
  }
  if (editMode !== 'trim') {
    commands.setItemTiming(id, { durationInFrames });
    return;
  }
  const clipEnd = baseStart + baseDur;
  const items = state.items.map((item) =>
    item.id === id ? { ...item, durationInFrames }
      : item.track === baseTrack && item.startFrame >= clipEnd
        ? { ...item, startFrame: item.startFrame + actual }
        : item);
  commands.applyState({ ...state, items });
}

export function commitTimelineDragGesture(
  state: TimelineState,
  commands: EditorCommands,
  drag: Drag,
  editMode: EditMode,
) {
  if (drag.mode === 'slip') {
    if (Math.abs(drag.deltaF) >= 1e-6) commands.slipItem(drag.id, drag.deltaF);
  } else if (drag.mode === 'move') commitMoveGesture(state, commands, drag);
  else commitTrimGesture(state, commands, drag, editMode);
}
