// `occ perf ...` — read the session profiler's recordings straight from
// <data dir>/profiles, so a slow session can be inspected after the app is closed.
import { writeFile } from 'node:fs/promises';
import { formatPerfSummaryMarkdown, type PerfEvent } from '../../shared/perf-profiler.ts';
import {
  exportPerfChromeTrace,
  getPerfSessionSummary,
  getPerfSessionWindow,
  listPerfSessions,
  perfProfileDir,
  resolvePerfSessionId,
} from '../../server/perf-store.ts';
import { flagText, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { formatDuration, formatTimestamp, printJson, renderTable, writeStdout } from '../output.ts';
import { positiveInteger } from './common.ts';

/** No --project: a recording belongs to an app launch, not to a project. */
const FLAGS = ['json', 'data-dir', 'help'] as const;

export async function runPerfCommand(
  positionals: readonly string[],
  commandLine: CommandLine,
  json: boolean,
): Promise<void> {
  const [subcommand, extra] = positionals;
  if (extra !== undefined) throw new UsageError(`unexpected argument "${extra}" (pick a session with --session <id>)`);
  switch (subcommand) {
    case 'sessions':
      return sessionsCommand(commandLine, json);
    case 'summary':
      return summaryCommand(commandLine, json);
    case 'window':
      return windowCommand(commandLine, json);
    case 'export-trace':
      return exportTraceCommand(commandLine, json);
    case undefined:
      throw new UsageError('perf needs a subcommand: sessions, summary, window, export-trace');
    default:
      throw new UsageError(`unknown perf subcommand "${subcommand}" (try: sessions, summary, window, export-trace)`);
  }
}

function sessionNotFound(sessionId: string | undefined): CliError {
  return new CliError(sessionId
    ? `No performance session ${sessionId}. Run \`occ perf sessions\` to list them.`
    : `No performance sessions recorded in ${perfProfileDir()}.`);
}

async function sessionsCommand(commandLine: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(commandLine, [...FLAGS, 'limit']);
  const limit = flagText(commandLine, 'limit');
  const sessions = await listPerfSessions(undefined, limit === undefined ? undefined : positiveInteger(limit, 'limit'));
  if (json) {
    printJson(sessions);
    return;
  }
  if (sessions.length === 0) {
    writeStdout(`No performance sessions recorded in ${perfProfileDir()}.`);
    return;
  }
  writeStdout(renderTable(
    ['SESSION', 'STARTED (UTC)', 'DURATION', 'STALLS', 'MARKS', 'SIZE', 'PROJECTS', 'TOP HOTSPOT'],
    sessions.map(({ topHotspot: top, ...session }) => [
      session.sessionId,
      formatTimestamp(session.startedAt),
      formatDuration(session.durationMs, 1000),
      String(session.stallCount),
      String(session.markCount),
      `${(session.sizeBytes / 1024).toFixed(1)}KB`,
      session.projectIds.join(',') || '-',
      top ? `${top.layer}/${top.cat} ${top.op} (${top.totalMs}ms)` : '-',
    ]),
  ));
}

async function summaryCommand(commandLine: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(commandLine, [...FLAGS, 'session']);
  const sessionId = flagText(commandLine, 'session');
  const summary = await getPerfSessionSummary(sessionId);
  if (!summary) throw sessionNotFound(sessionId);
  if (json) printJson(summary);
  else writeStdout(formatPerfSummaryMarkdown(summary));
}

/** The largest epoch ms a Date can hold. */
const MAX_EPOCH_MS = 8.64e15;

/** Epoch ms, or the ISO time the summary and window print. */
function parseTime(input: string): number {
  const time = /^\d+$/.test(input) ? Number(input) : /^\d{4}-\d\d-\d\dT.*Z$/.test(input) ? Date.parse(input) : NaN;
  // Negated, so NaN is refused too.
  if (!(Math.abs(time) <= MAX_EPOCH_MS)) throw new UsageError(`--around expects epoch milliseconds or an ISO time ending in Z, got "${input}"`);
  return time;
}

function eventRow(event: PerfEvent, centerTs: number): string[] {
  const offset = (event.t - centerTs) / 1000;
  const layer = event.type === 'meta' ? '-' : event.layer;
  const details = (values: object) => Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
    .join(' ');
  const row = (what: string, rest: object, durMs?: number) => [
    new Date(event.t).toISOString(), `${offset < 0 ? '' : '+'}${offset.toFixed(3)}s`, layer, event.type, what,
    durMs === undefined ? '-' : String(durMs), details(rest),
  ];
  if (event.type === 'span') {
    return row(`${event.cat} ${event.op}`, { ...(event.ok ? {} : { failed: true }), waitMs: event.waitMs, ...event.meta }, event.durMs);
  }
  if (event.type === 'stall') return row(event.kind, { note: event.note, ...event.meta }, event.durMs);
  if (event.type === 'meta') {
    return row(event.milestone ?? event.event, { projectId: event.projectId, ...event.detail }, event.durMs);
  }
  const { type: _type, t: _t, layer: _layer, ...sample } = event;
  return row('-', sample);
}

async function windowCommand(commandLine: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(commandLine, [...FLAGS, 'session', 'mark', 'around', 'window']);
  const mark = flagText(commandLine, 'mark');
  const around = flagText(commandLine, 'around');
  const seconds = flagText(commandLine, 'window');
  if (mark !== undefined && around !== undefined) throw new UsageError('use either --mark or --around, not both');
  if (mark !== undefined && !/^\d+$/.test(mark)) throw new UsageError(`--mark expects a 0-based mark index, got "${mark}"`);
  const aroundTs = around === undefined ? undefined : parseTime(around);
  const windowSec = seconds === undefined ? undefined : positiveInteger(seconds, 'window');

  const requested = flagText(commandLine, 'session');
  const summary = await getPerfSessionSummary(requested);
  if (!summary) throw sessionNotFound(requested);
  const window = await getPerfSessionWindow({
    sessionId: summary.sessionId,
    // A session without stalls falls through to the store's default: last mark, else the end.
    aroundTs: aroundTs ?? (mark === undefined ? summary.stalls.worst[0]?.t : undefined),
    markIndex: mark === undefined ? undefined : Number(mark),
    windowSec,
  });
  if (!window) throw new CliError(`Session ${summary.sessionId} has no mark ${mark} (marks recorded: ${summary.marks.length}).`);
  if (json) {
    printJson(window);
    return;
  }
  writeStdout(`session ${window.sessionId}  ±${window.windowSec}s around ${new Date(window.centerTs).toISOString()}`);
  writeStdout(window.events.length === 0 ? 'No events in this window.' : renderTable(
    ['TIME', 'OFFSET', 'LAYER', 'TYPE', 'EVENT', 'MS', 'DETAILS'],
    window.events.map((event) => eventRow(event, window.centerTs)),
  ));
}

async function exportTraceCommand(commandLine: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(commandLine, [...FLAGS, 'session', 'out']);
  const requested = flagText(commandLine, 'session');
  const out = flagText(commandLine, 'out');
  const sessionId = await resolvePerfSessionId(requested);
  const trace = await exportPerfChromeTrace(sessionId);
  if (!sessionId || !trace) throw sessionNotFound(requested);
  if (!out) {
    writeStdout(JSON.stringify(trace));
    return;
  }
  try {
    await writeFile(out, JSON.stringify(trace));
  } catch (error) {
    throw new CliError(`Cannot write ${out}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (json) printJson({ sessionId, output: out, events: trace.traceEvents.length });
  else writeStdout(`${out}  ${trace.traceEvents.length} events from session ${sessionId} (open in ui.perfetto.dev)`);
}
