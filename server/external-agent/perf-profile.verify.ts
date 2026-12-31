// Runnable check: `npx tsx server/external-agent/perf-profile.verify.ts`.
// Drives get_performance_profile through the real MCP transport with no project bound.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PerfEvent } from '../../shared/perf-profiler.ts';

// The profile directory comes from the runtime profile, resolved when perf-store loads.
const root = mkdtempSync(join(tmpdir(), 'occ-perf-mcp-'));
process.env.OPENCHATCUT_DATA_DIR = root;
delete process.env.OPENCHATCUT_PROFILER;
const { handleMcpRequest, resetMcpSessionsForTest } = await import('./mcp.ts');
const { closeClient, connectClient } = await import('./mcp-session-verifier.ts');
const { startPerfRecorder, stopPerfRecorder } = await import('../perf-store.ts');
const { TOOL_ARTIFACT_THRESHOLD } = await import('../../src/agent/runtime-ledger.ts');

const T0 = Date.parse('2026-01-02T00:00:00Z');
const OLD = '20260101-000000-1';
const BUSY = '20260102-000000-1';
const span = (at: number, durMs: number, op: string): PerfEvent => ({ type: 'span', t: T0 + at, layer: 'server', cat: 'ffmpeg', op, durMs, ok: true });
const mark = (at: number, note: string): PerfEvent => ({ type: 'stall', t: T0 + at, layer: 'renderer', kind: 'user_mark', note });
const save = (sessionId: string, events: PerfEvent[]) => writeFile(
  join(root, 'profiles', `session-${sessionId}.ndjson`), events.map((event) => `${JSON.stringify(event)}\n`).join(''));

const server = createServer((req, res) => { void handleMcpRequest(req, res, 'http://127.0.0.1:5199'); });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as { port: number };
const connection = await connectClient(new URL(`http://127.0.0.1:${port}/mcp`), 'perf-verify', { 'x-openchatcut-tool-exposure': 'progressive' });

