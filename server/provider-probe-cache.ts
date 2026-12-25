import { stat } from 'node:fs/promises';

export interface ProbeCache<T> {
  get(key: string, load: () => Promise<T>): Promise<T>;
  clear(): void;
}

/**
 * TTL cache for CLI probes in which concurrent callers share one run. Only answers that
 * `keep` accepts are stored: a failed or signed-out probe must be asked again, or
 * "refresh" right after the user fixed it would repeat the old answer.
 */
export function createProbeCache<T>(ttlMs: number, keep: (value: T) => boolean): ProbeCache<T> {
  const cached = new Map<string, { readonly expires: number; readonly value: T }>();
  const inflight = new Map<string, Promise<T>>();
  return {
    get(key, load) {
      const hit = cached.get(key);
      if (hit && hit.expires > Date.now()) return Promise.resolve(hit.value);
      const running = inflight.get(key);
      if (running) return running;
      const pending = load().then((value) => {
        // clear() during the run also discards its answer.
        if (inflight.get(key) === pending) {
          if (keep(value)) cached.set(key, { expires: Date.now() + ttlMs, value });
          else cached.delete(key);
        }
        return value;
      }).finally(() => {
        if (inflight.get(key) === pending) inflight.delete(key);
      });
      inflight.set(key, pending);
      return pending;
    },
    clear() {
      cached.clear();
      inflight.clear();
    },
  };
}

// The key already changes when an update replaces the file. The TTL is for launchers such as
// Volta's, which stay the same file while the version behind them changes.
const versions = createProbeCache<string | null>(60_000, (version) => version !== null);

/** `read(path)`, usually a `--version` run, repeated only once the executable may have changed. */
export async function cachedCliVersion(
  path: string,
  read: (path: string) => Promise<string | null>,
): Promise<string | null> {
  const info = await stat(path).catch(() => null);
  if (!info) return read(path);
  return versions.get(`${path}\n${info.mtimeMs}\n${info.size}`, () => read(path));
}
