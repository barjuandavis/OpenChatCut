import { recordPerfSample, recordPerfSpan } from './perf-store.ts';

const DEFAULT_DERIVATIVE_CONCURRENCY = 2;
export const MAX_DERIVATIVE_CONCURRENCY = 4;
/** Preview proxies encode for minutes; they get one slot of their own. */
const LOW_PRIORITY_CONCURRENCY = 1;

export type DerivativeWork<T> = (signal: AbortSignal) => Promise<T>;

export interface DerivativeLease<T> {
  promise: Promise<T>;
  release: () => void;
}

// 'cancelled' is the gap between "the last consumer left" and "the killed child
// process actually exited": the job is no longer joinable, but the queue slot is
// still held and its promise is still going to reject with AbortError.
type JobState = 'queued' | 'running' | 'cancelled' | 'done';

/** Highest first. Posters are urgent, filmstrips are bulk, proxy encodes are low. */
const PRIORITIES = ['urgent', 'high', 'bulk', 'low'] as const;
export type DerivativePriority = (typeof PRIORITIES)[number];

interface Job<T> {
  key: string;
  priority: DerivativePriority;
  state: JobState;
  queuedAt: number;
  consumers: number;
  controller: AbortController;
  work: DerivativeWork<T>;
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function configuredConcurrency(value = process.env.OPENCHATCUT_DERIVATIVE_CONCURRENCY): number {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed)) return DEFAULT_DERIVATIVE_CONCURRENCY;
  return Math.max(1, Math.min(MAX_DERIVATIVE_CONCURRENCY, parsed));
}

/** Profiler label from the cache path (media-preview.ts previewCachePath), never the file name. */
function derivativeKind(key: string): string {
  return /[.:]preview-v\d+-\d+-\d+[.:](?:v\d+\.)?([a-z]+)/.exec(key)?.[1] ?? 'other';
}

function cancellationError(): Error {
  const error = new Error('derivative request cancelled');
  error.name = 'AbortError';
  return error;
}

export class DerivativeQueue {
  readonly concurrency: number;
  private readonly jobs = new Map<string, Job<unknown>>();
  private readonly pending: Record<DerivativePriority, Job<unknown>[]> = { urgent: [], high: [], bulk: [], low: [] };
  private readonly active: Record<DerivativePriority, number> = { urgent: 0, high: 0, bulk: 0, low: 0 };

  constructor(concurrency = configuredConcurrency()) {
    const normalized = Number.isFinite(concurrency) ? Math.floor(concurrency) : DEFAULT_DERIVATIVE_CONCURRENCY;
    this.concurrency = Math.max(1, Math.min(MAX_DERIVATIVE_CONCURRENCY, normalized));
  }

  acquire<T>(key: string, work: DerivativeWork<T>, priority: DerivativePriority = 'high'): DerivativeLease<T> {
    const running = this.jobs.get(key) as Job<T> | undefined;
    if (running) {
      running.consumers += 1;
      if (running.state === 'queued' && PRIORITIES.indexOf(priority) < PRIORITIES.indexOf(running.priority)) {
        this.dequeue(running as Job<unknown>);
        running.priority = priority;
        this.pending[priority].push(running as Job<unknown>);
        this.pump();
      }
      return this.lease(running);
    }
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
    const job: Job<T> = {
      key, priority, state: 'queued', queuedAt: performance.now(), consumers: 1, controller: new AbortController(),
      work, promise, resolve, reject,
    };
    this.jobs.set(key, job as Job<unknown>);
    this.pending[priority].push(job as Job<unknown>);
    this.pump();
    const queueDepth = PRIORITIES.reduce((sum, lane) => sum + this.pending[lane].length, 0);
    if (queueDepth) recordPerfSample({ layer: 'server', queueDepth });
    return this.lease(job);
  }

  private lease<T>(job: Job<T>): DerivativeLease<T> {
    let released = false;
    return {
      promise: job.promise,
      release: () => {
        if (released) return;
        released = true;
        this.release(job as Job<unknown>);
      },
    };
  }

  private release(job: Job<unknown>): void {
    job.consumers = Math.max(0, job.consumers - 1);
    if (job.consumers || job.state === 'done' || job.state === 'cancelled') return;
    if (job.state === 'running') {
      // Unregister before aborting. A page reload / remount that retries the same
      // cache key arrives while ffmpeg is still dying; if the job stayed in the
      // map, that live request would attach to this promise and be handed its
      // AbortError (a 500 on a cold load) instead of a fresh build.
      job.state = 'cancelled';
      if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
      job.controller.abort();
      return;
    }
    this.dequeue(job);
    job.state = 'done';
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
    job.reject(cancellationError());
  }

  private dequeue(job: Job<unknown>): void {
    const list = this.pending[job.priority];
    const index = list.indexOf(job);
    if (index >= 0) list.splice(index, 1);
  }

  private hasSlot(priority: DerivativePriority): boolean {
    // Proxies use a separate slot, so a long encode can never hold up a poster,
    // filmstrip or waveform, even at concurrency 1.
    if (priority === 'low') return this.active.low < LOW_PRIORITY_CONCURRENCY;
    const shared = this.active.urgent + this.active.high + this.active.bulk;
    // Running jobs are not preempted. One extra slot lets a sub-second poster start
    // while long jobs fill the pool; filmstrips never take every slot from waveforms.
    if (priority === 'urgent') return shared < this.concurrency + 1;
    if (priority === 'bulk' && this.active.bulk >= Math.max(1, this.concurrency - 1)) return false;
    return shared < this.concurrency;
  }

  private pump(): void {
    for (const priority of PRIORITIES) {
      while (this.pending[priority].length && this.hasSlot(priority)) this.start(this.pending[priority].shift()!);
    }
  }

  private start(job: Job<unknown>): void {
    job.state = 'running';
    this.active[job.priority] += 1;
    const started = performance.now();
    let ok = true;
    void Promise.resolve()
      .then(() => job.work(job.controller.signal))
      .then(job.resolve, (error: unknown) => { ok = false; job.reject(error); })
      .finally(() => {
        const durMs = performance.now() - started;
        const waitMs = started - job.queuedAt;
        if (!ok || durMs + waitMs >= 10) {
          recordPerfSpan({
            layer: 'server', cat: 'derivative', op: derivativeKind(job.key), durMs, waitMs, ok,
            meta: { lane: job.priority, cancelled: job.controller.signal.aborted },
          });
        }
        job.state = 'done';
        if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
        this.active[job.priority] -= 1;
        this.pump();
      });
  }
}

export const derivativeQueue = new DerivativeQueue();
