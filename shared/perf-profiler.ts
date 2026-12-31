// Event schema and pure analysis for the session performance profiler. Runs in the
// renderer, the Electron main process and the server, so it has no imports.
//
// `t` is always epoch milliseconds at the START of what the event describes; a
// recorder that only learns the duration afterwards sets `t = Date.now() - durMs`.

export type PerfLayer = 'renderer' | 'main' | 'server';
export type PerfMetaValue = string | number | boolean | null;
export type PerfMetaRecord = Record<string, PerfMetaValue>;
export type PerfStallKind =
  | 'longtask' | 'raf_jank' | 'event_loop' | 'video_waiting' | 'video_stalled' | 'user_mark';

export interface PerfMetaEvent {
  type: 'meta';
  t: number;
  sessionId: string;
  event: 'start' | 'end' | 'project' | 'milestone';
  appVersion?: string;
  platform?: string;
  arch?: string;
  cpuCount?: number;
  totalMemMB?: number;
  pid?: number;
  projectId?: string | null;
  milestone?: string;
  /** Milestones only: time since the app started, so `t` is the moment it was reached. */
  durMs?: number;
  detail?: PerfMetaRecord;
}

export interface PerfSpanEvent {
  type: 'span';
  t: number;
  layer: PerfLayer;
  cat: string;
  op: string;
  durMs: number;
  waitMs?: number;
  ok: boolean;
  meta?: PerfMetaRecord;
}

export interface PerfStallEvent {
  type: 'stall';
  t: number;
  layer: PerfLayer;
  kind: PerfStallKind;
  durMs?: number;
  note?: string;
  meta?: PerfMetaRecord;
}

export interface PerfSampleEvent {
  type: 'sample';
  t: number;
  layer: PerfLayer;
  fps?: number;
  droppedFrames?: number;
  jsHeapMB?: number;
  rssMB?: number;
  cpuPct?: number;
  eventLoopP99Ms?: number;
  activeVideos?: number;
  activeFfmpeg?: number;
  queueDepth?: number;
  /** Taken only during server exports (never browser ones), so their summary is the load of those. */
  activeExports?: number;
  nodeHeapMB?: number;
  hostCpuPct?: number;
  /** In units of 1e6 bytes, like `totalMemMB`. */
  hostFreeMemMB?: number;
  hostUsedMemMB?: number;
  processes?: Array<{ type: string; cpuPct: number; memMB: number }>;
}

export type PerfEvent = PerfMetaEvent | PerfSpanEvent | PerfStallEvent | PerfSampleEvent;

export interface PerfHotspot {
  layer: PerfLayer;
  cat: string;
  op: string;
  count: number;
  errorCount: number;
  totalMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  /** Mean over the spans that reported a wait; absent when none did. */
  avgWaitMs?: number;
}

/** `min` is the interesting end for fps and free memory, `peak` for everything else. */
export interface PerfResourceStat { avg: number; min: number; peak: number }

const RESOURCE_KEYS = [
  'fps', 'jsHeapMB', 'rssMB', 'eventLoopP99Ms', 'activeFfmpeg', 'queueDepth',
  'activeExports', 'nodeHeapMB', 'hostCpuPct', 'hostFreeMemMB', 'hostUsedMemMB',
] as const;
export type PerfResourceKey = typeof RESOURCE_KEYS[number];

/** `meta` holds renderId, route, encoder, outputBytes, failure and so on. */
export interface PerfExport extends Pick<PerfSpanEvent, 't' | 'layer' | 'waitMs' | 'ok' | 'meta'> {
  /** Absent when the export started but its end was never recorded. */
  durMs?: number;
}

export interface PerfSessionSummary {
  sessionId: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  appVersion?: string;
  platform?: string;
  projectIds: string[];
  milestones: Array<{ t: number; milestone: string; durMs?: number }>;
  hotspots: PerfHotspot[];
  /** Failed or cancelled operations; the stages of a failed export count with it as one. */
  errorCount: number;
  /** The latest exports, oldest first. */
  exports: PerfExport[];
  stalls: { total: number; byKind: Partial<Record<PerfStallKind, number>>; worst: PerfStallEvent[] };
  marks: Array<{ index: number; t: number; note?: string; meta?: PerfMetaRecord }>;
  resources: Partial<Record<PerfResourceKey, PerfResourceStat>>;
  highlights: string[];
}

