// Reversible storage codec for project-store KV entries.
//
// Stores each distinct transcript once per document: clip-level copies become a
// lightweight reference to their source asset's transcript or to a per-document
// pool, and are restored as shared array references on load. Also strips dead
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

interface TranscriptEntry {
  readonly transcript: unknown[];
  json: string | null;
  uses: number;
  poolIndex: number | null;
}

const transcriptEntry = (transcript: unknown[]): TranscriptEntry => (
  { transcript, json: null, uses: 0, poolIndex: null }
);

const matchesEntry = (candidate: unknown[], entry: TranscriptEntry): boolean => (
  sameTranscript(candidate, entry.transcript, () => (entry.json ??= JSON.stringify(entry.transcript)))
);

function buildAssetTranscriptMap(
  assets: unknown[],
  requireNonEmpty: boolean,
): Map<string, TranscriptEntry> {
  const map = new Map<string, TranscriptEntry>();
  for (const asset of assets) {
    if (!isRecord(asset) || typeof asset.id !== 'string' || !Array.isArray(asset.transcript)) continue;
    if (requireNonEmpty && asset.transcript.length === 0) continue;
    map.set(asset.id, transcriptEntry(asset.transcript));
  }
  return map;
}

/** Groups equal transcripts by content; array identity short-circuits repeat lookups. */
function createTranscriptInterner(): (transcript: unknown[]) => TranscriptEntry {
  const entries: TranscriptEntry[] = [];
  const byIdentity = new Map<unknown[], TranscriptEntry>();
  return (transcript) => {
    let entry = byIdentity.get(transcript)
      ?? entries.find((known) => matchesEntry(transcript, known));
    if (!entry) entries.push(entry = transcriptEntry(transcript));
    byIdentity.set(transcript, entry);
    return entry;
  };
}

