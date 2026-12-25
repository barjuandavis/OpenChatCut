import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cachedCliVersion, createProbeCache } from './provider-probe-cache.ts';

const realNow = Date.now;
let now = realNow();
Date.now = () => now;
const dir = await mkdtemp(join(tmpdir(), 'occ-probe-cache-'));
try {
  const cache = createProbeCache<string>(1_000, (value) => value !== 'signed-out');
  let runs = 0;
  let answer = 'signed-out';
  const load = async () => { runs += 1; return answer; };

  assert.deepEqual(await Promise.all([cache.get('a', load), cache.get('a', load)]), ['signed-out', 'signed-out']);
  assert.equal(runs, 1, 'concurrent callers share one probe');
  answer = 'signed-in';
  assert.equal(await cache.get('a', load), 'signed-in', 'a rejected answer is asked again at once');
  assert.equal(await cache.get('a', load), 'signed-in');
  assert.equal(runs, 2, 'an accepted answer is reused within the TTL');
  await cache.get('b', load);
  assert.equal(runs, 3, 'keys do not share answers');
  now += 1_001;
  await cache.get('a', load);
  assert.equal(runs, 4, 'an expired answer is probed again');

  await assert.rejects(cache.get('c', async () => { throw new Error('spawn failed'); }), /spawn failed/);
  assert.equal(await cache.get('c', load), 'signed-in', 'a rejected probe does not stick');

  const gate = Promise.withResolvers<string>();
  const stale = cache.get('d', () => gate.promise);
  cache.clear();
  const fresh = cache.get('d', load);
  gate.resolve('stale');
  assert.equal(await stale, 'stale');
  assert.equal(await fresh, 'signed-in');
  assert.equal(await cache.get('d', load), 'signed-in', 'a probe that clear() overtook cannot store its answer');

  const cli = join(dir, 'cli');
  let versionRuns = 0;
  const read = async () => { versionRuns += 1; return `1.0.${versionRuns}`; };
  await writeFile(cli, 'v1');
  assert.deepEqual(await Promise.all([cachedCliVersion(cli, read), cachedCliVersion(cli, read)]), ['1.0.1', '1.0.1']);
  assert.equal(await cachedCliVersion(cli, read), '1.0.1');
  assert.equal(versionRuns, 1, 'status, models and turns share one --version run');
  await writeFile(cli, 'v2 is longer');
  assert.equal(await cachedCliVersion(cli, read), '1.0.2', 'replacing the executable asks again');

  const broken = join(dir, 'broken');
  await writeFile(broken, 'x');
  assert.equal(await cachedCliVersion(broken, async () => null), null);
  assert.equal(await cachedCliVersion(broken, async () => '2.0.0'), '2.0.0', 'an unreadable version is not cached');
} finally {
  Date.now = realNow;
  await rm(dir, { recursive: true, force: true });
}
console.log('provider-probe-cache.verify: TTL, dedup and invalidation passed');
