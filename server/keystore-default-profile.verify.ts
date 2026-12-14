import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateVerifyHome } from '../shared/verify-home.ts';

const fixture = await mkdtemp(join(tmpdir(), 'openchatcut-keystore-default-'));
const checkout = join(fixture, 'checkout');
const fakeHome = join(fixture, 'home');
const envPath = join(checkout, '.env.local');
const previousCwd = process.cwd();
const previousProfile = process.env.OPENCHATCUT_DEV_PROFILE_ID;

try {
  await mkdir(checkout, { recursive: true });
  await mkdir(fakeHome, { recursive: true });
  isolateVerifyHome(fakeHome);
  await writeFile(envPath, 'OPENAI_API_KEY=old\n', { mode: 0o644 });
  process.chdir(checkout);
  delete process.env.OPENCHATCUT_DEV_PROFILE_ID;
  const { setKeys } = await import('./keystore.ts');
  await setKeys({ OPENAI_API_KEY: 'new-secret' });
  if (process.platform !== 'win32') assert.equal((await stat(envPath)).mode & 0o777, 0o600);

  // Pin mtime in the past and verify no-op setKeys() calls do not touch disk.
  const sentinelTime = new Date(Date.now() - 60_000);
  await utimes(envPath, sentinelTime, sentinelTime);
  const before = (await stat(envPath)).mtimeMs;
  await setKeys({ OPENAI_API_KEY: 'new-secret' });
  assert.equal((await stat(envPath)).mtimeMs, before, 'no-op update does not rewrite .env.local');
  await setKeys({ LLM_XAI_OAUTH_API_KEY: '' });
  assert.equal((await stat(envPath)).mtimeMs, before, 'clearing an absent key does not rewrite .env.local');

  // Removing .env.local and clearing an absent key does not recreate an empty file.
  await rm(envPath);
  await setKeys({ LLM_XAI_OAUTH_API_KEY: '' });
  await assert.rejects(() => stat(envPath), { code: 'ENOENT' }, 'clearing an absent key does not create .env.local');

  // initXaiOauth() with no session file and no existing key does not create .env.local.
  const { initXaiOauth } = await import('./xai-oauth-session.ts');
  await initXaiOauth();
  await assert.rejects(() => stat(envPath), { code: 'ENOENT' }, 'initXaiOauth without session does not create .env.local');
} finally {
  process.chdir(previousCwd);
  if (previousProfile === undefined) delete process.env.OPENCHATCUT_DEV_PROFILE_ID;
  else process.env.OPENCHATCUT_DEV_PROFILE_ID = previousProfile;
  await rm(fixture, { recursive: true, force: true });
}
