import type { TimelineItem, TimelineState } from './types';
import { trackEnd } from './types';
import { isNormalizeAudioOn } from '../audio/normalizeAudio';
import { isWordDriven } from '../transcript/types';
import { capFade } from './clipFit';
import { patchGraphicInstance, syncGraphicItem } from './graphicItem';
import { scaleItemKeyframes, upsertKeyframe } from './keyframes';
import { sourceSpanForSpeed } from './sourceLimit';
import { coerceKeyframeValue, supportsKeyframeProperty } from './keyframeRegistry';
import { planSlip } from './slip';
import { createMediaSourceRevision } from './mediaSourceRevision';
import { isTimelineMediaAssetKind } from './mediaTypes';
import { flexCropMergePatch } from './flexCrop';
import { setBackgroundFillState } from './backgroundFill';
import { normalizeSha256Hash } from '../../shared/content-hash.js';
import { applyRippleShifts, linkedItemIds, moveItemWithGroups, retimeItemWithGroups } from './linkGroups';
import { isMagnetisedTrack } from './reducerTrackActions';
import { clampMoveDeltaToTrackGaps } from './trackCollision';
import type { Action } from './reducerActions';
import { contiguousFollowers, EMPTY_CURVE, hasWordEdits, isRelinkableMediaKind, lockedItem, relinkTiming, retimePatchForItem, toContinuousAudio, type RelinkableTimelineItem } from './reducerTimelineHelpers';

