import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const LIFECYCLE_LOG_FILENAME = 'desktop-lifecycle.log';
const MAX_LOG_BYTES = 512 * 1024;
const KEEP_TAIL_BYTES = 256 * 1024;

export interface LifecycleLogEntry {
  ts: string;
  pid: number;
  event: string;
  reason?: string;
  detail?: Record<string, unknown>;
}

export function lifecycleLogPath(logDir: string): string {
  return join(logDir, LIFECYCLE_LOG_FILENAME);
}

function trimIfOversized(filePath: string): void {
  try {
    const info = statSync(filePath);
    if (info.size <= MAX_LOG_BYTES) return;
    const raw = readFileSync(filePath);
    const slice = raw.subarray(Math.max(0, raw.length - KEEP_TAIL_BYTES));
    const firstNewline = slice.indexOf(0x0a);
    const trimmed = firstNewline >= 0 ? slice.subarray(firstNewline + 1) : slice;
    writeFileSync(filePath, trimmed);
  } catch {
    // Best effort: never block app shutdown or startup on log trimming.
  }
}

export function createLifecycleLogger(logDir: string, options: { pid?: number; now?: () => Date } = {}) {
  const filePath = lifecycleLogPath(logDir);
  const pid = options.pid ?? process.pid;
  const now = options.now ?? (() => new Date());

  const record = (event: string, reason?: string, detail?: Record<string, unknown>): LifecycleLogEntry => {
    const entry: LifecycleLogEntry = {
      ts: now().toISOString(),
      pid,
      event,
      ...(reason ? { reason } : {}),
      ...(detail && Object.keys(detail).length ? { detail } : {}),
    };
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      trimIfOversized(filePath);
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      // Best effort: logging must never crash main process exit paths.
    }
    return entry;
  };

  return { filePath, record };
}

export function parseTrayModeConfig(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): { enabled: boolean; startHidden: boolean } {
  const hasServiceFlag = argv.includes('--service') || argv.includes('--headless-tray');
  const hasTrayFlag = argv.includes('--tray') || hasServiceFlag;
  const rawEnv = (env.OPENCHATCUT_TRAY_MODE ?? '').trim().toLowerCase();
  const envEnabled = rawEnv === '1' || rawEnv === 'true' || rawEnv === 'on' || rawEnv === 'yes';
  const envDisabled = rawEnv === '0' || rawEnv === 'false' || rawEnv === 'off' || rawEnv === 'no';
  const enabled = envDisabled ? false : (hasTrayFlag || envEnabled);
  const startHidden = enabled && (hasServiceFlag || (env.OPENCHATCUT_START_HIDDEN ?? '').trim() === '1');
  return { enabled, startHidden };
}
