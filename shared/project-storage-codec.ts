// Reversible storage codec for project-store KV entries.
//
// Deduplicates clip-level transcripts that are identical to their source
// asset's transcript (replacing 400 KB+ copies with a lightweight marker on
// disk and restoring a shared array reference on load) and strips dead
// proposal payloads from terminal external-proposal records.

const TERMINAL_EXTERNAL_PROPOSAL_STATUSES = new Set([
  'applied',
  'rejected',
  'cancelled',
  'stale',
  'failed',
  'discarded',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sameWordBoundary(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!isRecord(a) || !isRecord(b)) return false;
  return a.text === b.text && a.start === b.start && a.end === b.end && a.id === b.id;
}

function sameTranscript(
  candidate: unknown[],
  reference: unknown[],
  getReferenceJson: () => string,
): boolean {
  if (candidate === reference) return true;
  if (candidate.length !== reference.length) return false;
  if (candidate.length === 0) return true;
  if (!sameWordBoundary(candidate[0], reference[0])) return false;
  if (candidate.length > 1 && !sameWordBoundary(candidate[candidate.length - 1], reference[reference.length - 1])) {
    return false;
  }
  return JSON.stringify(candidate) === getReferenceJson();
}

interface AssetTranscriptEntry {
  readonly transcript: unknown[];
  json: string | null;
}

function buildAssetTranscriptMap(
  assets: unknown[],
  requireNonEmpty: boolean,
): Map<string, AssetTranscriptEntry> {
  const map = new Map<string, AssetTranscriptEntry>();
  for (const asset of assets) {
    if (!isRecord(asset) || typeof asset.id !== 'string' || !Array.isArray(asset.transcript)) continue;
    if (requireNonEmpty && asset.transcript.length === 0) continue;
    map.set(asset.id, { transcript: asset.transcript, json: null });
  }
  return map;
}

// Keep in sync with MAX_READABLE_DEVELOPMENT_VERSION in src/persist/migrations/index.ts.
// Unsupported / future versions are treated as opaque records and never modified.
const MAX_KNOWN_PROJECT_VERSION = 7;

function isSupportedProjectDoc(value: unknown): value is Record<string, unknown> & {
  assets: unknown[];
  timelines: unknown[];
} {
  if (!isRecord(value) || !Array.isArray(value.assets) || !Array.isArray(value.timelines)) {
    return false;
  }
  if (value.version === undefined) return true;
  return typeof value.version === 'number'
    && Number.isInteger(value.version)
    && value.version >= 1
    && value.version <= MAX_KNOWN_PROJECT_VERSION;
}

/**
 * Compact a ProjectDoc for persistence: any clip whose transcript matches its
 * source asset's transcript omits the duplicated array and stores
 * `transcriptRef: 'asset'` instead. Input is never mutated.
 */
export function compactProjectDocForStorage<T>(value: T): T {
  if (!isSupportedProjectDoc(value)) {
    return value;
  }
  const assetMap = buildAssetTranscriptMap(value.assets, true);
  if (assetMap.size === 0) return value;

  let timelinesChanged = false;
  const nextTimelines = value.timelines.map((timeline) => {
    if (!isRecord(timeline) || !Array.isArray(timeline.items)) return timeline;
    let itemsChanged = false;
    const nextItems = timeline.items.map((item) => {
      if (!isRecord(item) || typeof item.sourceAssetId !== 'string' || !Array.isArray(item.transcript)) {
        return item;
      }
      const assetEntry = assetMap.get(item.sourceAssetId);
      if (!assetEntry) return item;
      if (!sameTranscript(item.transcript, assetEntry.transcript, () => (
        assetEntry.json ??= JSON.stringify(assetEntry.transcript)
      ))) {
        return item;
      }
      itemsChanged = true;
      const { transcript: _omitted, ...rest } = item;
      return { ...rest, transcriptRef: 'asset' };
    });
    if (!itemsChanged) return timeline;
    timelinesChanged = true;
    return { ...timeline, items: nextItems };
  });

  return timelinesChanged ? ({ ...value, timelines: nextTimelines } as T) : value;
}

/**
 * Hydrate a persisted ProjectDoc back into runtime form: resolves
 * `transcriptRef: 'asset'` to the shared `asset.transcript` reference and
 * re-shares legacy duplicated clip transcripts in memory so V8 and Electron
 * IPC structured clone keep one copy instead of N. Input is never mutated.
 */
export function hydrateProjectDocFromStorage<T>(value: T): T {
  if (!isSupportedProjectDoc(value)) {
    return value;
  }
  const assetMap = buildAssetTranscriptMap(value.assets, false);
  if (assetMap.size === 0) return value;

  let timelinesChanged = false;
  const nextTimelines = value.timelines.map((timeline) => {
    if (!isRecord(timeline) || !Array.isArray(timeline.items)) return timeline;
    let itemsChanged = false;
    const nextItems = timeline.items.map((item) => {
      if (!isRecord(item)) return item;
      const assetEntry = typeof item.sourceAssetId === 'string'
        ? assetMap.get(item.sourceAssetId)
        : undefined;
      if (item.transcriptRef === 'asset') {
        itemsChanged = true;
        const { transcriptRef: _ref, ...rest } = item;
        return assetEntry ? { ...rest, transcript: assetEntry.transcript } : rest;
      }
      if (
        assetEntry
        && assetEntry.transcript.length > 0
        && Array.isArray(item.transcript)
        && item.transcript !== assetEntry.transcript
        && sameTranscript(item.transcript, assetEntry.transcript, () => (
          assetEntry.json ??= JSON.stringify(assetEntry.transcript)
        ))
      ) {
        itemsChanged = true;
        return { ...item, transcript: assetEntry.transcript };
      }
      return item;
    });
    if (!itemsChanged) return timeline;
    timelinesChanged = true;
    return { ...timeline, items: nextItems };
  });

  return timelinesChanged ? ({ ...value, timelines: nextTimelines } as T) : value;
}

function transformProposal(value: unknown, transformDoc: <T>(doc: T) => T): unknown {
  if (!isRecord(value)) return value;
  let changed = false;
  const next: Record<string, unknown> = { ...value };
  for (const field of ['baseDoc', 'resultState', 'resultDoc', 'doc'] as const) {
    if (field in value && value[field] !== undefined) {
      const transformed = transformDoc(value[field]);
      if (transformed !== value[field]) {
        next[field] = transformed;
        changed = true;
      }
    }
  }
  if (Array.isArray(value.options)) {
    let optionsChanged = false;
    const nextOptions = value.options.map((option) => {
      if (!isRecord(option)) return option;
      let optChanged = false;
      const nextOpt: Record<string, unknown> = { ...option };
      for (const field of ['baseDoc', 'resultDoc', 'resultState', 'doc'] as const) {
        if (field in option && option[field] !== undefined) {
          const transformed = transformDoc(option[field]);
          if (transformed !== option[field]) {
            nextOpt[field] = transformed;
            optChanged = true;
          }
        }
      }
      if (!optChanged) return option;
      optionsChanged = true;
      return nextOpt;
    });
    if (optionsChanged) {
      next.options = nextOptions;
      changed = true;
    }
  }
  return changed ? next : value;
}

function transformExternalProposal(value: unknown, transformDoc: <T>(doc: T) => T): unknown {
  if (!isRecord(value)) return value;
  if (typeof value.status === 'string' && TERMINAL_EXTERNAL_PROPOSAL_STATUSES.has(value.status)) {
    const hasDeadProposal = value.proposal !== null && value.proposal !== undefined;
    const hasDeadCheckpoint = value.draftCheckpoint !== undefined;
    if (!hasDeadProposal && !hasDeadCheckpoint) return value;
    const { draftCheckpoint: _cp, ...rest } = value;
    return { ...rest, proposal: null };
  }
  let changed = false;
  const next: Record<string, unknown> = { ...value };
  if (isRecord(value.draftCheckpoint) && 'draftDoc' in value.draftCheckpoint) {
    const transformed = transformDoc(value.draftCheckpoint.draftDoc);
    if (transformed !== value.draftCheckpoint.draftDoc) {
      next.draftCheckpoint = { ...value.draftCheckpoint, draftDoc: transformed };
      changed = true;
    }
  }
  if (value.proposal !== null && value.proposal !== undefined) {
    const transformed = transformProposal(value.proposal, transformDoc);
    if (transformed !== value.proposal) {
      next.proposal = transformed;
      changed = true;
    }
  }
  return changed ? next : value;
}

function transformVersions(value: unknown, transformDoc: <T>(doc: T) => T): unknown {
  if (!Array.isArray(value)) return value;
  let changed = false;
  const next = value.map((entry) => {
    if (!isRecord(entry) || !('doc' in entry)) return entry;
    const transformed = transformDoc(entry.doc);
    if (transformed === entry.doc) return entry;
    changed = true;
    return { ...entry, doc: transformed };
  });
  return changed ? next : value;
}

function transformProposalEnvelope(value: unknown, transformDoc: <T>(doc: T) => T): unknown {
  if (!isRecord(value)) return value;
  if ('proposal' in value && isRecord(value.proposal)) {
    const transformed = transformProposal(value.proposal, transformDoc);
    return transformed === value.proposal ? value : { ...value, proposal: transformed };
  }
  return transformProposal(value, transformDoc);
}

/** Compact a project-store KV value before JSON serialization or IndexedDB writes. */
export function compactStoredKvValue(key: string, value: unknown): unknown {
  if (key.startsWith('project:')) return compactProjectDocForStorage(value);
  if (key.startsWith('versions:')) return transformVersions(value, compactProjectDocForStorage);
  if (key.startsWith('external-proposal:')) return transformExternalProposal(value, compactProjectDocForStorage);
  if (key.startsWith('proposal:') || key.startsWith('agent-session-proposal:')) {
    return transformProposalEnvelope(value, compactProjectDocForStorage);
  }
  return value;
}

/** Hydrate a project-store KV value after JSON parsing so callers see full runtime objects. */
export function hydrateStoredKvValue(key: string, value: unknown): unknown {
  if (key.startsWith('project:')) return hydrateProjectDocFromStorage(value);
  if (key.startsWith('versions:')) return transformVersions(value, hydrateProjectDocFromStorage);
  if (key.startsWith('external-proposal:')) return transformExternalProposal(value, hydrateProjectDocFromStorage);
  if (key.startsWith('proposal:') || key.startsWith('agent-session-proposal:')) {
    return transformProposalEnvelope(value, hydrateProjectDocFromStorage);
  }
  return value;
}
