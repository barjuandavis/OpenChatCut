// Main-process probes for the session performance profiler (server/perf-store.ts).
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { app, ipcMain } from 'electron';
import { roundMs } from '../shared/perf-profiler.ts';
import {
  recordPerfMeta,
  recordPerfSample,
  recordPerfSpan,
  recordPerfStall,
  startPerfRecorder,
  stopPerfRecorder,
} from '../server/perf-store.ts';

const SAMPLE_MS = 5_000;
const LOOP_RESOLUTION_MS = 20;
const SLOW_IPC_MS = 25;
/** ponytail: a longer gap is taken for system sleep; a real freeze that long goes unreported. */
const SLEEP_GAP_MS = 60_000;

type IpcHandler = Parameters<typeof ipcMain.handle>[1];

/** Milliseconds since this process started, so milestones are comparable between launches. */
export function markMainMilestone(milestone: string): void {
  recordPerfMeta({ event: 'milestone', milestone, durMs: roundMs(performance.now()) });
}

export function instrumentIpcHandler(channel: string, handler: IpcHandler): IpcHandler {
  // Pickers wait for the user, which is not latency.
  if (channel.includes(':select-')) return handler;
  return async (event, ...args) => {
    const started = performance.now();
    let ok = false;
    try {
      const result: unknown = await handler(event, ...args);
      ok = true;
      return result;
    } finally {
      const durMs = performance.now() - started;
      if (!ok || durMs >= SLOW_IPC_MS) recordPerfSpan({ layer: 'main', cat: 'ipc', op: channel, durMs, ok });
    }
  };
}

function startSampling(): void {
  const loop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  loop.enable();
  // The histogram measures the whole timer interval, so an idle loop reads ~20 ms.
  const delayMs = (nanoseconds: number) => roundMs(Math.max(0, nanoseconds / 1e6 - LOOP_RESOLUTION_MS));
  setInterval(() => {
    try {
      const p99 = delayMs(loop.percentile(99));
      const max = delayMs(loop.max);
      loop.reset();
      const processes = app.getAppMetrics().map((metric) => ({
        pid: metric.pid,
        type: metric.name ?? metric.type,
        cpuPct: roundMs(metric.cpu.percentCPUUsage),
        memMB: Math.round(metric.memory.workingSetSize / 1024),
      }));
      recordPerfSample({
        layer: 'main',
        eventLoopP99Ms: p99,
        rssMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
        cpuPct: processes.find((item) => item.pid === process.pid)?.cpuPct,
        processes: processes.map(({ type, cpuPct, memMB }) => ({ type, cpuPct, memMB })),
      });
      if (max < SLEEP_GAP_MS && (p99 >= 50 || max >= 100)) {
        recordPerfStall({ layer: 'main', kind: 'event_loop', durMs: max, meta: { p99Ms: p99 } });
      }
    } catch {
      // Electron metrics can throw during boot and shutdown; a missed sample must not crash the app.
    }
  }, SAMPLE_MS).unref();
}

/** Call once, before any ipcMain.handle() registration. */
export function startMainProfiler(): void {
  if (!startPerfRecorder({ appVersion: app.getVersion() })) return;
  recordPerfMeta({ event: 'milestone', milestone: 'app_start', t: Math.round(performance.timeOrigin), durMs: 0 });
  // One wrap covers every module that registers handlers on the shared ipcMain.
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => handle(channel, instrumentIpcHandler(channel, handler));
  startSampling();
  app.once('will-quit', stopPerfRecorder);
}
