import assert from 'node:assert/strict';
import { createVst3Session } from './vst3.ts';

const wav = Buffer.alloc(44);
wav.write('RIFF');
wav.write('WAVE', 8);
const scan = Promise.withResolvers<void>();
const render = Promise.withResolvers<Buffer>();
let ids = ['old'];
let fail = false;
let slow = false;
const host = createVst3Session(async ({ action, id }) => {
  if (action === 'list') {
    if (fail) throw new Error('scan failed');
    return Buffer.from(JSON.stringify(ids));
  }
  if (action === 'inspect') {
    if (id === 'broken') throw new Error('inspect failed');
    if (id === 'new') await scan.promise;
    return Buffer.from(JSON.stringify({ id, name: id, parameters: [{ key: 'gain' }] }));
  }
  return slow ? render.promise : wav;
});
const apply = () => host.processEffect('old', wav, { gain: 0.5 });
await host.list();
fail = true;
await assert.rejects(host.list(), /scan failed/);
await apply();
fail = false;
ids = ['broken'];
await assert.rejects(host.list(), /inspection failed/);
ids = ['old'];
slow = true;
const active = apply();
await assert.rejects(apply(), /busy/);
await host.list();
render.reject(new Error('render failed'));
await assert.rejects(active, /render failed/);
slow = false;
ids = ['other', 'new'];
const rescan = host.list();
await assert.rejects(host.list(), /busy/);
await assert.rejects(host.processEffect('other', wav, {}), /Scan for/);
assert.deepEqual(await apply(), new Uint8Array(wav));
scan.resolve();
await rescan;
await assert.rejects(apply(), /Scan for/);
await assert.rejects(host.processEffect('new', wav, { unknown: 1 }), /Invalid/);
await assert.rejects(host.processEffect('new', Buffer.alloc(44), {}), /PCM16/);
await host.processEffect('new', wav, {});
console.log('vst3.verify: ok');
