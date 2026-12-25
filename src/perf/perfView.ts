// Pure formatting for the performance HUD and inspector.
import type { PerfEvent, PerfLayer, PerfSessionSummary, PerfStallKind } from '../../shared/perf-profiler';

export const STALL_LABELS: Record<PerfStallKind, string> = {
  longtask: 'Long task',
  raf_jank: 'Slow frame',
  event_loop: 'Event loop blocked',
  video_waiting: 'Video waiting for data',
  video_stalled: 'Video download stalled',
  user_mark: 'Lag bookmark',
};

/** ponytail: judged against 60 Hz, like the dropped-frame count in renderer-profiler.ts. */
export function fpsHealth(fps: number | null): 'unknown' | 'healthy' | 'warn' | 'lag' {
  if (fps === null) return 'unknown';
  if (fps >= 50) return 'healthy';
  return fps >= 30 ? 'warn' : 'lag';
}

export function formatPerfMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms < 10 ? Math.round(ms * 10) / 10 : Math.round(ms)} ms`;
}

export function formatPerfDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const pad = (value: number) => String(value).padStart(2, '0');
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
  return minutes ? `${minutes}m ${pad(seconds % 60)}s` : `${seconds}s`;
}

export function formatPerfSize(bytes: number): string {
  return bytes < 1024 ** 2 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

/** Signed distance from the inspected moment, e.g. "−3.10 s". */
export function formatPerfOffset(ms: number): string {
  const seconds = (Math.abs(ms) / 1000).toFixed(2);
  if (seconds === '0.00') return '0.00 s';
  return `${ms < 0 ? '−' : '+'}${seconds} s`;
}

export const formatPerfClock = (at: number): string => new Date(at).toLocaleTimeString();

const SLOW_OPERATION_MS = 100;
const LOW_FPS = 24;
/** ponytail: fixed for every machine; compare with the session's totalMemMB if it misfires. */
const HIGH_MEMORY_MB = 2048;

/** What went wrong in a session, in the user's words. Empty when nothing did. */
export function diagnosePerfSummary(
  { hotspots, stalls, resources }: Pick<PerfSessionSummary, 'hotspots' | 'stalls' | 'resources'>,
  t: (key: string, params?: Record<string, string | number>) => string,
): string[] {
  const lines: string[] = [];
  const slow = hotspots.find((spot) => spot.maxMs >= SLOW_OPERATION_MS);
  if (slow) {
    const params = {
      operation: `${slow.cat} ${slow.op}`, total: formatPerfMs(slow.totalMs), count: slow.count, max: formatPerfMs(slow.maxMs),
    };
    lines.push(slow.count === 1 ? t('Slowest operation: {operation} took {max}', params)
      : t('Slowest operation: {operation} took {total} over {count} runs, {max} at worst', params));
  }
  const waits = (stalls.byKind.video_waiting ?? 0) + (stalls.byKind.video_stalled ?? 0);
  const worst = stalls.worst[0];
  // Playback waits have no duration and get their own line.
  if (worst && (worst.durMs || !waits)) {
    lines.push(t('Longest stall: {kind} for {time} at {clock}', {
      kind: t(STALL_LABELS[worst.kind]), time: formatPerfMs(worst.durMs ?? 0), clock: formatPerfClock(worst.t),
    }));
  }
  if (waits) lines.push(waits === 1 ? t('Playback paused once to wait for video') : t('Playback paused {n} times to wait for video', { n: waits }));
  const failed = hotspots.reduce((sum, spot) => sum + spot.errorCount, 0);
  if (failed) lines.push(failed === 1 ? t('1 operation failed or was cancelled') : t('{n} operations failed or were cancelled', { n: failed }));
  if (resources.fps && resources.fps.min < LOW_FPS) {
    lines.push(t('Frame rate dropped to {min} fps (average {avg})', { min: Math.round(resources.fps.min), avg: Math.round(resources.fps.avg) }));
  }
  const memoryMB = Math.max(resources.rssMB?.peak ?? 0, resources.jsHeapMB?.peak ?? 0);
  if (memoryMB >= HIGH_MEMORY_MB) lines.push(t('High memory use: {size} GB at its peak', { size: (memoryMB / 1024).toFixed(1) }));
  return lines;
}

/** An operation or stall that was in progress at some point of [from, to]. */
export function overlapsMoment(event: PerfEvent, from: number, to: number): boolean {
  if (event.type !== 'span' && event.type !== 'stall') return false;
  return event.t <= to && event.t + (event.durMs ?? 0) >= from;
}

const listFields = (fields: object): string => Object.entries(fields)
  .filter(([, value]) => value !== undefined && value !== null && typeof value !== 'object')
  .map(([name, value]) => `${name}: ${String(value)}`).join(' · ');

export interface PerfEventView { layer: PerfLayer | null; label: string; durMs?: number; failed: boolean; detail: string }

export function describePerfEvent(event: PerfEvent): PerfEventView {
  if (event.type === 'span') {
    const { layer, cat, op, durMs, ok, waitMs, meta } = event;
    return { layer, label: `${cat} ${op}`, durMs, failed: !ok, detail: listFields({ waitMs, ...meta }) };
  }
  if (event.type === 'stall') {
    const { layer, kind, durMs, note, meta } = event;
    // The time of a bookmark is already its position in the list.
    return { layer, label: STALL_LABELS[kind], durMs, failed: false, detail: listFields({ note, ...meta, markedAt: undefined }) };
  }
  if (event.type === 'sample') {
    const { type: _type, t: _t, layer, ...metrics } = event;
    return { layer, label: 'Resource sample', failed: false, detail: listFields(metrics) };
  }
  const { milestone, event: name, projectId, durMs, detail } = event;
  return {
    layer: null, label: milestone ?? `Session ${name}`, failed: false,
    detail: listFields({ projectId, sinceStartMs: durMs, ...detail }),
  };
}