/** Map every clip in every timeline, keeping references for anything unchanged. */
function mapTimelineItems(
  timelines: unknown[],
  mapItem: (item: Record<string, unknown>) => Record<string, unknown>,
): unknown[] {
  let timelinesChanged = false;
  const next = timelines.map((timeline) => {
    if (!isRecord(timeline) || !Array.isArray(timeline.items)) return timeline;
    let itemsChanged = false;
    const items = timeline.items.map((item: unknown) => {
      if (!isRecord(item)) return item;
      const mapped = mapItem(item);
      if (mapped !== item) itemsChanged = true;
      return mapped;
    });
    if (!itemsChanged) return timeline;
    timelinesChanged = true;
    return { ...timeline, items };
  });
  return timelinesChanged ? next : timelines;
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
 * Compact a ProjectDoc for persistence. A clip whose transcript matches its
 * source asset's stores `transcriptRef: 'asset'`; any other transcript shared
 * by several clips (e.g. one superseded by re-transcription) is stored once in
 * the doc-level `transcriptPool` and referenced by index. Input is never mutated.
 */
export function compactProjectDocForStorage<T>(value: T): T {
  if (!isSupportedProjectDoc(value)) {
    return value;
  }
  const assetMap = buildAssetTranscriptMap(value.assets, true);
  const intern = createTranscriptInterner();
  // First pass marks asset matches and counts how many clips share the rest.
  const shared = new Map<Record<string, unknown>, TranscriptEntry | 'asset'>();
  mapTimelineItems(value.timelines, (item) => {
    if (!Array.isArray(item.transcript) || item.transcript.length === 0) return item;
    const asset = typeof item.sourceAssetId === 'string' ? assetMap.get(item.sourceAssetId) : undefined;
    if (asset && matchesEntry(item.transcript, asset)) {
      shared.set(item, 'asset');
      return item;
    }
    const entry = intern(item.transcript);
    entry.uses += 1;
    shared.set(item, entry);
    return item;
  });

  // Extend an existing pool so compacting an already compact doc keeps its refs valid.
  const transcriptPool: unknown[] = Array.isArray(value.transcriptPool) ? [...value.transcriptPool] : [];
  const timelines = mapTimelineItems(value.timelines, (item) => {
    const entry = shared.get(item);
    if (!entry || (entry !== 'asset' && entry.uses < 2)) return item;
    const { transcript: _omitted, ...rest } = item;
    if (entry === 'asset') return { ...rest, transcriptRef: 'asset' };
    entry.poolIndex ??= transcriptPool.push(entry.transcript) - 1;
    return { ...rest, transcriptRef: entry.poolIndex };
  });
  if (timelines === value.timelines) return value;
  return { ...value, timelines, ...(transcriptPool.length ? { transcriptPool } : {}) } as T;
}

/**
 * Hydrate a persisted ProjectDoc back into runtime form: resolves asset and
 * pool references to shared arrays, and re-shares legacy duplicated clip
 * transcripts in memory so V8 and Electron IPC structured clone keep one copy
 * instead of N. Input is never mutated.
 */
export function hydrateProjectDocFromStorage<T>(value: T): T {
  if (!isSupportedProjectDoc(value)) {
    return value;
  }
  const assetMap = buildAssetTranscriptMap(value.assets, false);
  const intern = createTranscriptInterner();
  const { transcriptPool, ...doc } = value;
  const pool: unknown[] = Array.isArray(transcriptPool) ? transcriptPool : [];
  const timelines = mapTimelineItems(value.timelines, (item) => {
    const asset = typeof item.sourceAssetId === 'string' ? assetMap.get(item.sourceAssetId) : undefined;
    if (item.transcriptRef === 'asset' || typeof item.transcriptRef === 'number') {
      const { transcriptRef, ...rest } = item;
      const transcript = transcriptRef === 'asset' ? asset?.transcript : pool[transcriptRef as number];
      return Array.isArray(transcript) ? { ...rest, transcript } : rest;
    }
    if (!Array.isArray(item.transcript) || item.transcript.length === 0) return item;
    const { transcript } = asset && matchesEntry(item.transcript, asset) ? asset : intern(item.transcript);
    return transcript === item.transcript ? item : { ...item, transcript };
  });
  if (timelines === value.timelines && transcriptPool === undefined) return value;
  return { ...doc, timelines } as T;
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

function transformVersion(entry: unknown, transformDoc: <T>(doc: T) => T): unknown {
  if (!isRecord(entry) || !('doc' in entry)) return entry;
  const transformed = transformDoc(entry.doc);
  return transformed === entry.doc ? entry : { ...entry, doc: transformed };
}

function transformVersions(value: unknown, transformDoc: <T>(doc: T) => T): unknown {
  if (!Array.isArray(value)) return value;
  const next = value.map((entry) => transformVersion(entry, transformDoc));
  return next.some((entry, index) => entry !== value[index]) ? next : value;
}

function transformProposalEnvelope(value: unknown, transformDoc: <T>(doc: T) => T): unknown {
  if (!isRecord(value)) return value;
  if ('proposal' in value && isRecord(value.proposal)) {
    const transformed = transformProposal(value.proposal, transformDoc);
    return transformed === value.proposal ? value : { ...value, proposal: transformed };
  }
  return transformProposal(value, transformDoc);
}

/** An export-recovery record carries one timeline's state: treat it as a one-timeline document. */
function transformExportRecovery(value: unknown, transformDoc: <T>(doc: T) => T): unknown {
  if (!isRecord(value) || !isRecord(value.state) || !Array.isArray(value.state.items)) return value;
  const { transcriptPool, ...state } = value.state;
  const doc: Record<string, unknown> & { timelines: Array<{ items: unknown }> } = {
    assets: Array.isArray(state.assets) ? state.assets : [],
    timelines: [{ items: state.items }],
    ...(transcriptPool === undefined ? {} : { transcriptPool }),
  };
  const next = transformDoc(doc);
  if (next === doc) return value;
  return {
    ...value,
    state: {
      ...state,
      items: next.timelines[0]!.items,
      ...(next.transcriptPool === undefined ? {} : { transcriptPool: next.transcriptPool }),
    },
  };
}

/** Compact a project-store KV value before JSON serialization or IndexedDB writes. */
export function compactStoredKvValue(key: string, value: unknown): unknown {
  if (key.startsWith('project:')) return compactProjectDocForStorage(value);
  if (key.startsWith('version:')) return transformVersion(value, compactProjectDocForStorage);
  if (key.startsWith('versions:')) return transformVersions(value, compactProjectDocForStorage);
  if (key.startsWith('external-proposal:')) return transformExternalProposal(value, compactProjectDocForStorage);
  if (key.startsWith('export-recovery:')) return transformExportRecovery(value, compactProjectDocForStorage);
  if (key.startsWith('proposal:') || key.startsWith('agent-session-proposal:')) {
    return transformProposalEnvelope(value, compactProjectDocForStorage);
  }
  return value;
}

/** Hydrate a project-store KV value after JSON parsing so callers see full runtime objects. */
export function hydrateStoredKvValue(key: string, value: unknown): unknown {
  if (key.startsWith('project:')) return hydrateProjectDocFromStorage(value);
  if (key.startsWith('version:')) return transformVersion(value, hydrateProjectDocFromStorage);
  if (key.startsWith('versions:')) return transformVersions(value, hydrateProjectDocFromStorage);
  if (key.startsWith('external-proposal:')) return transformExternalProposal(value, hydrateProjectDocFromStorage);
  if (key.startsWith('export-recovery:')) return transformExportRecovery(value, hydrateProjectDocFromStorage);
  if (key.startsWith('proposal:') || key.startsWith('agent-session-proposal:')) {
    return transformProposalEnvelope(value, hydrateProjectDocFromStorage);
  }
  return value;
}