export function applyClipAction(s: TimelineState, a: Action): TimelineState | undefined {
  switch (a.type) {
    case 'add': {
      if (s.tracks?.[a.item.track]?.locked) return s;
      if (s.items.some((item) => item.id === a.item.id)) return s;
      const requestedStart = a.startFrame ?? trackEnd(s, a.item.track);
      if (!Number.isFinite(requestedStart) || requestedStart < 0
        || !Number.isFinite(a.item.durationInFrames) || a.item.durationInFrames < 1) return s;
      let baseState = s;
      if (a.ripple) {
        const shifts = new Map(s.items
          .filter((item) => item.track === a.item.track && item.startFrame >= requestedStart)
          .map((item) => [item.id, a.item.durationInFrames]));
        const shifted = applyRippleShifts(s, shifts);
        if (!shifted) return s;
        baseState = shifted;
      }
      const requested: TimelineItem = { ...a.item, startFrame: requestedStart };
      const delta = clampMoveDeltaToTrackGaps(
        baseState,
        [requested],
        new Set([requested.id]),
        0,
      );
      if (delta === null) return s;
      const item = { ...requested, startFrame: requested.startFrame + delta };
      return {
        ...baseState,
        items: [...baseState.items, item],
        selectedId: item.id,
        selectedIds: [item.id],
      };
    }
    case 'updateProps':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id) return it;
          const nextProps = { ...it.props, ...a.patch };
          if (it.kind === 'text' && typeof a.patch.text === 'string') {
            const nextLabel = a.patch.text.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
            return { ...it, props: nextProps, name: nextLabel || 'Text' };
          }
          return { ...it, props: nextProps };
        }),
      };
    case 'updateGraphicInstance':
      if (lockedItem(s, a.id) || !s.items.some((it) => it.id === a.id && it.graphic)) return s;
      return {
        ...s,
        items: s.items.map((it) => (it.id === a.id && it.graphic
          ? { ...it, graphic: patchGraphicInstance(it.graphic, a.patch) }
          : it)),
      };
    case 'syncGraphicFromAsset': {
      if (lockedItem(s, a.id)) return s;
      const synced = syncGraphicItem(s.items.find((it) => it.id === a.id), s.assets ?? []);
      return synced.ok ? { ...s, items: s.items.map((it) => (it.id === a.id ? synced.item : it)) } : s;
    }
    case 'relinkTimelineItem': {
      const target = s.items.find((item) => item.id === a.id);
      if (!target || s.tracks?.[target.track]?.locked || !isRelinkableMediaKind(target.kind)) return s;
      const replacementKind = a.kind && isTimelineMediaAssetKind(a.kind) ? a.kind : target.kind;
      const timing = relinkTiming(target, a.durationInFrames, replacementKind);
      if (!timing) return s;
      const {
        sourceAssetId: _sourceAssetId,
        normalizedAudioSrc: _normalizedAudioSrc,
        normalizedAudioStartFrame: _normalizedAudioStartFrame,
        normalizeAudioPending: _normalizeAudioPending,
        processedAudioSrc: _processedAudioSrc,
        voiceCleanup: _voiceCleanup,
        denoisedSrc: _denoisedSrc,
        denoiseStrength: _denoiseStrength,
        sourceTimecode: _sourceTimecode,
        captureClock: _captureClock,
        ...sourceIndependent
      } = target as RelinkableTimelineItem;
      const relinked: RelinkableTimelineItem = {
        ...sourceIndependent,
        ...timing,
        ...(isNormalizeAudioOn(target) && (replacementKind === 'audio' || replacementKind === 'video') && { normalizeAudioPending: true as const }),
        src: a.src,
        name: a.name ?? target.name,
        width: a.width ?? target.width,
        height: a.height ?? target.height,
        kind: replacementKind,
        sourceRevision: 'sourceRevision' in a ? a.sourceRevision : target.sourceRevision,
        sourceContentHash: 'sourceContentHash' in a
          ? normalizeSha256Hash(a.sourceContentHash)
          : target.sourceContentHash,
        sourceSize: 'sourceSize' in a ? a.sourceSize : sourceIndependent.sourceSize,
        sourceModifiedAt: 'sourceModifiedAt' in a ? a.sourceModifiedAt : sourceIndependent.sourceModifiedAt,
        sourceFilename: 'sourceFilename' in a ? a.sourceFilename : target.sourceFilename,
        originalFilePath: 'originalFilePath' in a ? a.originalFilePath : target.originalFilePath,
        transcriptStale: target.transcript?.length ? true : target.transcriptStale,
      };
      return {
        ...s,
        items: s.items.map((item) => item.id === a.id ? relinked : item),
      };
    }
    case 'move': {
      const target = s.items.find((it) => it.id === a.id);
      if (!target) return s;
      if (a.startFrame !== undefined && !Number.isFinite(a.startFrame)) return s;
      return moveItemWithGroups(
        s,
        a.id,
        Math.max(0, Math.round(a.startFrame ?? target.startFrame)),
        a.track,
      );
    }
    case 'retime': {
      if ((a.startFrame !== undefined && !Number.isFinite(a.startFrame))
        || (a.durationInFrames !== undefined && !Number.isFinite(a.durationInFrames))
        || (a.srcInFrame !== undefined && !Number.isFinite(a.srcInFrame))) return s;
      if (s.items.some((it) => it.id === a.id && s.tracks?.[it.track]?.locked)) return s;
      const target = s.items.find((it) => it.id === a.id);
      if (!target) return s;
      // A transcript alone is no edit: trimming reaches the whole recording, not just
      // the stretch from the first recognised word to the last one.
      const continuous = hasWordEdits(target) ? target : toContinuousAudio(target, s);
      if (continuous !== target) {
        const converted = { ...s, items: s.items.map((it) => (it === target ? continuous : it)) };
        const shift = (continuous.srcInFrame ?? 0) - (target.srcInFrame ?? 0);
        const next = applyClipAction(converted, a.srcInFrame === undefined ? a : { ...a, srcInFrame: a.srcInFrame + shift });
        return next === converted ? s : next;
      }
      const targetPatch = retimePatchForItem(s, target, a);
      const oldEnd = target.startFrame + target.durationInFrames;
      const newEnd = targetPatch.startFrame + targetPatch.durationInFrames;
      const deltaEnd = newEnd - oldEnd;
      // ripple retime: when the clip's right edge moves on a ripple or magnetised edit,
      // shift later same-track clips by the same delta (shorten = close gap; lengthen = push).
      const linkedIds = new Set(linkedItemIds(s, [a.id]));
      const linkedMembers = s.items.filter((item) => linkedIds.has(item.id));
      const magnetised = linkedMembers.some((item) => isMagnetisedTrack(s, item.track));
      const grouped = retimeItemWithGroups(s, a.id, targetPatch);
      if (!grouped) return s;
      if ((!a.ripple && !magnetised) || deltaEnd === 0) return grouped;
      const shifts = new Map(s.items
        .filter((item) => !linkedIds.has(item.id) && linkedMembers.some((member) =>
          item.track === member.track
          && item.startFrame >= member.startFrame + member.durationInFrames))
        .map((item) => [item.id, deltaEnd]));
      return applyRippleShifts(grouped, shifts, linkedIds, magnetised) ?? s;
    }
    case 'slip': {
      const plan = planSlip(s, a.id, a.deltaInFrames);
      if (!plan.ok || Math.abs(plan.appliedDeltaInFrames) < 1e-6) return s;
      return {
        ...s,
        items: s.items.map((item) => item.id === a.id
          ? { ...item, srcInFrame: plan.srcInFrame }
          : item),
      };
    }
    case 'setProcessedAudio':
    case 'setNormalizedAudio': {
      const item = s.items.find((it) => it.id === a.id);
      if (!item || lockedItem(s, a.id) || (item.kind !== 'audio' && item.kind !== 'video')) return s;
      const processed = a.type === 'setProcessedAudio';
      const nextStartFrame = a.src && Number.isFinite(a.startFrame) ? Math.max(0, a.startFrame!) : undefined;
      if ((processed ? item.processedAudioSrc : item.normalizedAudioSrc) === a.src
        && (processed || (item.normalizedAudioStartFrame === nextStartFrame && !item.normalizeAudioPending))
        && !(processed && a.src && (item.denoisedSrc || isNormalizeAudioOn(item)))) return s;
      const patch = processed
        ? { processedAudioSrc: a.src, voiceCleanup: a.src ? a.voiceCleanup : undefined,
            normalizedAudioSrc: undefined, normalizedAudioStartFrame: undefined, normalizeAudioPending: undefined,
            // Voice cleanup is rendered from the isolated voice, so turning it off returns to that.
            ...(a.src && !a.voiceCleanup && { denoisedSrc: null, denoiseStrength: null }) }
        : { normalizedAudioSrc: a.src, normalizedAudioStartFrame: nextStartFrame, normalizeAudioPending: undefined };
      return { ...s, items: s.items.map((it) => it === item ? { ...it, ...patch } : it) };
    }
    case 'setVolume':
      if (lockedItem(s, a.id) || !Number.isFinite(a.volume)) return s;
      return {
        ...s,
        items: s.items.map((it) => (it.id === a.id ? { ...it, volume: Math.max(0, Math.min(2, a.volume)) } : it)),
      };
    case 'setFade':
      if (lockedItem(s, a.id)
        || (a.fadeInFrames !== undefined && !Number.isFinite(a.fadeInFrames))
        || (a.fadeOutFrames !== undefined && !Number.isFinite(a.fadeOutFrames))) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id) return it;
          // The fades on both sides combined cannot exceed the clip length. The side that is explicitly set gives way to the side that is not moved
          // (Only adjusting the fade-in should not shorten the user's original fade-out); when both sides are given at the same time, press the fade-in priority.
          const cap = it.durationInFrames;
          const fadeInFrames = a.fadeInFrames === undefined
            ? it.fadeInFrames
            : capFade(a.fadeInFrames, a.fadeOutFrames === undefined ? cap - (it.fadeOutFrames ?? 0) : cap);
          const fadeOutFrames = a.fadeOutFrames === undefined
            ? it.fadeOutFrames
            : capFade(a.fadeOutFrames, cap - (fadeInFrames ?? 0));
          return { ...it, fadeInFrames, fadeOutFrames };
        }),
      };
    case 'setMotion':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id) return it;
          const next = { ...it };
          if (a.entrance === null) delete next.entrance;
          else if (a.entrance !== undefined) next.entrance = a.entrance;
          if (a.exit === null) delete next.exit;
          else if (a.exit !== undefined) next.exit = a.exit;
          return next;
        }),
      };
    case 'setFocusWindows':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id) return it;
          const next = { ...it };
          if (!a.focusWindows || a.focusWindows.length === 0) delete next.focusWindows;
          else next.focusWindows = a.focusWindows;
          return next;
        }),
      };
    case 'setAnchor':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id) return it;
          const next = { ...it };
          if (!a.anchor) delete next.anchor;
          else next.anchor = a.anchor;
          return next;
        }),
      };
    case 'setTransform':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id) return it;
          const nextTransform = { ...it.transform, ...a.patch };
          if (a.patch.crop && it.transform?.crop) {
            nextTransform.crop = flexCropMergePatch(it.transform.crop, a.patch.crop).crop;
          }
          return { ...it, transform: nextTransform };
        }),
      };
    case 'setFilters':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => (it.id === a.id ? { ...it, filters: { ...it.filters, ...a.patch } } : it)),
      };
    case 'setBackgroundFill':
      if (lockedItem(s, a.id)) return s;
      return setBackgroundFillState(s, a.id, a.enabled, a.strength);
    case 'setZoom':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => (it.id === a.id ? { ...it, zoom: a.patch === null ? undefined : { ...it.zoom, ...a.patch } } : it)),
      };
    case 'setEffects': {
      if (lockedItem(s, a.id)) return s;
      // The def of non-built-in fx (plugin/submit_shader) is snapshotted into state.fxDefs with the action —
      // Refresh and headless export (no memory registry) can be parsed. Not cleaning: def is small, the project can only have dozens of items at most.
      const fxDefs = a.defs?.length
        ? { ...s.fxDefs, ...Object.fromEntries(a.defs.map((d) => [d.id, d])) }
        : s.fxDefs;
      return {
        ...s,
        ...(fxDefs !== s.fxDefs ? { fxDefs } : {}),
        items: s.items.map((it) => (it.id === a.id ? { ...it, effects: a.effects.length ? a.effects : undefined } : it)),
      };
    }
    case 'replaceMedia':
      if (lockedItem(s, a.id)) return s;
      // To video: swap an MG/text clip for the baked video, keeping its slot
      // (track/start/duration/name/volume). Effects/transform/etc. are already
      // rendered into the video, so they're dropped.
      return {
        ...s,
        items: s.items.map((it) => (it.id === a.id
          ? { id: it.id, track: it.track, startFrame: it.startFrame, durationInFrames: it.durationInFrames,
              kind: 'video', name: it.name, src: a.src,
              sourceRevision: createMediaSourceRevision({ src: a.src, kind: 'video', durationInFrames: it.durationInFrames }),
              volume: it.volume ?? 1 }
          : it)),
      };
    case 'setSpeed': {
      if (lockedItem(s, a.id) || !Number.isFinite(a.rate)) return s;
      const target = s.items.find((it) => it.id === a.id);
      if (!target) return s;
      // Word-driven audio is rate-free by design: the kept-segment stream is
      // rendered without playbackRate, so changing it would desync duration
      // vs rendered audio and captions (audio overruns the clip end).
      if (isWordDriven(target)) return s;
      const rate = Math.max(0.1, Math.min(8, a.rate));
      // preserve the source span: newDuration = sourceSpan / rate.
      // The span comes from the clip's authoritative source range (speedSpan), not from
      // the already-rounded duration × old rate: that derivation fed each step's rounding
      // error into the next and a slider sweep did not come back to the original cut.
      const sourceSpan = sourceSpanForSpeed(target);
      const durationInFrames = Math.max(1, Math.round(sourceSpan / rate));
      const oldEnd = target.startFrame + target.durationInFrames;
      const deltaEnd = (target.startFrame + durationInFrames) - oldEnd;
      // The right edge moves with the speed → push the following same-track clip to fill in/get out of the way. Push only the closest continuous chain:
      // The gap intentionally left by the user is the boundary. One speed change should not drag away everything behind the entire track.
      const rippled = deltaEnd === 0 ? null : contiguousFollowers(s.items, target.track, oldEnd);
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id === a.id) {
            return {
              ...it,
              playbackRate: rate,
              speedSpan: sourceSpan,
              durationInFrames,
              ...(it.keyframes ? { keyframes: scaleItemKeyframes(it.keyframes, durationInFrames / it.durationInFrames) } : {}),
            };
          }
          if (rippled?.has(it.id)) {
            return { ...it, startFrame: Math.max(0, it.startFrame + deltaEnd) };
          }
          return it;
        }),
      };
    }
    case 'reframeKeyframe':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id) return it;
          const zoom = it.zoom ?? {};
          const curve = zoom.reframeCurve ?? EMPTY_CURVE;
          // replace any keyframe at the same frame, then keep sorted
          const keyframes = [
            ...curve.keyframes.filter((k) => k.frame !== a.frame),
            { frame: a.frame, focalPointX: a.focalPointX, focalPointY: a.focalPointY, magnification: a.magnification },
          ].sort((x, y) => x.frame - y.frame);
          return { ...it, zoom: { ...zoom, reframeCurve: { ...curve, keyframes } } };
        }),
      };
    case 'removeReframeKeyframe':
      if (lockedItem(s, a.id)) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id || !it.zoom?.reframeCurve) return it;
          const keyframes = it.zoom.reframeCurve.keyframes.filter((k) => k.frame !== a.frame);
          const reframeCurve = keyframes.length ? { ...it.zoom.reframeCurve, keyframes } : undefined;
          return { ...it, zoom: { ...it.zoom, reframeCurve } };
        }),
      };
    case 'setKeyframe': {
      // generic transform keyframe (PRD §4.5): same-frame overwrites, kept sorted.
      const target = s.items.find((x) => x.id === a.id);
      if (!target || !supportsKeyframeProperty(target, a.prop) || lockedItem(s, a.id)
        || !Number.isFinite(a.frame) || !Number.isFinite(a.value)) return s;
      const frame = Math.max(0, Math.round(a.frame));
      const value = coerceKeyframeValue(a.prop, a.value);
      return {
        ...s,
        items: s.items.map((it) => (it.id === a.id
          ? { ...it, keyframes: { ...it.keyframes, [a.prop]: upsertKeyframe(it.keyframes?.[a.prop], frame, value, a.easing) } }
          : it)),
      };
    }
    case 'removeKeyframe': {
      const target = s.items.find((x) => x.id === a.id);
      if (lockedItem(s, a.id) || !target?.keyframes?.[a.prop]?.some((k) => k.frame === a.frame)) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id) return it;
          const rest = it.keyframes![a.prop]!.filter((k) => k.frame !== a.frame);
          const { [a.prop]: _gone, ...others } = it.keyframes!;
          const keyframes = rest.length ? { ...others, [a.prop]: rest } : others;
          return { ...it, keyframes: Object.keys(keyframes).length ? keyframes : undefined };
        }),
      };
    }
    case 'clearKeyframes': {
      const target = s.items.find((x) => x.id === a.id);
      if (lockedItem(s, a.id) || !target?.keyframes || (a.prop && !target.keyframes[a.prop])) return s;
      return {
        ...s,
        items: s.items.map((it) => {
          if (it.id !== a.id || !it.keyframes) return it;
          if (!a.prop) return { ...it, keyframes: undefined };
          const { [a.prop]: _gone, ...rest } = it.keyframes;
          return { ...it, keyframes: Object.keys(rest).length ? rest : undefined };
        }),
      };
    }
    default:
      return undefined;
  }
}
