// npx tsx src/perf/perfView.verify.ts
import assert from 'node:assert/strict';
import { summarizePerfEvents, type PerfEvent, type PerfSpanEvent } from '../../shared/perf-profiler';
import {
  describePerfEvent, diagnosePerfSummary, formatPerfClock, formatPerfDuration, formatPerfMs, formatPerfOffset, formatPerfSize, fpsHealth,
  overlapsMoment,
} from './perfView';

assert.deepEqual([null, 60, 50, 49, 30, 29].map(fpsHealth), ['unknown', 'healthy', 'healthy', 'warn', 'warn', 'lag']);
assert.deepEqual([3.14, 142.4, 1234].map(formatPerfMs), ['3.1 ms', '142 ms', '1.23 s']);
assert.deepEqual([42_000, 725_000, 3_840_000].map(formatPerfDuration), ['42s', '12m 05s', '1h 04m']);
assert.deepEqual([10, 300 * 1024, 1.25 * 1024 ** 2].map(formatPerfSize), ['1 KB', '300 KB', '1.3 MB']);
assert.deepEqual([-3100, 0, -2, 1240].map(formatPerfOffset), ['−3.10 s', '0.00 s', '0.00 s', '+1.24 s']);

const span: PerfEvent = { type: 'span', t: 1_000, layer: 'server', cat: 'ffmpeg', op: 'probe', durMs: 500, waitMs: 20, ok: false, meta: { status: 500 } };
assert.ok(overlapsMoment(span, 1_400, 1_600), 'began earlier and was still running');
assert.ok(!overlapsMoment(span, 1_501, 1_600), 'had finished before');
assert.ok(!overlapsMoment(span, 0, 999), 'had not begun yet');
assert.ok(!overlapsMoment({ type: 'sample', t: 1_000, layer: 'main' }, 0, 2_000), 'a sample is not work');
assert.deepEqual(describePerfEvent(span), {
  layer: 'server', label: 'ffmpeg probe', durMs: 500, failed: true, detail: 'waitMs: 20 · status: 500',
});
assert.equal(describePerfEvent({ type: 'stall', t: 1, layer: 'renderer', kind: 'user_mark', note: 'n', meta: { markedAt: 1 } }).detail, 'note: n');
assert.equal(describePerfEvent({ type: 'sample', t: 1, layer: 'renderer', fps: 58, processes: [] }).detail, 'fps: 58');

// Diagnosis: an ordinary session is healthy although it has highlights; each kind of trouble is named.
const t = (key: string, params: Record<string, string | number> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]));
const diagnose = (...events: PerfEvent[]) => diagnosePerfSummary(summarizePerfEvents('s', events), t);
const run = (durMs: number, ok = true): PerfSpanEvent => ({ type: 'span', t: 1_000, layer: 'server', cat: 'http', op: 'GET /x', durMs, ok });
const ordinary: PerfEvent[] = [
  run(99), { type: 'sample', t: 1, layer: 'main', rssMB: 400 }, { type: 'sample', t: 1, layer: 'renderer', fps: 60, jsHeapMB: 300 },
  { type: 'stall', t: 2, layer: 'renderer', kind: 'user_mark' },
];
assert.ok(summarizePerfEvents('s', ordinary).highlights.length > 0);
assert.deepEqual(diagnose(...ordinary), []);
assert.deepEqual(diagnose(run(100)), ['Slowest operation: http GET /x took 100 ms']);
assert.deepEqual(diagnose(run(100), run(1_400)), ['Slowest operation: http GET /x took 1.50 s over 2 runs, 1.40 s at worst']);
assert.deepEqual(diagnose(run(5, false)), ['1 operation failed or was cancelled']);
const failedExport = (op: string): PerfSpanEvent => ({ ...run(5, false), cat: 'export', op, meta: { renderId: 'r1' } });
assert.deepEqual(diagnose(failedExport('export.render'), failedExport('export.job')), ['1 operation failed or was cancelled']);
assert.deepEqual(diagnose({ type: 'stall', t: 5_000, layer: 'renderer', kind: 'raf_jank', durMs: 300 }),
  [`Longest stall: Slow frame for 300 ms at ${formatPerfClock(5_000)}`]);
assert.deepEqual(diagnose({ type: 'stall', t: 5_000, layer: 'renderer', kind: 'video_waiting' }), ['Playback paused once to wait for video']);
assert.equal(diagnose({ type: 'stall', t: 5_000, layer: 'renderer', kind: 'longtask' }).length, 1, 'a recorded stall is never healthy');
assert.deepEqual(diagnose({ type: 'sample', t: 1, layer: 'main', rssMB: 3_072 }), ['High memory use: 3.0 GB at its peak']);
assert.deepEqual(diagnose({ type: 'sample', t: 1, layer: 'renderer', fps: 12 }), ['Frame rate dropped to 12 fps (average 12)']);

console.log('perfView.verify: ok');
