// Always-on session profiler storage: one bounded NDJSON file per app/server launch in
// `<dataDir>/profiles/`. A host calls startPerfRecorder() once; until then (CLI, verifies,
// OPENCHATCUT_PROFILER=0) every record* call is a no-op, so instrumented modules stay free.
import { appendFileSync, createReadStream, mkdirSync } from 'node:fs';
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { arch, availableParallelism, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import {
  extractPerfWindow,
  markMoment,
  roundMs,
  sanitizePerfMeta,
  summarizePerfEvents,
  toChromeTraceEvents,
  type PerfEvent,
  type PerfHotspot,
  type PerfLayer,
  type PerfMetaEvent,
  type PerfSampleEvent,
  type PerfSessionSummary,
  type PerfSpanEvent,
  type PerfStallEvent,
  type PerfStallKind,
} from '../shared/perf-profiler.ts';
import { runtimeProfile } from './runtime-profile.ts';

const FLUSH_MS = 2_000;
/** Flush early when this much is buffered, so a burst cannot grow memory until the timer. */
const FLUSH_CHARS = 256 * 1024;
export const SESSION_SOFT_CAP_BYTES = 20 * 1024 * 1024;
export const MAX_SESSION_FILES = 20;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const KEEP_SPAN_MS = 100;
const MAX_TEXT = 160;
const SESSION_ID = /^\d{8}-\d{6}-\d+$/;
const SESSION_FILE = /^session-(\d{8}-\d{6}-\d+)\.ndjson$/;

export function perfProfilerEnabled(value = process.env.OPENCHATCUT_PROFILER): boolean {
  return !/^(?:0|false|off)$/i.test(value?.trim() ?? '');
}

export function perfProfileDir(): string {
  return join(runtimeProfile().rootDir, 'profiles');
}

const sessionFile = (dir: string, sessionId: string) => join(dir, `session-${sessionId}.ndjson`);

export interface PerfRecorderOptions {
  dir?: string;
  appVersion?: string;
  pid?: number;
  now?: number;
  softCapBytes?: number;
}

export class PerfRecorder {
  readonly sessionId: string;
  readonly startedAt: number;
  readonly dir: string;
  private readonly softCapBytes: number;
  private pending = '';
  private bytes = 0;
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(options: PerfRecorderOptions = {}) {
    const pid = options.pid ?? process.pid;
    this.startedAt = options.now ?? Date.now();
    this.dir = options.dir ?? perfProfileDir();
    this.softCapBytes = options.softCapBytes ?? SESSION_SOFT_CAP_BYTES;
    const stamp = new Date(this.startedAt).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    this.sessionId = `${stamp}-${pid}`;
    this.append({
      type: 'meta', t: this.startedAt, sessionId: this.sessionId, event: 'start',
      appVersion: options.appVersion, platform: platform(), arch: arch(),
      cpuCount: availableParallelism(), totalMemMB: Math.round(totalmem() / 1e6), pid,
    });
  }

  append(event: PerfEvent): void {
    // Past the cap only cheap successful spans are dropped: what remains is rare by nature.
    if (this.bytes >= this.softCapBytes && event.type === 'span' && event.ok && event.durMs < KEEP_SPAN_MS) return;
    const line = `${JSON.stringify(event)}\n`;
    this.pending += line;
    this.bytes += Buffer.byteLength(line);
    if (this.pending.length >= FLUSH_CHARS) void this.flush();
    else this.timer ??= setTimeout(() => { void this.flush(); }, FLUSH_MS).unref();
  }

  /** Resolves once everything recorded so far is on disk (or was dropped by a write error). */
  flush(): Promise<void> {
    const chunk = this.takePending();
    if (chunk) {
      this.writing = this.writing.then(async () => {
        await mkdir(this.dir, { recursive: true });
        await appendFile(sessionFile(this.dir, this.sessionId), chunk);
      }).catch(() => { /* Profiling is best effort: a full disk must never reach the app. */ });
    }
    return this.writing;
  }

  /** For process exit only.
   *  ponytail: a chunk that flush() is writing at that very moment can be lost. */
  flushSync(): void {
    const chunk = this.takePending();
    if (!chunk) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(sessionFile(this.dir, this.sessionId), chunk);
    } catch {
      // Best effort, as in flush().
    }
  }

  private takePending(): string {
    clearTimeout(this.timer);
    this.timer = undefined;
    const chunk = this.pending;
    this.pending = '';
    return chunk;
  }
}

