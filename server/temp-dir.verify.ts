import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redirectTempDir } from './temp-dir.ts';

const root = mkdtempSync(join(tmpdir(), 'occ-temp-dir-'));
try {
  const env: NodeJS.ProcessEnv = { KEEP: '1' };
  const temp = redirectTempDir(join(root, 'explicit'), env);
  assert.equal(existsSync(temp), true);
  assert.deepEqual(env, { KEEP: '1', TEMP: temp, TMP: temp, TMPDIR: temp });
  assert.notEqual(tmpdir(), temp, 'an explicit env leaves this process alone');

  // The CLI redirects this process before the router loads Remotion/FFmpeg.
  delete process.env.OPENCHATCUT_DEV_PROFILE_ID;
  const { applyGlobalOptions } = await import('../cli/profile.ts');
  await applyGlobalOptions({ dataDir: join(root, 'library') });
  assert.equal(tmpdir(), join(root, 'library', 'temp'));
  console.log('temp-dir.verify: explicit env + CLI redirect ok');
} finally {
  rmSync(root, { recursive: true, force: true });
}
