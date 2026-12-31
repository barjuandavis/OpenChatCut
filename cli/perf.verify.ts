// End-to-end verify for `occ perf`: `npx tsx cli/perf.verify.ts`. Drives the real entry
// point in child processes against a throwaway library holding saved recordings.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), 'occ-cli-perf-'));
const LIBRARY = join(HOME, 'library');
const ENV: NodeJS.ProcessEnv = { ...process.env, HOME, USERPROFILE: HOME, OPENCHATCUT_DATA_DIR: LIBRARY };
delete ENV.OPENCHATCUT_DEV_PROFILE_ID;

function occ(args: readonly string[]) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'cli', 'main.ts'), ...args], {
    cwd: ROOT, env: ENV, encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return result;
}

function occOk(args: readonly string[]): string {
  const result = occ(args);
  assert.equal(result.status, 0, `occ ${args.join(' ')} exited ${result.status}:\n${result.stderr}`);
  return result.stdout;
}

const occJson = <T>(args: readonly string[]): T => JSON.parse(occOk(args)) as T;

try {
  // perf: reads saved recordings with no app and no recorder running
  assert.deepEqual(occJson(['perf', 'sessions', '--json']), []);
  assert.match(occOk(['perf', 'sessions']), /No performance sessions recorded/);
  assert.equal(occ(['perf', 'summary']).status, 1, 'no recording is a failure, not an empty report');
  const profiles = join(LIBRARY, 'profiles');
  mkdirSync(profiles, { recursive: true });
  const perfStart = Date.parse('2026-01-02T00:00:00Z');
  const [oldSession, newSession] = ['20260101-000000-1', '20260102-000000-1'];
  const recorded = (sessionId: string, events: readonly object[]) => writeFileSync(
    join(profiles, `session-${sessionId}.ndjson`), events.map((event) => `${JSON.stringify(event)}\n`).join(''));
  const perfSpan = (at: number, op: string, durMs: number) => (
    { type: 'span', t: perfStart + at, layer: 'server', cat: 'ffmpeg', op, durMs, ok: true });
  recorded(oldSession, [perfSpan(-86_400_000, 'old', 5)]);
  recorded(newSession, [
    { type: 'meta', t: perfStart, sessionId: newSession, event: 'project', projectId: 'p1' },
    { type: 'sample', t: perfStart + 50, layer: 'main', rssMB: 512 },
    { type: 'stall', t: perfStart + 100, layer: 'renderer', kind: 'user_mark', note: 'laggy' },
    { type: 'stall', t: perfStart + 60_000, layer: 'renderer', kind: 'longtask', durMs: 700 },
    perfSpan(60_100, 'encode', 900),
    { type: 'stall', t: perfStart + 120_000, layer: 'renderer', kind: 'longtask', durMs: 60 },
  ]);
  const perfSessions = occJson<{ sessionId: string; markCount: number }[]>(['perf', 'sessions', '--json']);
  assert.deepEqual(perfSessions.map(({ sessionId, markCount }) => [sessionId, markCount]), [[newSession, 1], [oldSession, 0]]);
  const perfTable = occOk(['perf', 'sessions', '--limit', '1']);
  assert.match(perfTable, /20260102-000000-1 .* 2m00s .* p1 .*server\/ffmpeg encode \(900ms\)/);
  assert.doesNotMatch(perfTable, /20260101/);
  assert.match(occOk(['perf', 'summary']), /^# OpenChatCut performance session 20260102-000000-1/);
  assert.equal(occJson<{ sessionId: string }>(['perf', 'summary', '--session', oldSession, '--json']).sessionId, oldSession);
  const perfCenter = (...args: string[]) => occJson<{ centerTs: number }>(['perf', 'window', '--json', ...args]).centerTs - perfStart;
  assert.equal(perfCenter(), 60_000, 'window defaults to the worst stall');
  assert.equal(perfCenter('--mark', '0'), 100);
  assert.equal(perfCenter('--around', String(perfStart + 7)), 7);
  assert.equal(perfCenter('--around', '2026-01-02T00:00:09.000Z'), 9_000);
  const perfWindow = occOk(['perf', 'window', '--window', '2']);
  assert.match(perfWindow, /\+0\.000s .* longtask .* 700[\s\S]*\+0\.100s .* ffmpeg encode .* 900/);
  assert.doesNotMatch(perfWindow, /laggy/);
  assert.match(occOk(['perf', 'window', '--mark', '0']), /rssMB=512[\s\S]*note=laggy/);
  // Exports and the machine load while they ran, in the report and around the moment.
  const exportSession = '20260103-000000-1';
  recorded(exportSession, [
    { type: 'meta', t: perfStart, sessionId: exportSession, event: 'milestone', milestone: 'export_start', detail: { renderId: 'r1' } },
    { type: 'sample', t: perfStart + 5_000, layer: 'server', activeExports: 1, hostCpuPct: 88.5, hostFreeMemMB: 4_000 },
    { ...perfSpan(0, 'export.job', 6_000), cat: 'export', meta: { renderId: 'r1', route: 'remotion', encoder: 'libx264', outputBytes: 99 } },
  ]);
  const exportReport = occOk(['perf', 'summary']);
  assert.match(exportReport, /host CPU 88\.5%[\s\S]*## Exports[\s\S]*\| ok \| 6000 \|.* remotion .* libx264 .* 99 \| r1 \|[\s\S]*\| hostCpuPct \| 88\.5 /);
  assert.equal(occJson<{ exports: { meta: { renderId: string } }[] }>(['perf', 'summary', '--json']).exports[0]?.meta.renderId, 'r1');
  assert.match(occOk(['perf', 'window', '--around', String(perfStart + 5_000)]),
    /export_start .*renderId=r1[\s\S]*export export\.job .* 6000 .*route=remotion[\s\S]*hostCpuPct=88\.5/);
  rmSync(join(profiles, `session-${exportSession}.ndjson`));

  const tracePath = join(HOME, 'trace.json');
  occOk(['perf', 'export-trace', '--out', tracePath]);
  assert.deepEqual(JSON.parse(readFileSync(tracePath, 'utf8')), occJson(['perf', 'export-trace']));
  assert.equal(occJson<{ traceEvents: unknown[] }>(['perf', 'export-trace', '--session', newSession]).traceEvents.length, 4);
  for (const [args, status] of [
    [['perf'], 2], [['perf', 'nope'], 2], [['perf', 'summary', oldSession], 2], [['perf', 'summary', '--limit', '1'], 2],
    [['perf', 'window', '--mark', '0', '--around', '1'], 2], [['perf', 'window', '--mark', 'x'], 2],
    [['perf', 'window', '--around', 'noon'], 2], [['perf', 'window', '--around', '8640000000000001'], 2],
    [['perf', 'window', '--around', '9'.repeat(400)], 2], [['perf', 'window', '--mark', '9'], 1],
    [['perf', 'summary', '--session', '../../x'], 1], [['perf', 'export-trace', '--out', join(HOME, 'no', 'dir.json')], 1],
  ] as const) assert.equal(occ(args).status, status, `occ ${args.join(' ')}`);

  process.stdout.write('occ perf verify: ok\n');
} finally {
  rmSync(HOME, { recursive: true, force: true });
}