/** Delete the oldest sessions beyond the count and size limits; `current` always stays. */
export async function prunePerfSessions(dir: string, current?: string, maxTotalBytes = MAX_TOTAL_BYTES): Promise<void> {
  const files = (await listSessionFiles(dir)).filter((file) => file.sessionId !== current);
  let kept = current ? 1 : 0;
  let bytes = 0;
  for (const file of files) {
    bytes += file.sizeBytes;
    kept += 1;
    if (kept > MAX_SESSION_FILES || bytes > maxTotalBytes) await unlink(join(dir, file.fileName)).catch(() => {});
  }
}

let recorder: PerfRecorder | null = null;
const stopOnExit = () => stopPerfRecorder();

/** Begin this process's session. Idempotent: the desktop main process and the server it
 *  embeds share one session, and whoever starts first names it. */
export function startPerfRecorder(options: PerfRecorderOptions = {}): PerfRecorder | null {
  if (recorder || !perfProfilerEnabled()) return recorder;
  recorder = new PerfRecorder({ appVersion: process.env.npm_package_version, ...options });
  process.once('exit', stopOnExit);
  void prunePerfSessions(recorder.dir, recorder.sessionId).catch(() => {});
  return recorder;
}

export function stopPerfRecorder(): void {
  if (!recorder) return;
  recordPerfMeta({ event: 'end' });
  recorder.flushSync();
  recorder = null;
  process.removeListener('exit', stopOnExit);
}

export function getPerfRecorder(): PerfRecorder | null {
  return recorder;
}

/** `t` defaults to "it just finished": now minus the duration. */
type Recordable<T> = Omit<T, 'type' | 't' | 'sessionId'> & { t?: number };

export function recordPerfSpan(span: Recordable<PerfSpanEvent>): void {
  recorder?.append({
    type: 'span', t: Math.round(Date.now() - span.durMs), ...span,
    durMs: roundMs(span.durMs),
    ...(span.waitMs === undefined ? {} : { waitMs: roundMs(span.waitMs) }),
    meta: sanitizePerfMeta(span.meta),
  });
}

export function recordPerfStall(stall: Recordable<PerfStallEvent>): PerfStallEvent | null {
  if (!recorder) return null;
  const event: PerfStallEvent = {
    type: 'stall', t: Math.round(Date.now() - (stall.durMs ?? 0)), ...stall, meta: sanitizePerfMeta(stall.meta),
  };
  recorder.append(event);
  return event;
}

export function recordPerfSample(sample: Recordable<PerfSampleEvent>): void {
  recorder?.append({ type: 'sample', t: Date.now(), ...sample });
}

export function recordPerfMeta(meta: Recordable<PerfMetaEvent>): void {
  recorder?.append({
    type: 'meta', t: Date.now(), sessionId: recorder.sessionId, ...meta, detail: sanitizePerfMeta(meta.detail),
  });
}

export interface TimedPerfSpan extends Omit<Recordable<PerfSpanEvent>, 'layer' | 'durMs' | 'ok' | 't'> {
  layer?: PerfLayer;
  /** Successful spans shorter than this are not worth a line. */
  minMs?: number;
}

/** Time `work`. `span` is read when the work settles, so the work may still refine it. */
export async function timePerfSpan<T>(span: TimedPerfSpan, work: () => Promise<T>): Promise<T> {
  if (!recorder) return work();
  const started = performance.now();
  let ok = false;
  try {
    const result = await work();
    ok = true;
    return result;
  } finally {
    const { minMs = 10, ...rest } = span;
    const durMs = performance.now() - started;
    if (!ok || durMs >= minMs) recordPerfSpan({ layer: 'server', ...rest, durMs, ok });
  }
}

