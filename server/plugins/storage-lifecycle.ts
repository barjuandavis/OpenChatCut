import type { Plugin } from 'vite';
import { runtimeProfile } from '../runtime-profile.ts';
import { cleanStaleTemp } from '../storage-cache-gc.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { redirectTempDir } from '../temp-dir.ts';

const TEMP_SWEEP_DELAY_MS = 30_000;
const TEMP_SWEEP_INTERVAL_MS = 30 * 60_000;

/** Initialize the sole project store before feature plugins restore persisted state. */
export function storageLifecyclePlugin(): Plugin {
  return {
    name: 'openchatcut-storage-lifecycle',
    async configureServer(server) {
      // Entrypoints already redirect; this covers a bare `vite` (dev:shared, Docker).
      redirectTempDir(runtimeProfile().rootDir);
      await initializeSqliteProjectStore();
      const sweep = () => {
        void cleanStaleTemp().then(({ files, bytes }) => {
          if (files > 0) server.config.logger.info(`[storage] removed ${files} stale temp file(s), ${Math.round(bytes / 1e6)} MB`);
        }).catch((error) => {
          server.config.logger.warn(`[storage] temp sweep failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      };
      const startup = setTimeout(sweep, TEMP_SWEEP_DELAY_MS).unref();
      const interval = setInterval(sweep, TEMP_SWEEP_INTERVAL_MS).unref();
      server.httpServer?.once('close', () => { clearTimeout(startup); clearInterval(interval); });
    },
  };
}
