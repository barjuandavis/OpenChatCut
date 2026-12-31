import assert from 'node:assert/strict';
import type { BrowserExportInspection } from './browserExport';
import { chooseSupportedRoute, planVideoExportRoute, recordExportPerformance } from './exportRoutePlanner';
import type { ExportEncoderPreference, ExportEngineInfo } from './exportWorkflowTypes';
import type { TimelineState } from '../editor/types';

const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const values = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  },
});

const software: ExportEngineInfo = {
  id: 'libx264',
  label: 'Software (libx264)',
  hardware: false,
  transport: 'server',
};
const hardware: ExportEngineInfo = {
  id: 'h264_videotoolbox',
  label: 'Apple VideoToolbox',
  hardware: true,
  transport: 'server',
};
const efficient: BrowserExportInspection = { status: 'supported', issues: [], powerEfficient: true };
const compatible: BrowserExportInspection = { status: 'supported', issues: [], powerEfficient: false };
const unsupported: BrowserExportInspection = { status: 'unsupported', issues: ['webgl'], reason: 'Contains WebGL transitions' };

try {
  assert.equal(chooseSupportedRoute(unsupported, hardware).route, 'server');
  assert.equal(chooseSupportedRoute(efficient, software).route, 'browser');
  assert.equal(chooseSupportedRoute(compatible, hardware).route, 'server');
  // A canvas the local renderer cannot scale to the preset (its exact-scale
  // grid has nothing near it) goes to the browser even when hardware would
  // otherwise win; without a browser it still has to go to the server.
  const unrepresentable = chooseSupportedRoute(compatible, hardware, false);
  assert.equal(unrepresentable.route, 'browser');
  assert.equal(unrepresentable.reason, 'The local renderer cannot scale this canvas to the exact resolution selected.');
  assert.equal(chooseSupportedRoute(unsupported, hardware, false).route, 'server');

  values.set('cc.exportPerformance.v1', JSON.stringify({
    'browser:webcodecs': { samples: 2, workPerMillisecond: 20 },
    'server:libx264': { samples: 2, workPerMillisecond: 40 },
  }));
  const measured = chooseSupportedRoute(efficient, software);
  assert.equal(measured.route, 'server');
  assert.equal(measured.reason, 'Previous local exports measured the native renderer as faster');

  values.clear();
  recordExportPerformance(hardware, { width: 1920, height: 1080, frames: 30, elapsedMs: 1000 });
  const stored = JSON.parse(values.get('cc.exportPerformance.v1') ?? '{}') as Record<string, { samples: number }>;
  assert.equal(stored['server:h264_videotoolbox']?.samples, 1);

  // H.265 and AV1 only exist on the server, with the encoder found there, even for an odd canvas.
  const amf = (id: string): ExportEngineInfo => ({ id, label: 'AMD AMF', hardware: true, transport: 'server' });
  const libaom: ExportEngineInfo = { id: 'libaom-av1', label: 'Software (libaom-av1)', hardware: false, transport: 'server' };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ h264: software, h265Encoders: [amf('hevc_amf')], av1Encoders: [amf('av1_amf'), libaom] });
  try {
    const route = (codec: 'h265' | 'av1', encoderPreference: ExportEncoderPreference, width = 1920, height = 1080) => planVideoExportRoute({
      state: { fps: 30, width, height, items: [], selectedId: null } as unknown as TimelineState,
      codec, resolution: '480p', fps: 30, encoderPreference,
    });
    for (const [codec, preference, expected] of [
      ['h265', 'auto', 'hevc_amf'], ['av1', 'auto', 'av1_amf'], ['av1', 'libaom-av1', 'libaom-av1'], ['av1', 'h264_amf', 'av1_amf'],
    ] as const) {
      const plan = await route(codec, preference);
      assert.deepEqual([plan.route, plan.engine.id, plan.browser.status], ['server', expected, 'unsupported']);
    }
    assert.equal((await route('av1', 'av1_amf', 1366, 768)).route, 'server');
  } finally {
    globalThis.fetch = originalFetch;
  }
  console.log('export route planner verification passed');
} finally {
  if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
  else Reflect.deleteProperty(globalThis, 'localStorage');
}