const LAYERS: readonly unknown[] = ['renderer', 'main', 'server'] satisfies PerfLayer[];
const STALL_KINDS: readonly unknown[] = [
  'longtask', 'raf_jank', 'event_loop', 'video_waiting', 'video_stalled', 'user_mark',
] satisfies PerfStallKind[];
const SAMPLE_FIELDS = [
  'fps', 'droppedFrames', 'jsHeapMB', 'rssMB', 'cpuPct', 'eventLoopP99Ms', 'activeVideos', 'activeFfmpeg', 'queueDepth',
] as const;

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? roundMs(value) : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value.slice(0, MAX_TEXT) : undefined;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Rebuild an untrusted event from its known fields; null when it is not a valid one.
 *  Session start/end belong to the recorder and cannot be ingested. */
function parsePerfEvent(value: unknown, session: PerfRecorder): PerfEvent | null {
  const raw = record(value);
  const time = count(raw?.t);
  if (!raw || time === undefined) return null;
  // A page outlives server restarts and clocks jump: keep the event inside this session.
  const t = Math.min(Math.max(time, session.startedAt), Date.now());
  const layer = raw.layer as PerfLayer;
  const durMs = count(raw.durMs);
  const meta = sanitizePerfMeta(record(raw.meta));
  if (raw.type === 'meta') {
    if (raw.event !== 'project' && raw.event !== 'milestone') return null;
    return {
      type: 'meta', t, sessionId: session.sessionId, event: raw.event, projectId: text(raw.projectId),
      milestone: text(raw.milestone), durMs, detail: sanitizePerfMeta(record(raw.detail)),
    };
  }
  if (!LAYERS.includes(layer)) return null;
  if (raw.type === 'span') {
    const cat = text(raw.cat);
    const op = text(raw.op)?.split('?', 1)[0];
    if (!cat || !op || durMs === undefined || typeof raw.ok !== 'boolean') return null;
    return { type: 'span', t, layer, cat, op, durMs, waitMs: count(raw.waitMs), ok: raw.ok, meta };
  }
  if (raw.type === 'stall') {
    if (!STALL_KINDS.includes(raw.kind)) return null;
    return { type: 'stall', t, layer, kind: raw.kind as PerfStallKind, durMs, note: text(raw.note), meta };
  }
  if (raw.type !== 'sample') return null;
  const sample: PerfSampleEvent = { type: 'sample', t, layer };
  for (const field of SAMPLE_FIELDS) sample[field] = count(raw[field]);
  return sample;
}

/** Append untrusted events to the current session; returns how many were accepted. */
export function ingestPerfEvents(values: readonly unknown[]): number {
  if (!recorder) return 0;
  let accepted = 0;
  for (const value of values) {
    const event = parsePerfEvent(value, recorder);
    if (!event) continue;
    recorder.append(event);
    accepted += 1;
  }
  return accepted;
}

interface PerfSessionFile { sessionId: string; fileName: string; sizeBytes: number; mtimeMs: number }

/** Newest first: the UTC start stamp leads the file name. */
async function listSessionFiles(dir: string): Promise<PerfSessionFile[]> {
  const names = await readdir(dir).catch(() => []);
  const files = await Promise.all(names.map(async (fileName) => {
    const sessionId = SESSION_FILE.exec(fileName)?.[1];
    const info = sessionId ? await stat(join(dir, fileName)).catch(() => null) : null;
    return sessionId && info?.isFile() ? { sessionId, fileName, sizeBytes: info.size, mtimeMs: info.mtimeMs } : [];
  }));
  return files.flat().sort((a, b) => b.fileName.localeCompare(a.fileName));
}

/** Path of a session's file with everything recorded so far on disk; null for an invalid id. */
export async function perfSessionPath(sessionId: string, dir = perfProfileDir()): Promise<string | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  if (sessionId === recorder?.sessionId) await recorder.flush();
  return sessionFile(dir, sessionId);
}

