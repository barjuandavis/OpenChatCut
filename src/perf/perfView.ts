// Pure formatting for the performance HUD and inspector.
import type { PerfEvent, PerfLayer, PerfStallKind } from '../../shared/perf-profiler';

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

/** Bookmarks are stamped by the server on arrival; the renderer sends when the user really pressed. */
export function markMoment(mark: { t: number; meta?: Record<string, unknown> }): number {
  const markedAt = mark.meta?.markedAt;
  return typeof markedAt === 'number' ? markedAt : mark.t;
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
