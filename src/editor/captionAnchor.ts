import { segmentWords } from '../captions/segmenter';
import type { CaptionsData } from '../captions/types';
import { visibleRectOf } from './layouts';
import type { ClipCaptionAnchor, TimelineItem, TimelineState } from './types';
import { captionOverlayVisible, captionTrackEntries, isVisualItemKind } from './types';
import type { AtomicAction } from './reducerActions';

export interface CaptionCueSpan {
  trackId: string;
  cueIndex: number;
  text: string;
  startFrame: number;
  endFrame: number;
}

export interface ResolvedCaptionAnchor {
  trackId: string;
  cueIndex: number;
  cueText: string;
  cueStartFrame: number;
  targetStartFrame: number;
}

/** Extract timed caption cue spans from a CaptionsData track (supports standalone words or translation cues). */
export function captionCuesFromData(
  trackId: string,
  captions: CaptionsData | null | undefined,
  fps: number,
): CaptionCueSpan[] {
  if (!captions || !captions.enabled) return [];
  const rate = fps > 0 ? fps : 30;
  const offset = captions.offsetFrames ?? 0;
  if (captions.words?.length) {
    const words = captions.words;
    const breaks = segmentWords(words, { wordsPerPage: captions.pacing === 'word' ? 1 : 6 });
    const pages: CaptionCueSpan[] = [];
    let startIdx = 0;
    const ends = breaks.length && breaks[breaks.length - 1] === words.length - 1
      ? breaks
      : [...breaks, words.length - 1];
    for (const endIdx of ends) {
      if (endIdx < startIdx) continue;
      const slice = words.slice(startIdx, endIdx + 1);
      startIdx = endIdx + 1;
      if (!slice.length) continue;
      const first = slice[0]!;
      const last = slice[slice.length - 1]!;
      pages.push({
        trackId,
        cueIndex: pages.length,
        text: slice.map((w) => w.text).join(' ').trim(),
        startFrame: Math.max(0, Math.round((first.start / 1000) * rate) + offset),
        endFrame: Math.max(1, Math.round((last.end / 1000) * rate) + offset),
      });
    }
    return pages;
  }
  if (captions.translation?.length) {
    return captions.translation.map((cue, cueIndex) => ({
      trackId,
      cueIndex,
      text: cue.text.trim(),
      startFrame: Math.max(0, Math.round((cue.start / 1000) * rate)),
      endFrame: Math.max(1, Math.round((cue.end / 1000) * rate)),
    }));
  }
  return [];
}

function selectCaptionCues(state: TimelineState, trackId?: string): { trackId: string; cues: CaptionCueSpan[] } | null {
  const entries = captionTrackEntries(state).filter((e) => e.captions?.enabled);
  if (!entries.length) return null;
  const chosen = (trackId ? entries.find((e) => e.id === trackId) : undefined) ?? entries[0]!;
  return {
    trackId: chosen.id,
    cues: captionCuesFromData(chosen.id, chosen.captions, state.fps),
  };
}

/** Resolve a clip's caption anchor to a concrete timeline start frame. */
export function resolveCaptionAnchor(
  state: TimelineState,
  anchor: ClipCaptionAnchor | undefined,
): ResolvedCaptionAnchor | null {
  if (!anchor) return null;
  const entry = selectCaptionCues(state, anchor.captionTrackId);
  if (!entry || !entry.cues.length) return null;
  const { cues } = entry;
  let cueIndex = -1;
  if (typeof anchor.phrase === 'string' && anchor.phrase.trim()) {
    const needle = anchor.phrase.trim().toLowerCase();
    cueIndex = cues.findIndex((c) => c.text.toLowerCase().includes(needle));
  }
  if (cueIndex < 0 && typeof anchor.cueIndex === 'number' && Number.isFinite(anchor.cueIndex)) {
    const idx = Math.round(anchor.cueIndex);
    if (idx >= 0 && idx < cues.length) cueIndex = idx;
  }
  if (cueIndex < 0) return null;
  const cue = cues[cueIndex]!;
  const offset = typeof anchor.offsetFrames === 'number' && Number.isFinite(anchor.offsetFrames)
    ? Math.round(anchor.offsetFrames)
    : 0;
  return {
    trackId: entry.trackId,
    cueIndex,
    cueText: cue.text,
    cueStartFrame: cue.startFrame,
    targetStartFrame: Math.max(0, cue.startFrame + offset),
  };
}

export interface AnchorSyncResult {
  synced: Array<{ itemId: string; fromStartFrame: number; toStartFrame: number; cueIndex: number }>;
  skipped: Array<{ itemId: string; reason: string }>;
  actions: AtomicAction[];
}

