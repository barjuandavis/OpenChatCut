// Shared extended storage API: installation, version isolation, start, stop, and uninstall. npx tsx server/plugins/extension-store.verify.ts
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import fsPromises, { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { extensionStorePlugin } from './extension-store';

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

async function createHarness(rootDir: string) {
  let route = '';
  let middleware: Middleware | null = null;
  const plugin = extensionStorePlugin({ rootDir });
  assert.equal(typeof plugin.configureServer, 'function');
  (plugin.configureServer as (server: unknown) => void)({
    middlewares: {
      use(path: string, handler: Middleware) { route = path; middleware = handler; },
    },
    config: { logger: { error() {} } },
  });
  assert.equal(route, '/api/plugins');
  assert.ok(middleware);
  const server = createServer((req, res) => {
    if (!req.url?.startsWith(route)) { res.statusCode = 404; res.end(); return; }
    req.url = req.url.slice(route.length) || '/';
    middleware?.(req, res, () => { res.statusCode = 404; res.end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    base: `http://127.0.0.1:${address.port}${route}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

const rootDir = await mkdtemp(join(tmpdir(), 'openchatcut-extensions-'));
const harness = await createHarness(rootDir);
const pack = {
  format: 'openchatcut-plugin@1',
  id: 'demo-pack',
  name: 'Demo Pack',
  version: '..',
  items: [{ type: 'zoom', id: 'pulse', name: 'Pulse', envelope: [0, 1] }],
  installedAt: Date.now(),
  enabled: true,
};

try {
  let response = await fetch(`${harness.base}/${pack.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(pack),
  });
  assert.equal(response.status, 200);
  const versionDir = Buffer.from(pack.version).toString('base64url');
  assert.ok(await exists(join(rootDir, pack.id, versionDir, 'manifest.json')), '版本目录必须留在扩展 id 下');
  assert.equal(await exists(join(rootDir, 'manifest.json')), false, '版本名不可目录穿越');

  response = await fetch(harness.base);
  let body = await response.json() as { packs: Array<{ id: string; enabled: boolean }> };
  assert.equal(body.packs[0]?.id, pack.id);
  assert.equal(body.packs[0]?.enabled, true);

  // The listing is cached until this process writes or ?refresh=1 asks for a new scan.
  const listedIds = async (query = ''): Promise<string[]> =>
    ((await (await fetch(`${harness.base}${query}`)).json()) as typeof body).packs.map((item) => item.id);
  const indexPath = join(rootDir, 'index.json');
  const index = await readFile(indexPath, 'utf8');
  await listedIds('?refresh=1');
  await writeFile(indexPath, '[]');
  assert.deepEqual(await listedIds(), [pack.id], 'a repeated listing is served from the cache');
  assert.deepEqual(await listedIds('?refresh=1'), [], '?refresh=1 scans the disk again');
  await writeFile(indexPath, index);
  await listedIds('?refresh=1');

  response = await fetch(`${harness.base}/${pack.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(response.status, 200);
  const reads = mock.method(fsPromises, 'readFile');
  syncBuiltinESMExports();
  const bodies = await Promise.all(Array.from({ length: 5 }, async () =>
    await (await fetch(harness.base)).json() as typeof body));
  const scans = reads.mock.calls.filter((call) => call.arguments[0] === indexPath).length;
  reads.mock.restore();
  syncBuiltinESMExports();
  assert.deepEqual(bodies.map((item) => item.packs[0]?.enabled), Array(5).fill(false));
  assert.equal(scans, 1, 'concurrent listings share one scan');

  response = await fetch(`${harness.base}/${pack.id}`, { method: 'DELETE' });
  assert.equal(response.status, 200);
  assert.deepEqual(await listedIds(), [], 'an uninstall is visible in the next listing');
  assert.equal(await exists(join(rootDir, pack.id)), false);
  assert.deepEqual(JSON.parse(await readFile(join(rootDir, 'index.json'), 'utf8')), []);
  console.log('extension-store: 安装/版本隔离/启停/卸载 OK');
} finally {
  await harness.close();
  await rm(rootDir, { recursive: true, force: true });
}