const MAX_HOTSPOTS = 30;
const MAX_WORST_STALLS = 20;
const MAX_EXPORTS = 20;
const MAX_WINDOW_EVENTS = 400;
const MAX_TEXT = 160;
const MAX_META_KEYS = 32;
const BURST_GAP_MS = 5_000;
const BURST_MIN = 3;

const SECRET_KEY = /token|secret|key|auth|cookie|password/i;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_HEX = /[0-9a-f]{12,}/gi;
/** Opaque ids (nanoid and friends): long, no separators, letters and digits mixed. */
const OPAQUE_ID = /^(?=.*\d)(?=.*[a-z])[a-z0-9_-]{16,}$/i;

export const roundMs = (value: number): number => Math.round(value * 10) / 10;

/** Route label with bounded cardinality: no origin, query, ids or user media names. */
export function normalizePerfRoute(url: string): string {
  const path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0] || '/';
  const isMedia = path.startsWith('/media/');
  return path.split('/').map((segment) => {
    const extension = /\.[a-z0-9]{1,8}$/i.exec(segment)?.[0];
    if (isMedia && extension) return `:id${extension}`;
    if (/^\d+$/.test(segment) || OPAQUE_ID.test(segment)) return ':id';
    return segment.replace(UUID, ':id').replace(LONG_HEX, ':id');
  }).join('/').slice(0, MAX_TEXT);
}

