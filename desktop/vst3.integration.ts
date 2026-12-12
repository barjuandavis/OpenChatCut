import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createVst3Host } from './vst3.ts';

// Opt-in integration check. Supply a Python executable and the name of an installed effect.
const [, , python, name] = process.argv;
assert(python && name, 'Expected Python executable and VST3 effect name');
const host = createVst3Host(fileURLToPath(new URL('./vst3.py', import.meta.url)), python);
const wav = Buffer.alloc(44 + 48000 * 4);
wav.write('RIFF');
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(2, 22);
wav.writeUInt32LE(48000, 24);
wav.writeUInt32LE(192000, 28);
wav.writeUInt16LE(4, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(8000 * Math.sin(i / 64), i);

await assert.rejects(host.processEffect('../fake.vst3', wav, {}), /Scan/);
const scan = host.list();
await assert.rejects(host.list(), /busy/);
const effects = await scan;
const effect = effects.find((item) => item.name === name);
assert(effect, JSON.stringify(effects.map((item) => item.name)));
const { id, parameters } = effect;
const key = name === 'TDR Nova' ? 'output_gain_db' : parameters[0].key;
await assert.rejects(host.processEffect(id, new Uint8Array(44), {}), /WAV/);
const invalidValues: Record<string, number>[] = [{ unknown: 0 }, { [key]: NaN }, { [key]: 1.1 }];
for (const invalid of invalidValues) {
  await assert.rejects(host.processEffect(id, wav, invalid), /parameters/);
}
const output = await host.processEffect(id, wav, { [key]: 0.5 });
assert.equal(output.length, wav.length);
assert.deepEqual(Buffer.from(output.slice(0, 44)), wav.subarray(0, 44));
assert(output.subarray(44).some(Boolean));
if (name === 'TDR Nova') {
  const quieter = await host.processEffect(id, wav, { [key]: 0.2 });
  assert.notDeepEqual(quieter, output);
}
console.log(name, parameters.length, 'parameters, rendered', output.length, 'bytes');