/** Plan atomic actions to re-sync anchored clips (and their cues) to live captions. */
export function planAnchoredMotionSync(
  state: TimelineState,
  itemId?: string,
): AnchorSyncResult {
  const candidates = state.items.filter((it) => it.anchor && (!itemId || it.id === itemId));
  const synced: AnchorSyncResult['synced'] = [];
  const skipped: AnchorSyncResult['skipped'] = [];
  const actions: AtomicAction[] = [];

  for (const item of candidates) {
    const resolved = resolveCaptionAnchor(state, item.anchor);
    if (!resolved) {
      skipped.push({ itemId: item.id, reason: 'matching caption cue not found' });
      continue;
    }
    const delta = resolved.targetStartFrame - item.startFrame;
    if (delta !== 0) {
      actions.push({ type: 'move', id: item.id, startFrame: resolved.targetStartFrame });
    }
    if (Array.isArray(item.props?.cues) && item.props.cues.length > 0) {
      const entry = selectCaptionCues(state, item.anchor?.captionTrackId);
      if (entry) {
        let changed = false;
        const nextCues = (item.props.cues as Array<Record<string, unknown>>).map((cue) => {
          const phrase = typeof cue.phrase === 'string' ? cue.phrase : undefined;
          if (!phrase) return cue;
          const match = entry.cues.find((c) => c.text.toLowerCase().includes(phrase.toLowerCase()));
          if (!match) return cue;
          const localAt = Math.max(0, match.startFrame - resolved.targetStartFrame);
          if (localAt !== cue.atFrame) {
            changed = true;
            return { ...cue, atFrame: localAt };
          }
          return cue;
        });
        if (changed) actions.push({ type: 'updateProps', id: item.id, patch: { cues: nextCues } });
      }
    }
    synced.push({
      itemId: item.id,
      fromStartFrame: item.startFrame,
      toStartFrame: resolved.targetStartFrame,
      cueIndex: resolved.cueIndex,
    });
  }

  return { synced, skipped, actions };
}

export interface LayoutPreflightWarning {
  itemId: string;
  name: string;
  code: 'stage_overflow' | 'caption_overlap';
  message: string;
}

/** Overlays must stay inside the frame; every other visual kind is footage, where punching in past the edges is normal. */
const STAGE_BOUND_KINDS: ReadonlySet<TimelineItem['kind']> = new Set(['text', 'motion-graphic', 'svg']);

/** True when a footage layer never touches the stage, so the viewer would see none of it. */
function footageFullyOffStage(item: TimelineItem, width: number, height: number): boolean {
  const tr = item.transform;
  // Animated position overrides the static x/y (e.g. slide-ins), so the static value proves nothing.
  if (!tr || item.keyframes?.x?.length || item.keyframes?.y?.length) return false;
  if (tr.rotation) {
    // ponytail: circumscribed circle, may miss a barely off-stage rotated clip; use rotated corners if that matters.
    const reach = Math.hypot((tr.scaleX ?? tr.scale ?? 1) * width, (tr.scaleY ?? tr.scale ?? 1) * height) / 2;
    return (Math.abs(tr.x ?? 0) / 100) * width >= width / 2 + reach
      || (Math.abs(tr.y ?? 0) / 100) * height >= height / 2 + reach;
  }
  const rect = visibleRectOf(tr);
  return rect.x >= 1 || rect.y >= 1 || rect.x + rect.w <= 0 || rect.y + rect.h <= 0;
}

/**
 * Preflight check for overlay clips against canvas stage bounds and the active caption plate.
 * Works identically in Preview UI overlays and MCP read_timeline / get_safe_zone responses.
 */
export function checkLayoutPreflight(state: TimelineState): {
  ok: boolean;
  warnings: LayoutPreflightWarning[];
} {
  const warnings: LayoutPreflightWarning[] = [];
  const captionsVisible = captionOverlayVisible(state);
  const captionCues = captionsVisible
    ? captionTrackEntries(state).flatMap((e) => captionCuesFromData(e.id, e.captions, state.fps))
    : [];
  const hasCaptions = captionCues.length > 0;

  for (const item of state.items) {
    if (!isVisualItemKind(item.kind)) continue;
    const tr = item.transform;
    const xPct = tr?.x ?? 0;
    const yPct = tr?.y ?? 0;
    const scaleX = tr?.scaleX ?? tr?.scale ?? 1;
    const scaleY = tr?.scaleY ?? tr?.scale ?? 1;

    const halfW = 50 * scaleX;
    const halfH = 50 * scaleY;
    const outX = Math.abs(xPct) > 48 && (Math.abs(xPct) + halfW > 105);
    const outY = Math.abs(yPct) > 48 && (Math.abs(yPct) + halfH > 105);
    const isOverlay = STAGE_BOUND_KINDS.has(item.kind);
    if (isOverlay ? outX || outY : footageFullyOffStage(item, state.width, state.height)) {
      warnings.push({
        itemId: item.id,
        name: item.name,
        code: 'stage_overflow',
        message: `"${item.name}" transform (x:${xPct}%, y:${yPct}%, scale:${scaleX}x${scaleY}) ${isOverlay ? 'extends outside' : 'is completely outside'} stage bounds.`,
      });
    }

    if (hasCaptions && (item.kind === 'text' || item.kind === 'motion-graphic')) {
      const itemEnd = item.startFrame + item.durationInFrames;
      const overlapsCaptionTime = captionCues.some((c) => c.startFrame < itemEnd && c.endFrame > item.startFrame);
      if (overlapsCaptionTime && yPct >= 28) {
        warnings.push({
          itemId: item.id,
          name: item.name,
          code: 'caption_overlap',
          message: `"${item.name}" (y:${yPct}%) overlaps the bottom caption plate during active caption cues.`,
        });
      }
    }
  }

  return { ok: warnings.length === 0, warnings };
}
