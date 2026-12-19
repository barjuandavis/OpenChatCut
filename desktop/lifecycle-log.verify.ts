import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLifecycleLogger,
  LIFECYCLE_LOG_FILENAME,
  lifecycleLogPath,
  parseTrayModeConfig,
} from './lifecycle-log.ts';

const dir = mkdtempSync(join(tmpdir(), 'occ-lifecycle-'));
try {
  const logger = createLifecycleLogger(dir, {
    pid: 4242,
    now: () => new Date('2026-12-19T12:00:00.000Z'),
  });
  assert.equal(logger.filePath, lifecycleLogPath(dir));
  assert.ok(logger.filePath.endsWith(LIFECYCLE_LOG_FILENAME));

  logger.record('startup', 'boot', { origin: 'http://127.0.0.1:5199', trayMode: true });
  logger.record('window-all-closed', 'kept-alive-in-tray', { trayMode: true });
  logger.record('before-quit', 'user-quit');

  const lines = readFileSync(logger.filePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].pid, 4242);
  assert.equal(lines[0].event, 'startup');
  assert.equal(lines[0].detail.trayMode, true);
  assert.equal(lines[1].event, 'window-all-closed');
  assert.equal(lines[1].reason, 'kept-alive-in-tray');
  assert.equal(lines[2].event, 'before-quit');
  assert.equal(lines[2].reason, 'user-quit');

  assert.deepEqual(parseTrayModeConfig([], {}), { enabled: false, startHidden: false });
  assert.deepEqual(parseTrayModeConfig(['--tray'], {}), { enabled: true, startHidden: false });
  assert.deepEqual(parseTrayModeConfig(['--service'], {}), { enabled: true, startHidden: true });
  assert.deepEqual(parseTrayModeConfig([], { OPENCHATCUT_TRAY_MODE: '1' }), { enabled: true, startHidden: false });
  assert.deepEqual(
    parseTrayModeConfig([], { OPENCHATCUT_TRAY_MODE: '1', OPENCHATCUT_START_HIDDEN: '1' }),
    { enabled: true, startHidden: true },
  );
  assert.deepEqual(parseTrayModeConfig(['--tray'], { OPENCHATCUT_TRAY_MODE: '0' }), { enabled: false, startHidden: false });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('lifecycle-log.verify: ok');