async function call(args: Record<string, unknown> = {}): Promise<any> {
  const result = await connection.client.callTool({ name: 'get_performance_profile', arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
  const reply = result.structuredContent as object;
  assert.ok(JSON.stringify(reply).length <= TOOL_ARTIFACT_THRESHOLD);
  return reply;
}
async function rejects(args: Record<string, unknown>, message: RegExp): Promise<void> {
  const result = await connection.client.callTool({ name: 'get_performance_profile', arguments: args });
  assert.equal(result.isError, true, JSON.stringify(args));
  const content = result.structuredContent as { outcome: string; message: string };
  assert.equal(content.outcome, 'rejected');
  assert.match(content.message, message);
}

try {
  const tool = (await connection.client.listTools()).tools.find(({ name }) => name === 'get_performance_profile');
  assert.equal(tool?.annotations?.readOnlyHint, true, 'listed as read-only even with progressive exposure');

  // Nothing recorded yet.
  assert.deepEqual(await call({ action: 'list_sessions' }), { currentSessionId: null, sessions: [], truncated: false });
  await rejects({}, /session not found/i);

  await mkdir(join(root, 'profiles'));
  await save(OLD, [span(-86_400_000, 40, 'old')]);
  await save(BUSY, [
    { type: 'meta', t: T0, sessionId: BUSY, event: 'project', projectId: 'p1' },
    span(1_000, 900, 'early'), mark(5_000, 'first lag'),
    { type: 'stall', t: T0 + 100_000, layer: 'renderer', kind: 'longtask', durMs: 700 },
    span(100_100, 300, 'late'), mark(101_000, 'second lag'),
  ]);

  const { sessions } = await call({ action: 'list_sessions' });
  assert.deepEqual(sessions.map((session: { sessionId: string }) => session.sessionId), [BUSY, OLD]);
  assert.deepEqual([sessions[0].markCount, sessions[0].stallCount, sessions[0].topHotspot.op], [2, 1, 'early']);
  assert.equal((await call({ action: 'list_sessions', limit: 1 })).sessions.length, 1);

  const summary = await call();
  assert.deepEqual([summary.sessionId, summary.hotspots[0].op, summary.stalls.total, summary.marks.length, summary.truncated], [BUSY, 'early', 1, 2, false]);
  assert.equal((await call({ sessionId: OLD })).hotspots[0].op, 'old');

  const ops = (window: { events: PerfEvent[] }) => window.events.map((event) => event.type === 'span' ? event.op : event.type === 'stall' ? event.kind : event.type);
  const first = await call({ action: 'window', markIndex: 0, windowSec: 4 });
  assert.deepEqual([first.centerTs, ops(first)], [T0 + 5_000, ['early', 'user_mark']]);
  assert.deepEqual(ops(await call({ action: 'window', aroundTs: T0 + 100_000, windowSec: 1 })), ['longtask', 'late', 'user_mark']);
  assert.equal((await call({ action: 'window' })).centerTs, T0 + 101_000, 'defaults to the last mark');
  assert.equal((await call({ action: 'window', windowSec: 9_999 })).windowSec, 120);
  assert.equal((await call({ action: 'window', windowSec: 0 })).windowSec, 1);

  const report = await call({ action: 'markdown' });
  assert.match(report.markdown, /^# OpenChatCut performance session 20260102-000000-1[\s\S]*second lag/);

  await rejects({ action: 'mark' }, /action must be one of/);
  await rejects({ action: 'window', markIndex: 9 }, /mark not found/);
  await rejects({ action: 'window', aroundTs: 'soon' }, /aroundTs must be a number/);
  await rejects({ sessionId: '../../etc/passwd' }, /session not found/i);

  // A crowded session is cut to the reply limit instead of failing, keeping what matters.
  const crowded = '20260103-000000-1';
  await save(crowded, [
    ...Array.from({ length: 3_000 }, (_, i) => span(i, 1, `operation-${i}-${'x'.repeat(120)}`)),
    span(500, 800, 'slow'),
    ...Array.from({ length: 300 }, (_, i) => mark(i, `note ${i} ${'y'.repeat(200)}`)),
  ]);
  const cutSummary = await call();
  assert.deepEqual([cutSummary.sessionId, cutSummary.truncated, cutSummary.hotspots[0].op], [crowded, true, 'slow']);
  assert.equal(cutSummary.marks.at(-1).index, 299);
  assert.equal((await call({ action: 'markdown' })).truncated, true);
  const cutWindow = await call({ action: 'window', aroundTs: T0 + 1_000 });
  assert.ok(cutWindow.truncated && cutWindow.events.length > 20);
  assert.ok(cutWindow.events.every((event: PerfEvent, i: number) => i === 0 || cutWindow.events[i - 1].t <= event.t));

  // The report is measured itself: escaped pipes make it longer than a summary that fits.
  const piped = '20260104-000000-1';
  await save(piped, Array.from({ length: 60 }, (_, i) => mark(i, '|'.repeat(150))));
  assert.equal((await call({ sessionId: piped })).truncated, false);
  const cutReport = await call({ sessionId: piped, action: 'markdown' });
  assert.equal(cutReport.truncated, true);
  assert.match(cutReport.markdown, /- #59 /, 'the latest marks stay');

  // Exports with their load; the latest stay when the reply is cut.
  const exporting = '20260105-000000-1';
  await save(exporting, [
    ...Array.from({ length: 20 }, (_, i): PerfEvent => ({
      ...span(i * 1_000, 900, 'export.job'), cat: 'export', meta: { renderId: `r${i}`, route: 'ffmpeg-fastpath', note: 'z'.repeat(150) },
    } as PerfEvent)),
    { type: 'sample', t: T0 + 500, layer: 'server', activeExports: 1, hostCpuPct: 77, hostFreeMemMB: 4_000 },
    ...Array.from({ length: 200 }, (_, i) => mark(60_000 + i, `note ${i} ${'y'.repeat(200)}`)),
  ]);
  const exportSummary = await call();
  assert.equal(exportSummary.truncated, true);
  assert.deepEqual([exportSummary.exports.at(-1).meta.renderId, exportSummary.resources.hostCpuPct.peak], ['r19', 77]);
  assert.match((await call({ action: 'markdown' })).markdown, /## Exports[\s\S]*ffmpeg-fastpath/);
  const exportWindow = await call({ action: 'window', aroundTs: T0 + 500, windowSec: 1 });
  assert.ok(exportWindow.events.some((event: PerfEvent) => event.type === 'sample' && event.hostCpuPct === 77));

  // A running recorder wins over the files.
  const recorder = startPerfRecorder()!;
  assert.equal((await call()).sessionId, recorder.sessionId);
  assert.equal((await call({ action: 'list_sessions' })).currentSessionId, recorder.sessionId);

  console.log('perf-profile.verify: list, summary, window, markdown, limits and rejections ok');
} finally {
  stopPerfRecorder();
  await closeClient(connection);
  await resetMcpSessionsForTest();
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