export function sanitizePerfMeta(meta?: Record<string, unknown>): PerfMetaRecord | undefined {
  if (!meta) return undefined;
  const clean: PerfMetaRecord = {};
  let kept = 0;
  for (const [name, value] of Object.entries(meta)) {
    if (kept === MAX_META_KEYS) break;
    if (SECRET_KEY.test(name)) continue;
    if (typeof value === 'string') clean[name] = value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT - 1)}…` : value;
    else if (value === null || typeof value === 'boolean' || Number.isFinite(value)) clean[name] = value as PerfMetaValue;
    else continue;
    kept += 1;
  }
  return kept ? clean : undefined;
}

/** Bookmarks are stamped by the server on arrival; the renderer sends when the user really pressed. */
export function markMoment(mark: { t: number; meta?: Record<string, unknown> }): number {
  const markedAt = mark.meta?.markedAt;
  return typeof markedAt === 'number' ? markedAt : mark.t;
}

/** Nearest-rank percentile of an ascending list. */
function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
}

function summarizeHotspots(spans: readonly PerfSpanEvent[]): PerfHotspot[] {
  const groups = new Map<string, PerfSpanEvent[]>();
  for (const span of spans) {
    const id = `${span.layer}\0${span.cat}\0${span.op}`;
    const group = groups.get(id);
    if (group) group.push(span);
    else groups.set(id, [span]);
  }
  return [...groups.values()].map((group) => {
    const durations = group.map((span) => span.durMs).sort((a, b) => a - b);
    const waits = group.flatMap((span) => span.waitMs ?? []);
    const { layer, cat, op } = group[0]!;
    return {
      layer, cat, op,
      count: group.length,
      errorCount: group.filter((span) => !span.ok).length,
      totalMs: roundMs(durations.reduce((sum, value) => sum + value, 0)),
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      maxMs: durations.at(-1)!,
      ...(waits.length ? { avgWaitMs: roundMs(waits.reduce((sum, value) => sum + value, 0) / waits.length) } : {}),
    };
  }).sort((a, b) => b.totalMs - a.totalMs).slice(0, MAX_HOTSPOTS);
}

function summarizeResources(samples: readonly PerfSampleEvent[]): PerfSessionSummary['resources'] {
  const resources: PerfSessionSummary['resources'] = {};
  for (const name of RESOURCE_KEYS) {
    const values = samples.flatMap((sample) => sample[name] ?? []);
    if (!values.length) continue;
    let [sum, min, peak] = [0, Infinity, -Infinity];
    for (const value of values) { sum += value; min = Math.min(min, value); peak = Math.max(peak, value); }
    resources[name] = { avg: roundMs(sum / values.length), min, peak };
  }
  return resources;
}

const EXPORT_START = 'export_start';
const isExportJob = (span: PerfSpanEvent): boolean => span.cat === 'export' && span.op === 'export.job';

function summarizeExports(metas: readonly PerfMetaEvent[], spans: readonly PerfSpanEvent[]): PerfExport[] {
  const jobs = spans.filter(isExportJob);
  const finished = new Set(jobs.map((job) => job.meta?.renderId));
  // Without an end event the session is either still running or died, and its file cannot tell which.
  const failure = metas.some((event) => event.event === 'end') ? 'interrupted' : 'interrupted_or_running';
  const unfinished = metas
    .filter((event) => event.milestone === EXPORT_START && !finished.has(event.detail?.renderId))
    .map(({ t, detail }): PerfExport => ({
      t, layer: detail?.route === 'browser' ? 'renderer' : 'server', ok: false, meta: { ...detail, failure },
    }));
  return [...jobs.map(({ t, layer, durMs, waitMs, ok, meta }) => ({ t, layer, durMs, waitMs, ok, meta })), ...unfinished]
    .sort((a, b) => a.t - b.t).slice(-MAX_EXPORTS);
}

function countErrors(spans: readonly PerfSpanEvent[]): number {
  const failed = spans.filter((span) => !span.ok);
  const failedJobs = new Set(failed.filter(isExportJob).map((span) => span.meta?.renderId));
  const isStageOfFailedJob = (span: PerfSpanEvent) =>
    span.cat === 'export' && !isExportJob(span) && !!span.meta?.renderId && failedJobs.has(span.meta.renderId);
  return failed.filter((span) => !isStageOfFailedJob(span)).length;
}

/** Runs of at least BURST_MIN playback waits, each within BURST_GAP_MS of the previous one. */
function countPlaybackBursts(waits: readonly PerfStallEvent[]): number {
  let bursts = 0;
  let run = 0;
  waits.forEach((wait, index) => {
    run = index > 0 && wait.t - waits[index - 1]!.t <= BURST_GAP_MS ? run + 1 : 1;
    if (run === BURST_MIN) bursts += 1;
  });
  return bursts;
}

function buildHighlights(
  hotspots: readonly PerfHotspot[],
  stalls: readonly PerfStallEvent[],
  worst: PerfStallEvent | undefined,
  resources: PerfSessionSummary['resources'],
  errorCount: number,
): string[] {
  const lines: string[] = [];
  const top = hotspots[0];
  if (top) lines.push(`Most time spent: ${top.layer}/${top.cat} ${top.op}: ${top.totalMs} ms over ${top.count} call(s), p95 ${top.p95Ms} ms, max ${top.maxMs} ms`);
  if (worst?.durMs) lines.push(`Worst stall: ${worst.layer} ${worst.kind} for ${worst.durMs} ms at ${new Date(worst.t).toISOString()}`);
  const waits = stalls.filter((stall) => stall.kind === 'video_waiting' || stall.kind === 'video_stalled');
  const bursts = countPlaybackBursts(waits);
  if (waits.length) lines.push(`Playback waited ${waits.length} time(s)${bursts ? `, including ${bursts} burst(s) of ${BURST_MIN} or more` : ''}`);
  if (errorCount) lines.push(`${errorCount} operation(s) failed or were cancelled`);
  if (resources.fps && resources.fps.min < 24) lines.push(`Lowest frame rate: ${resources.fps.min} fps (average ${resources.fps.avg})`);
  const { hostCpuPct, hostFreeMemMB } = resources;
  if (hostCpuPct) lines.push(`Load during server exports: host CPU ${hostCpuPct.avg}% on average, ${hostCpuPct.peak}% at its peak${hostFreeMemMB ? `; at least ${hostFreeMemMB.min} MB of RAM free` : ''}`);
  if (resources.rssMB) lines.push(`Peak RAM of one process: ${resources.rssMB.peak} MB`);
  return lines;
}

export function summarizePerfEvents(sessionId: string, events: readonly PerfEvent[]): PerfSessionSummary {
  const ordered = [...events].sort((a, b) => a.t - b.t);
  const metas = ordered.filter((event) => event.type === 'meta');
  const spans = ordered.filter((event) => event.type === 'span');
  const allStalls = ordered.filter((event) => event.type === 'stall');
  const start = metas.find((event) => event.event === 'start');
  const startedAt = ordered[0]?.t ?? 0;
  let endedAt = startedAt;
  for (const event of ordered) endedAt = Math.max(endedAt, eventEnd(event));

  // A mark is the user pointing at a moment, not a stall of its own.
  const stalls = allStalls.filter((stall) => stall.kind !== 'user_mark');
  const byKind: PerfSessionSummary['stalls']['byKind'] = {};
  for (const stall of stalls) byKind[stall.kind] = (byKind[stall.kind] ?? 0) + 1;
  const worst = [...stalls].sort((a, b) => (b.durMs ?? 0) - (a.durMs ?? 0)).slice(0, MAX_WORST_STALLS);

  const hotspots = summarizeHotspots(spans);
  const errorCount = countErrors(spans);
  const resources = summarizeResources(ordered.filter((event) => event.type === 'sample'));
  return {
    sessionId,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    appVersion: start?.appVersion,
    platform: start?.platform,
    projectIds: [...new Set(metas.flatMap((event) => event.projectId ?? []))],
    milestones: metas.flatMap((event) => event.event === 'milestone' && event.milestone && event.milestone !== EXPORT_START
      ? [{ t: event.t, milestone: event.milestone, ...(event.durMs === undefined ? {} : { durMs: event.durMs }) }]
      : []),
    hotspots,
    errorCount,
    exports: summarizeExports(metas, spans),
    stalls: { total: stalls.length, byKind, worst },
    marks: allStalls.filter((stall) => stall.kind === 'user_mark')
      .map(({ t, note, meta }, index) => ({ index, t, note, meta })),
    resources,
    highlights: buildHighlights(hotspots, stalls, worst[0], resources, errorCount),
  };
}

function eventEnd(event: PerfEvent): number {
  return event.t + (event.type === 'span' || event.type === 'stall' ? event.durMs ?? 0 : 0);
}

/** Which events survive when a window holds more than it may return. */
function windowPriority(event: PerfEvent): number {
  if (event.type === 'stall') return event.kind === 'user_mark' ? 1e12 : 1e9 + (event.durMs ?? 0);
  if (event.type === 'meta') return 1e9;
  if (event.type === 'sample') return 100;
  return event.durMs + (event.ok ? 0 : 1e9);
}

/** Events overlapping the window, so a long operation that began earlier still shows up. */
export function extractPerfWindow(
  events: readonly PerfEvent[], centerTs: number, windowSec = 15, maxEvents = MAX_WINDOW_EVENTS,
): PerfEvent[] {
  const from = centerTs - windowSec * 1000;
  const to = centerTs + windowSec * 1000;
  let inside = events.filter((event) => event.t <= to && eventEnd(event) >= from);
  if (inside.length > maxEvents) {
    inside = inside.sort((a, b) => windowPriority(b) - windowPriority(a)).slice(0, maxEvents);
  }
  return inside.sort((a, b) => a.t - b.t);
}

export interface ChromeTraceEvent {
  name: string;
  cat: string;
  ph: 'X' | 'i';
  /** Microseconds since the first event of the trace. */
  ts: number;
  dur?: number;
  s?: 'g';
  pid: number;
  tid: number;
  args: Record<string, unknown>;
}

const TRACE_PID: Record<PerfLayer, number> = { renderer: 1, main: 2, server: 3 };

/** Trace JSON for Perfetto / chrome://tracing. pid 1 = renderer, 2 = main, 3 = server. */
export function toChromeTraceEvents(events: readonly PerfEvent[]): { traceEvents: ChromeTraceEvent[] } {
  const ordered = [...events].sort((a, b) => a.t - b.t);
  const origin = ordered[0]?.t ?? 0;
  // Complete events on one thread must nest, so concurrent work goes to the first free lane.
  const lanes: Record<number, number[]> = { 1: [], 2: [], 3: [] };
  const place = (pid: number, event: PerfEvent): number => {
    const ends = lanes[pid]!;
    const free = ends.findIndex((end) => end <= event.t);
    const lane = free === -1 ? ends.length : free;
    ends[lane] = eventEnd(event);
    return lane + 1;
  };
  const trace = (event: PerfEvent, layer: PerfLayer, cat: string, name: string, args: Record<string, unknown>): ChromeTraceEvent => {
    const pid = TRACE_PID[layer];
    const ts = Math.round((event.t - origin) * 1000);
    const durMs = event.type === 'sample' ? undefined : event.durMs;
    return durMs
      ? { name, cat, ph: 'X', ts, dur: Math.round(durMs * 1000), pid, tid: place(pid, event), args }
      : { name, cat, ph: 'i', s: 'g', ts, pid, tid: 0, args };
  };
  return {
    traceEvents: ordered.flatMap((event) => {
      if (event.type === 'span') {
        const { layer, cat, op, ok, waitMs, meta } = event;
        return trace(event, layer, cat, op, { ok, waitMs, ...meta });
      }
      if (event.type === 'stall') return trace(event, event.layer, 'stall', event.kind, { note: event.note, ...event.meta });
      if (event.type === 'meta' && event.milestone) {
        return trace({ ...event, durMs: undefined }, 'main', 'milestone', event.milestone, { sinceStartMs: event.durMs, ...event.detail });
      }
      return [];
    }),
  };
}

const cell = (value: unknown): string => String(value ?? '–').replace(/\|/g, '\\|').replace(/\s+/g, ' ');

function table(head: string[], rows: unknown[][]): string {
  return [head, head.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n');
}

export function formatPerfSummaryMarkdown(summary: PerfSessionSummary): string {
  const at = (t: number) => new Date(t).toISOString();
  const sections: Array<[string, string]> = [
    ['Highlights', summary.highlights.map((line) => `- ${line}`).join('\n')],
    ['User marks', summary.marks.map((mark) => `- #${mark.index} ${at(mark.t)} ${cell(mark.note ?? '(no note)')}`).join('\n')],
    ['Hotspots', summary.hotspots.length ? table(
      ['Operation', 'Count', 'Errors', 'Total ms', 'p50', 'p95', 'Max', 'Avg wait'],
      summary.hotspots.slice(0, 15).map((spot) => [
        `${spot.layer}/${spot.cat} ${spot.op}`, spot.count, spot.errorCount, spot.totalMs, spot.p50Ms, spot.p95Ms, spot.maxMs, spot.avgWaitMs,
      ]),
    ) : ''],
    ['Exports', summary.exports.length ? table(
      ['At', 'Result', 'ms', 'Queued ms', 'Route', 'Codec', 'Encoder', 'Frames', 'fps', 'Bytes', 'Render id'],
      summary.exports.map(({ t, ok, durMs, waitMs, meta = {} }) => [
        at(t), ok ? 'ok' : meta.failure ?? 'failed', durMs, waitMs, meta.route, meta.codec, meta.encoder, meta.frames, meta.fps,
        meta.outputBytes, meta.renderId,
      ]),
    ) : ''],
    ['Worst stalls', summary.stalls.worst.length ? table(
      ['At', 'Layer', 'Kind', 'ms', 'Note'],
      summary.stalls.worst.slice(0, 10).map((stall) => [at(stall.t), stall.layer, stall.kind, stall.durMs, stall.note]),
    ) : ''],
    ['Resources', Object.keys(summary.resources).length ? table(
      ['Metric', 'Average', 'Min', 'Peak'],
      Object.entries(summary.resources).map(([name, stat]) => [name, stat.avg, stat.min, stat.peak]),
    ) + (summary.resources.activeExports
      ? '\n\nactiveExports, nodeHeapMB and host* are sampled only during server exports, not browser exports.' : '') : ''],
    ['Milestones', summary.milestones.map((item) => `- ${cell(item.milestone)}${item.durMs === undefined ? '' : `: ${item.durMs} ms`}`).join('\n')],
  ];
  return [
    `# OpenChatCut performance session ${summary.sessionId}`,
    `- Started: ${at(summary.startedAt)}\n- Duration: ${Math.round(summary.durationMs / 1000)} s\n`
      + `- App: ${summary.appVersion ?? 'unknown'} on ${summary.platform ?? 'unknown'}\n`
      + `- Projects: ${summary.projectIds.join(', ') || 'none'}\n- Stalls: ${summary.stalls.total}`,
    ...sections.flatMap(([title, body]) => (body ? [`## ${title}\n\n${body}`] : [])),
  ].join('\n\n') + '\n';
}
