import type { AgentToolSchema } from '../../tool-schema';

export const EDIT_ITEM_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    name: 'edit_item',
    description:
      'Unified item-level operations across video, image, audio, gif, svg, motion-graphic, text, solid, effect, and transition types. '
      + 'Flex crop (flexcrop) is a spatial inset crop — not a timeline trim. Use edit_item updates.transform.crop or transform.flexCrop {left?,right?,top?,bottom?} in composition pixels (Crop Left/Right 0..canvas width, Crop Top/Bottom 0..canvas height; cropped pixels are fully transparent; null clears). '
      + 'The user does not need to say "one pass", "do not recheck frames", or "do not use run_code" — those are the default. "Keep only the dashboard/panel/region" = crop the selected clip (omit itemId or pass "selected") so only that region remains, then stop. Set every needed edge in one update. Do not call run_code, probe_media, e2b, or edit_asset. '
      + 'adds place library items (effect/transition/zoom/MG/SFX), a POOL asset as a clip (type=video|image|gif|svg|audio, assetId=…), OR authored clips without assetId: type=text (text/fontSize/color/fontWeight/align?) or type=solid (color?). '
      + 'updates move/trim/retime by itemId|id. Omit itemId or pass "selected" to target the inspector selection (read_project.timeline.selectedId). If the user names the selected clip, do not pick a neighboring track. Video aliases are bottom-up (V1 = bottom video). Passing assetId on a file-backed clip atomically replaces it from the media pool while preserving item id, track, timeline start, duration, and visual/audio edit state. '
      + 'fromFrame is the canonical timing field (startFrame is accepted as an alias). Unknown fields reject the entire call with "unknown field" + Did you mean. '
      + 'Entries run in adds→updates→deletes order against one private draft; only a fully valid/applied draft is published once. Any validator or draft-apply failure discards it with no partial timeline state. '
      + 'validateOnly runs that same sequential draft without publishing. Mutating calls then go through propose→apply. split_item cuts clips.',
    input_schema: {
      type: 'object',
      properties: {
        adds: {
          type: 'array',
          description:
            'effect: {type,targetItemId,assetId,propertyOverrides?}. transition: {type,assetId,incomingItemId,outgoingItemId?,durationInFrames?}. motion-graphic: {type,assetId:library:motion-graphic:*,track?,fromFrame|startFrame?}. audio SFX: {type:"audio",assetId:library:sound:*,fromFrame?}. POOL media B-roll (video/image/gif/svg/audio): {type,assetId,track|trackId?,fromFrame|startFrame?,durationInFrames?} — no name/props on pool adds (then update_item_props). Source-window add accepts exact frames {sourceStartFrame?,sourceDurationInFrames?} or time bounds {sourceStartMs?,sourceEndMs?,sourceStartSeconds?,sourceEndSeconds?}; use one representation and do not combine it with durationInFrames/srcInFrame. Authored text: {type:"text",text,name?,track?,fromFrame?,durationInFrames?,fontSize?,fontFamily?,fontStyle?,color?,fontWeight?,align?,letterSpacing?,lineHeight?,textShadow?,bgEnabled?,bgColor?,bgBorder?,bgRadius?,bgPaddingX?,bgPaddingY?,bgBlur?,bgShadow?,reveal?:"none"|"words"|"lines"|"typewriter",revealStaggerMs?,revealDurationFrames?,revealCaret?,revealStartFrame?,highlights?:[{phrase,startFrame,durationFrames?,color?}],strokeWidth?,strokeColor?,fillTransparent?,maxWidth?}. Authored solid: {type:"solid",color?,gradient?,pattern?:"none"|"grid"|"dots",patternColor?,patternSize?,patternOpacity?,name?,track?,fromFrame?,durationInFrames?}. Every clip add (not effect/transition) also accepts createTrackIfMissing?:boolean, overriding the batch-level flag.',
          items: { type: 'object' },
        },
        updates: {
          type: 'array',
          description:
            'Generic clip update — type MUST be the item\'s actual kind, one of: video, audio, image, gif, svg, text, solid, motion-graphic. NEVER write the literal "generic" or "clip" as type — they are rejected ("update type not supported"). Shape: {type,itemId|id,track|trackId?,fromFrame|startFrame?,durationInFrames?,srcInFrame|sourceStartFrame?,sourceDurationInFrames?,props?,volume?,fadeInSeconds?,fadeOutSeconds?,entrance?,exit?,focusWindows?,anchor?,keyframes?,clearKeyframes?,filters?,transform?,backgroundFill?,backgroundFillStrength?,speed|playbackRate?}. Exact pool replacement: {type,itemId|id,assetId,sourceStartFrame?,sourceDurationInFrames?}; default replacement keeps the original timeline duration and resets the new source in-point to zero. Explicit slip: {operation:"slip",itemId|id,deltaInFrames}; positive moves the source window later, negative earlier, while timeline placement/duration stay fixed. The result reports appliedDeltaInFrames, srcInFrame, sourceWindow, clamped/status, or a structured code for unknown/invalid inputs. '
            + 'Caption-anchored motion: anchor: {captionTrackId?,phrase?,cueIndex?,offsetFrames?} (null clears) and {operation:"sync_anchored_motion",itemId?} re-syncs anchored clips and template cues to live captions. '
            + 'entrance/exit: null or {type:"fade"|"rise"|"land"|"drop"|"letter"|"stage"|"stamp"|"result"|"pop", durationFrames?, distancePx?, overshoot?} (evaluated in appearanceAt). focusWindows: null or [{startFrame,endFrame,liftPx?,outlineColor?,elevation?}] (item-local frames, 250ms ease). '
            + 'Media source ops: {operation:"replace_media",itemId,src} bakes/swaps the clip to a video shell at the same slot; {operation:"relink_media",itemId,assetId?|src?,name?,durationInFrames?,width?,height?,allowShorter?} clip-only relink keeping clip bounds and rejecting shorter video/audio replacements unless allowShorter:true (detaches pool master — use manage_media_pool relink_asset to update pool + all clips). '
            + 'keyframes: {x|y|scale|scaleX|scaleY|rotation|opacity|borderRadius|blur|cropLeft|cropTop|cropRight|cropBottom|volume:[{frame,value,easing?}]} item-local frames; crop edges are 0..0.99 fractions of canvas width (left/right) or height (top/bottom), not px, and override that static transform.crop edge; easing is stored on the left keyframe and controls the following interval. It accepts linear/easeIn/easeOut/easeInOut/editorial/snappy/spring/overshoot/sweep, CSS aliases ease-in/ease-out/ease-in-out, or custom cubic-bezier [x1,y1,x2,y2]. clearKeyframes:true clears all, or clearKeyframes:"opacity" for one prop. '
            + 'filters: {brightness?,contrast?,saturate? 0..2 (1=normal), blur? 0..30 px} on visual clips. transform: {scale? 0.05..16, scaleX?/scaleY? 0.05..16, x?/y? % of canvas, rotation? deg, transformOrigin? CSS origin, opacity? 0..1, borderRadius? >=0 px, elevation? "none"|"card"|"board"|"lift"|CSS shadow, border? {width,color}|null, crop?|flexCrop?: {left?,right?,top?,bottom?} composition pixels, fit?: "contain"|"cover" (this clip only; overrides the timeline fit), sourceCrop?: {x,y,width,height}|null in source-media pixels (keeps only that source region visible at its fitted position, does not enlarge it; combines with crop; null clears)}. Each clip stores its own independent transform/crop even when multiple clips share the same source asset. Flex crop (flexcrop) = Crop Left/Right/Top/Bottom in canvas/composition pixels (left/right 0..canvas width px, top/bottom 0..canvas height px; cropped pixels are fully transparent; null clears); with timeline fit="cover" or non-1 scale, crop insets slice the fitted canvas layer rather than raw source pixels. backgroundFill:true fills unused canvas with a blurred copy; backgroundFillStrength sets an exact integer percentage from 0 to 100 and enables the fill when used alone. Only video/image clips on the bottom video track (V1). speed/playbackRate: 0.1..8 on video/audio/gif (retimes duration). '
            + 'No CSS layout fields (left/right/top/bottom/width/height) — position clips via transform or keyframes x/y; flex crop belongs in transform.crop or transform.flexCrop, not top-level left/right/top/bottom. layout INSIDE an MG belongs in its code/props. '
            + 'effect/transition/zoom updates as before (effect assetId swap is for FX stack, not clip media).',
          items: { type: 'object' },
        },
        deletes: {
          type: 'array',
          description:
            'Generic clip: {type,itemId|id,ripple?} (ripple closes the gap). effect: {type:"effect",id|effectId,targetItemId?} or clear with targetItemId only. transition: {type:"transition",id}. zoom: {type:"effect",targetItemId,assetId:"builtin:zoom"}.',
          items: { type: 'object' },
        },
        createTrackIfMissing: {
          type: 'boolean',
          description: 'Defaults to false. For adds, create a missing default track or audio/video alias (e.g. A2 or V2), plus any lower missing alias, in the same atomic batch. Can also be set per adds entry.',
        },
        ripple: {
          type: 'boolean',
          description:
            'When true, MG/audio adds push later same-track items (insert). Do not combine with validateOnly.',
        },
        validateOnly: {
          type: 'boolean',
          description: 'If true, use the same sequential private draft to validate the entire request, then discard it without publishing.',
        },
        projectId: { type: 'string', description: 'Ignored. The project currently targeted by this agent session is used.' },
      },
      additionalProperties: false,
    },
  },
];

export const EDIT_ITEM_TOOL_NAMES = new Set(EDIT_ITEM_TOOL_SCHEMAS.map((t) => t.name));
