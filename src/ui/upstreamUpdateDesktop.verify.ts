import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

let fetchCalls = 0;
let checkCalls = 0;
const updates = {
  getState: async () => {
    await delay(0);
    return { phase: 'idle', source: 'auto', currentVersion: '0.2.17' } as const;
  },
  check: async () => {
    checkCalls += 1;
    return { phase: 'unsupported', source: 'manual', currentVersion: '0.2.17' } as const;
  },
  download: async () => ({ phase: 'unsupported', source: 'manual', currentVersion: '0.2.17' } as const),
  install: async () => ({ phase: 'unsupported', source: 'manual', currentVersion: '0.2.17' } as const),
  subscribe: () => () => {},
};

Object.defineProperties(globalThis, {
  fetch: {
    configurable: true,
    value: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ tag_name: 'v0.2.18' }), { status: 200 });
    },
  },
  window: {
    configurable: true,
    value: { openChatCutDesktop: { updates } },
  },
});

const moduleUrl = new URL('./upstreamUpdate.ts', import.meta.url);
const updateModule = await import(moduleUrl.href);
assert.equal(updateModule.UPSTREAM_LATEST_RELEASE_URL, '');
assert.equal(updateModule.UPSTREAM_RELEASES_URL, '');

updateModule.startAutomaticUpstreamUpdateCheck();
await updateModule.requestUpstreamUpdateCheck('manual');
await delay(5);

assert.equal(checkCalls, 0, 'independent fork must not invoke desktop auto-updater');
assert.equal(fetchCalls, 0, 'independent fork must not fetch upstream GitHub releases');
assert.deepEqual(updateModule.getUpstreamUpdateState(), { phase: 'idle', visible: false });

console.log('upstreamUpdateDesktop.verify: upstream update checks disabled OK');
