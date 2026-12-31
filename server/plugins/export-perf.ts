// Export timing and machine load for the session profiler. Nothing here runs between exports.
import { cpus, freemem, totalmem } from 'node:os';
import { roundMs, type PerfMetaRecord } from '../../shared/perf-profiler.ts';
import { exportFailureFrom } from '../../src/export/exportFailure.ts';
import { getPerfRecorder, recordPerfMeta, recordPerfSample, recordPerfSpan, timePerfSpan } from '../perf-store.ts';
import type { ExportPlan } from './export-plan.ts';

const SAMPLE_MS = 5_000;

let activeExports = 0;
let timer: NodeJS.Timeout | undefined;
let lastCpu = { idle: 0, total: 0 };

/** Counters since boot: unlike loadavg(), their difference also works on Windows. */
function hostCpuTimes(): typeof lastCpu {
  let [idle, total] = [0, 0];
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function sampleLoad(): void {
  try {
    const cpu = hostCpuTimes();
    const elapsed = cpu.total - lastCpu.total;
    const busyPct = 100 * (1 - (cpu.idle - lastCpu.idle) / elapsed);
    lastCpu = cpu;
    const { rss, heapUsed } = process.memoryUsage();
    const freeBytes = freemem();
    recordPerfSample({
      layer: 'server',
      activeExports,
      hostCpuPct: elapsed > 0 ? roundMs(busyPct) : undefined,
      hostFreeMemMB: Math.round(freeBytes / 1e6),
      hostUsedMemMB: Math.round((totalmem() - freeBytes) / 1e6),
      rssMB: Math.round(rss / 1024 / 1024),
      nodeHeapMB: Math.round(heapUsed / 1024 / 1024),
    });
  } catch {
    // A missed sample must not fail the export.
  }
}

const exportMeta = (plan: ExportPlan, renderId: string): PerfMetaRecord => ({
  renderId,
  codec: plan.media.codec,
  encoder: plan.encoder ?? null,
  frames: plan.totalFrames,
  fps: plan.format === 'video' ? plan.retimeFps ?? plan.state.fps : null,
  mediaSec: plan.durationSeconds,
});

/** An export that was cancelled or failed while it waited for its turn. */
export function recordQueuedExportFailure(plan: ExportPlan, renderId: string, waitMs: number, failure: string): void {
  recordPerfSpan({
    layer: 'server', cat: 'export', op: 'export.job', durMs: 0, waitMs, ok: false, meta: { ...exportMeta(plan, renderId), failure },
  });
}

export interface ProfileExportOptions {
  waitMs: number;
  signal: AbortSignal;
  /** Failure code of an error that does not carry its own. */
  failureCode: string;
}

/** Record the start, outcome and machine load of one server export. `work` may add to `meta`. */
export async function profileExport<T>(
  plan: ExportPlan,
  renderId: string,
  { waitMs, signal, failureCode }: ProfileExportOptions,
  work: (meta: PerfMetaRecord) => Promise<T>,
): Promise<T> {
  const meta = exportMeta(plan, renderId);
  if (!getPerfRecorder()) return work(meta);
  // The span is only written at the end; this survives an app that dies mid-export.
  recordPerfMeta({ event: 'milestone', milestone: 'export_start', detail: meta });
  if (activeExports++ === 0) {
    lastCpu = hostCpuTimes();
    timer = setInterval(sampleLoad, SAMPLE_MS).unref();
  }
  try {
    return await timePerfSpan({ cat: 'export', op: 'export.job', minMs: 0, waitMs, meta }, async () => {
      try {
        return await work(meta);
      } catch (error) {
        const aborted = signal.aborted || (error instanceof Error && error.name === 'AbortError');
        meta.failure = exportFailureFrom(error)?.code ?? (aborted ? 'export_cancelled' : failureCode);
        throw error;
      }
    });
  } finally {
    // One sample even for an export shorter than the interval.
    sampleLoad();
    if (--activeExports === 0) clearInterval(timer);
  }
}
