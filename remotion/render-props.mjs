// Trim server render inputProps so @remotion/renderer does not serialize and
// inject megabytes of unused transcripts, variants, or sibling timelines into
// every headless Chromium render tab.

const STRIPPABLE_TRANSCRIPT_FIELDS = new Set([
  'transcript',
  'variants',
  'silenceFrames',
  'gapCapsMs',
  'deletedWordIdx',
  'transcriptPlayOrder',
  'cutPadFrames',
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Collect every enabled CaptionsData object attached to a timeline. */
function enabledCaptionPayloads(timeline) {
  const out = [];
  if (isRecord(timeline?.captions) && timeline.captions.enabled === true) {
    out.push(timeline.captions);
  }
  if (isRecord(timeline?.tracks)) {
    for (const track of Object.values(timeline.tracks)) {
      if (isRecord(track?.captions) && track.captions.enabled === true) {
        out.push(track.captions);
      }
    }
  }
  return out;
}

/** Determine which timeline item IDs still need transcript data for captions. */
function captionTranscriptRequirement(timeline) {
  let keepAll = false;
  const itemIds = new Set();
  for (const captions of enabledCaptionPayloads(timeline)) {
    if (captions.sourceMode === 'timeline') {
      keepAll = true;
      break;
    }
    if (Array.isArray(captions.sourceEntries)) {
      for (const entry of captions.sourceEntries) {
        if (isRecord(entry) && entry.visible !== false && !entry.words && typeof entry.itemId === 'string') {
          itemIds.add(entry.itemId);
        }
      }
    }
    if (Array.isArray(captions.sources)) {
      for (const id of captions.sources) {
        if (typeof id === 'string') itemIds.add(id);
      }
    }
    if (typeof captions.sourceItemId === 'string') {
      itemIds.add(captions.sourceItemId);
    }
  }
  return { keepAll, itemIds };
}

function slimItemForRender(item, keepTranscript) {
  if (!isRecord(item) || keepTranscript) return item;
  let hasStrippable = false;
  for (const key of STRIPPABLE_TRANSCRIPT_FIELDS) {
    if (Object.hasOwn(item, key) && item[key] !== undefined) {
      hasStrippable = true;
      break;
    }
  }
  if (!hasStrippable) return item;
  const next = {};
  for (const [key, value] of Object.entries(item)) {
    if (!STRIPPABLE_TRANSCRIPT_FIELDS.has(key)) next[key] = value;
  }
  return next;
}

/** Keep only the asset fields TimelineComposition reads (id, src, name, durationInFrames). */
function slimAssetsForRender(assets) {
  if (!Array.isArray(assets) || assets.length === 0) return undefined;
  const slim = [];
  for (const asset of assets) {
    if (!isRecord(asset) || typeof asset.id !== 'string') continue;
    const entry = { id: asset.id };
    if (typeof asset.src === 'string') entry.src = asset.src;
    if (typeof asset.name === 'string') entry.name = asset.name;
    if (typeof asset.durationInFrames === 'number') entry.durationInFrames = asset.durationInFrames;
    slim.push(entry);
  }
  return slim.length > 0 ? slim : undefined;
}

function slimTimelineForRender(timeline, fallbackAssets) {
  if (!isRecord(timeline)) return timeline;
  const { keepAll, itemIds } = captionTranscriptRequirement(timeline);
  const items = Array.isArray(timeline.items)
    ? timeline.items.map((item) => {
      const keepTranscript = keepAll
        || item?.kind === 'audio'
        || (typeof item?.id === 'string' && itemIds.has(item.id));
      return slimItemForRender(item, keepTranscript);
    })
    : timeline.items;
  const sourceAssets = Array.isArray(timeline.assets) ? timeline.assets : fallbackAssets;
  const slimAssets = slimAssetsForRender(sourceAssets);
  const next = { ...timeline, items };
  if (slimAssets) next.assets = slimAssets;
  else delete next.assets;
  return next;
}

function collectReachableTimelineIds(rootTimeline, projectTimelines, rootTimelineId) {
  const byId = new Map();
  for (const timeline of projectTimelines) {
    if (isRecord(timeline) && typeof timeline.id === 'string') byId.set(timeline.id, timeline);
  }
  const reachable = new Set();
  const queue = [];
  if (typeof rootTimelineId === 'string') reachable.add(rootTimelineId);
  if (isRecord(rootTimeline)) {
    if (typeof rootTimeline.id === 'string') reachable.add(rootTimeline.id);
    queue.push(rootTimeline);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    if (!Array.isArray(current?.items)) continue;
    for (const item of current.items) {
      if (item?.kind !== 'sequence' || typeof item.timelineId !== 'string') continue;
      if (reachable.has(item.timelineId)) continue;
      reachable.add(item.timelineId);
      const child = byId.get(item.timelineId);
      if (child) queue.push(child);
    }
  }
  return reachable;
}

/**
 * Produce a minimal copy of render inputProps that preserves everything
 * TimelineComposition reads while stripping unused transcripts, variants,
 * heavy asset metadata, and unreachable project timelines.
 */
export function prepareRenderInputProps({ state, project, timelineId, ...rest }) {
  const hasSequences = Array.isArray(state?.items)
    && state.items.some((item) => item?.kind === 'sequence');

  if (!hasSequences) {
    const slimState = slimTimelineForRender(state, project?.assets);
    return {
      ...rest,
      state: slimState,
      ...(timelineId !== undefined ? { timelineId } : {}),
    };
  }

  const slimState = slimTimelineForRender(state, undefined);
  if (!isRecord(project) || !Array.isArray(project.timelines)) {
    return {
      ...rest,
      state: slimState,
      ...(project !== undefined ? { project } : {}),
      ...(timelineId !== undefined ? { timelineId } : {}),
    };
  }

  const rootId = timelineId ?? (typeof state?.id === 'string' ? state.id : project.activeTimelineId);
  const reachableIds = collectReachableTimelineIds(state, project.timelines, rootId);
  const slimTimelines = project.timelines
    .filter((timeline) => isRecord(timeline) && reachableIds.has(timeline.id))
    .map((timeline) => slimTimelineForRender(timeline, undefined));
  const slimProjectAssets = slimAssetsForRender(project.assets) ?? [];

  return {
    ...rest,
    state: slimState,
    project: {
      ...project,
      assets: slimProjectAssets,
      timelines: slimTimelines,
    },
    ...(timelineId !== undefined ? { timelineId } : {}),
  };
}
