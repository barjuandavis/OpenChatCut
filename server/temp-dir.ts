import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Point os.tmpdir() (ours, Remotion's, FFmpeg's and every child's) at `<dataDir>/temp`,
 *  so scratch files land on the user's storage drive where storage-cache-gc.ts sweeps them.
 *  Dependency-free: scripts/dev-profile.mjs loads this file with plain node. */
export function redirectTempDir(rootDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const temp = join(rootDir, 'temp');
  mkdirSync(temp, { recursive: true });
  env.TEMP = env.TMP = env.TMPDIR = temp;
  return temp;
}
