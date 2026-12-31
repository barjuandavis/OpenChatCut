import type { TimelineState } from './types';
import { selectedIdsOf } from './types';
import { fitTimelineItems } from './clipFit';
import { reconcileTransitions } from './transitionReconcile';
import { introducesTrackOverlap } from './trackCollision';
import { removeItemsWithGroups } from './linkGroups';
import type { Action } from './reducerActions';
import { TRANSITION_RECONCILING_ACTIONS } from './reducerActions';
import { applyClipAction } from './reducerClipActions';
import { applyTrackAction, magnetiseTracks } from './reducerTrackActions';
import { applyTranscriptAction } from './reducerTranscriptActions';
import { OVERLAP_GUARDED_ACTIONS, remapSplitTransitionEndpoints, splitTimelineItem } from './reducerOverwrite';
import { remapSplitTimelineCaptionReferences } from '../captions/reconcileSources';
import { normalizationStale } from '../audio/normalizeAudio';

// A normalized WAV carries one gain measured over the clip's audible window. Once an
// edit lets the clip play audio outside that window, the gain can clip: drop the render but
// keep the setting on, so useEditorNormalizeAudio renders the new window.
function expireStaleNormalization(before: TimelineState, after: TimelineState): TimelineState {
  if (after.items === before.items || !after.items.some((item) => item.normalizedAudioSrc)) return after;
  const previous = new Map(before.items.map((item) => [item.id, item]));
  let changed = false;
  const items = after.items.map((item) => {
    const old = previous.get(item.id);
    if (!old || old === item || !item.normalizedAudioSrc
      || old.normalizedAudioSrc !== item.normalizedAudioSrc || !normalizationStale(old, item)) return item;
    changed = true;
    return { ...item, normalizedAudioSrc: undefined, normalizedAudioStartFrame: undefined, normalizeAudioPending: true as const };
  });
  return changed ? { ...after, items } : after;
}

const sameFields = (a: object, b: object) => {
  const keys = Object.keys(a) as (keyof typeof a)[];
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};

/**
 * Close the gaps on magnetised tracks after an edit that started from `before`.
 * Returns null when the edit must be rejected, and `before` itself when packing
 * undid the whole edit (so history records no phantom step).
 */
export function settleMagnets<T extends TimelineState>(before: T, edited: T): T | null {
  if (edited.items === before.items && edited.tracks === before.tracks) return edited;
  const packed = magnetiseTracks(edited);
  // An unpackable result rejects the edit - unless the timeline was already unpackable
  // (imported or restored document), where rejecting would freeze every later edit.
  if (!packed) return magnetiseTracks(before) ? null : edited;
  if (packed === edited) return edited;
  if (packed.tracks === before.tracks && packed.items.length === before.items.length
    && packed.items.every((item, index) => sameFields(item, before.items[index]))) return before;
  return packed.transitions?.length
    ? { ...packed, transitions: reconcileTransitions(packed.items, packed.transitions) }
    : packed;
}

// `magnetise: false` is for the steps of a batch: its planner computed every frame
// against the pre-batch timeline, so gaps close once, after the last step.
export const reduce = (s: TimelineState, a: Action): TimelineState => reduceStep(s, a, true);

export function reduceStep(s: TimelineState, a: Action, magnetise: boolean): TimelineState {
  const applied = expireStaleNormalization(s, fitTimelineItems(applyAction(s, a)));
  const guarded = OVERLAP_GUARDED_ACTIONS.has(a.type) && introducesTrackOverlap(s, applied)
    ? s
    : applied;
  const next = magnetise ? settleMagnets(s, guarded) : guarded;
  if (!next) return s;
  if (!next.transitions?.length || (next === guarded && !TRANSITION_RECONCILING_ACTIONS.has(a.type))) return next;
  // Reference-stability contract: a no-op (or rejected) action must return the
  // original state, or historyReduce records a phantom undo step and clears redo.
  const reconciled = reconcileTransitions(next.items, next.transitions);
  return reconciled === next.transitions ? next : { ...next, transitions: reconciled };
}

function applyAction(s: TimelineState, a: Action): TimelineState {
  const delegated = applyClipAction(s, a)
    ?? applyTrackAction(s, a, reduce)
    ?? applyTranscriptAction(s, a);
  if (delegated) return delegated;
  switch (a.type) {
    case 'remove':
      return removeItemsWithGroups(s, [a.id], a.ripple);
    case 'split': {
      const item = s.items.find((candidate) => candidate.id === a.id);
      if (!item || s.tracks?.[item.track]?.locked
        || !a.newId || s.items.some((candidate) => candidate.id === a.newId)
        || !Number.isFinite(a.atFrame)) return s;
      // The frame domain is integral (snap, collision, timecode all assume it);
      // a fractional cut point from a tool call must not enter the document.
      const atFrame = Math.round(a.atFrame);
      if (atFrame <= item.startFrame
        || atFrame >= item.startFrame + item.durationInFrames) return s;
      const [left, right] = splitTimelineItem(s, item, atFrame, a.newId);
      return remapSplitTimelineCaptionReferences({
        ...s,
        items: s.items.flatMap((candidate) => candidate.id === a.id ? [left, right] : [candidate]),
        transitions: remapSplitTransitionEndpoints(s.transitions, item.id, right.id),
      }, item.id, right.id);
    }
    case 'select': {
      if (a.id === null) return { ...s, selectedId: null, selectedIds: [] };
      const mode = a.mode ?? 'replace';
      let ids = selectedIdsOf(s);
      if (mode === 'replace') ids = [a.id];
      else if (mode === 'toggle') {
        ids = ids.includes(a.id) ? ids.filter((id) => id !== a.id) : [...ids, a.id];
      } else if (mode === 'add') {
        if (!ids.includes(a.id)) ids = [...ids, a.id];
      }
      // drop ids that no longer exist
      const live = new Set(s.items.map((it) => it.id));
      ids = ids.filter((id) => live.has(id));
      return { ...s, selectedIds: ids, selectedId: ids[ids.length - 1] ?? null };
    }
    case 'selectMany': {
      const live = new Set(s.items.map((it) => it.id));
      const ids = a.ids.filter((id) => live.has(id));
      return { ...s, selectedIds: ids, selectedId: ids[ids.length - 1] ?? null };
    }
    case 'selectAll': {
      const ids = s.items.map((it) => it.id);
      return { ...s, selectedIds: ids, selectedId: ids[ids.length - 1] ?? null };
    }
    case 'setFullState':
      return a.state; // atomic commit of a proposal's result (one history step)
    default:
      return s;
  }
}