/** Streamed, so a large session yields to the event loop between chunks. Empty when unknown. */
export async function readPerfSessionEvents(sessionId: string, dir = perfProfileDir()): Promise<PerfEvent[]> {
  const path = await perfSessionPath(sessionId, dir);
  if (!path) return [];
  const events: PerfEvent[] = [];
  const parse = (line: string) => {
    if (!line) return;
    try { events.push(JSON.parse(line) as PerfEvent); } catch { /* Torn by a crash mid-write. */ }
  };
  let rest = '';
  try {
    for await (const chunk of createReadStream(path, { encoding: 'utf8', highWaterMark: 512 * 1024 })) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      lines.forEach(parse);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  parse(rest);
  return events;
}

export interface PerfSessionInfo {
  sessionId: string;
  fileName: string;
  startedAt: number;
  durationMs: number;
  sizeBytes: number;
  projectIds: string[];
  stallCount: number;
  markCount: number;
  topHotspot: PerfHotspot | null;
}

/** Finished sessions never change, so each file is parsed once per process. */
const infoCache = new Map<string, { mtimeMs: number; info: PerfSessionInfo }>();

/** Newest first. `limit` spares parsing the sessions beyond it. */
export async function listPerfSessions(dir = perfProfileDir(), limit?: number): Promise<PerfSessionInfo[]> {
  if (recorder?.dir === dir) await recorder.flush();
  const sessions: PerfSessionInfo[] = [];
  for (const { sessionId, fileName, sizeBytes, mtimeMs } of (await listSessionFiles(dir)).slice(0, limit)) {
    const path = join(dir, fileName);
    const cached = infoCache.get(path);
    if (cached?.mtimeMs === mtimeMs && cached.info.sizeBytes === sizeBytes) {
      sessions.push(cached.info);
      continue;
    }
    const summary = summarizePerfEvents(sessionId, await readPerfSessionEvents(sessionId, dir));
    const info: PerfSessionInfo = {
      sessionId, fileName, sizeBytes,
      startedAt: summary.startedAt,
      durationMs: summary.durationMs,
      projectIds: summary.projectIds,
      stallCount: summary.stalls.total,
      markCount: summary.marks.length,
      topHotspot: summary.hotspots[0] ?? null,
    };
    infoCache.set(path, { mtimeMs, info });
    sessions.push(info);
  }
  return sessions;
}

/** The requested session, else the running one, else the newest on disk. */
export async function resolvePerfSessionId(sessionId?: string | null, dir = perfProfileDir()): Promise<string | null> {
  return sessionId || recorder?.sessionId || (await listSessionFiles(dir))[0]?.sessionId || null;
}

/** Null when the session does not exist. */
export async function getPerfSessionSummary(sessionId?: string | null, dir = perfProfileDir()): Promise<PerfSessionSummary | null> {
  const id = await resolvePerfSessionId(sessionId, dir);
  const events = id ? await readPerfSessionEvents(id, dir) : [];
  return id && events.length ? summarizePerfEvents(id, events) : null;
}

export interface PerfWindow { sessionId: string; centerTs: number; windowSec: number; events: PerfEvent[] }

/** Centred on `aroundTs`, else on the mark, else on the last mark, else on the session's end. */
export async function getPerfSessionWindow(
  options: { sessionId?: string | null; aroundTs?: number; markIndex?: number; windowSec?: number } = {},
  dir = perfProfileDir(),
): Promise<PerfWindow | null> {
  const id = await resolvePerfSessionId(options.sessionId, dir);
  const events = id ? await readPerfSessionEvents(id, dir) : [];
  if (!id || !events.length) return null;
  const { marks, endedAt } = summarizePerfEvents(id, events);
  const mark = options.markIndex === undefined ? marks.at(-1) : marks[options.markIndex];
  const centerTs = options.aroundTs ?? (mark ? markMoment(mark) : options.markIndex === undefined ? endedAt : undefined);
  if (centerTs === undefined) return null;
  const windowSec = Math.min(300, Math.max(1, options.windowSec ?? 15));
  return { sessionId: id, centerTs, windowSec, events: extractPerfWindow(events, centerTs, windowSec) };
}

export async function exportPerfChromeTrace(sessionId?: string | null, dir = perfProfileDir()) {
  const id = await resolvePerfSessionId(sessionId, dir);
  const events = id ? await readPerfSessionEvents(id, dir) : [];
  return events.length ? toChromeTraceEvents(events) : null;
}
