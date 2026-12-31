import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appearanceAt } from '../../src/editor/clipFade.ts';
import type { TimelineItem, TimelineState } from '../../src/editor/types.ts';
import { seedKeystore } from '../keystore.ts';
import { geometryAt, planFfmpegFastExport, resolveLocalSource, type FastExportPlan } from './export-ffmpeg-plan.ts';
import { chunkSegments } from './export-ffmpeg-runner.ts';
import { planExport } from './export-plan.ts';

const clip = (id: string, startFrame: number, durationInFrames: number, extra: Partial<TimelineItem> = {}): TimelineItem => ({
  id, name: id, kind: 'video', src: `/media/uploads/${id}.mp4`, track: 'V1', startFrame, durationInFrames, srcInFrame: 0,
  width: 1920, height: 1080, ...extra,
});
const timeline = (items: TimelineItem[], extra: Partial<TimelineState> = {}): TimelineState => ({
  fps: 30, width: 1920, height: 1080, items, trackOrder: ['V2', 'V1', 'A1'],
  tracks: { V1: { kind: 'video' }, V2: { kind: 'video' }, A1: { kind: 'audio' } }, selectedId: null, ...extra,
} as TimelineState);
const decide = (state: TimelineState, request: Record<string, unknown> = {}) => (
  planFfmpegFastExport(planExport({ state, ...request }), (src) => src.startsWith('/media/uploads/') ? `C:${src}` : null)
);
const eligible = (state: TimelineState, request?: Record<string, unknown>): FastExportPlan => {
  const plan = decide(state, request);
  assert.ok(plan.eligible, `expected eligible, got: ${plan.eligible ? '' : plan.reason}`);
  return plan;
};
const shape = (plan: FastExportPlan) => plan.segments.map((segment) => [
  segment.startFrame, segment.endFrame, segment.layers.map((layer) => layer.kind === 'still' ? `still${layer.still}` : layer.itemId).join('+'),
]);

// Cuts, a gap, an overlay and an audio track become constant segments.
const text: TimelineItem = { id: 't', name: 't', kind: 'text', track: 'V2', startFrame: 20, durationInFrames: 20, props: { text: 'hi' } };
const basic = eligible(timeline([
  clip('a', 0, 30, { srcInFrame: 12 }), clip('b', 30, 30, { playbackRate: 2 }), text, clip('c', 70, 10),
  { id: 'music', name: 'music', kind: 'audio', src: '/media/uploads/m.wav', track: 'A1', startFrame: 10, durationInFrames: 40, volume: 0.5, fadeInFrames: 10 },
]), { fps: 60 });
assert.deepEqual(shape(basic), [
  [0, 20, 'a'], [20, 30, 'a+still0'], [30, 40, 'b+still0'], [40, 60, 'b'], [60, 70, ''], [70, 80, 'c'],
]);
assert.equal(basic.targetFps, 60);
assert.equal(basic.stills.length, 1, 'a text clip spanning a cut is drawn once');
const layerAt = (plan: FastExportPlan, index: number) => {
  const layer = plan.segments[index]!.layers[0]!;
  assert.ok(layer.kind === 'video');
  return layer;
};
assert.equal(layerAt(basic, 1).sourceSeconds, (12 + 20) / 30);
assert.equal(layerAt(basic, 3).sourceSeconds, 10 * 2 / 30, 'source time advances at the clip playback rate');
const music = basic.audio.find((span) => span.file.endsWith('m.wav'))!;
assert.equal(music.startFrame, 10);
assert.equal(music.gains.length, 40);
assert.ok(music.gains[0]! < music.gains[5]! && music.gains[5]! < music.gains[20]!, 'fade-in is applied');
assert.equal(music.gains[20], 0.5);

// The export range trims both ends.
const ranged = eligible(timeline([clip('a', 0, 30, { srcInFrame: 12 }), clip('b', 30, 30)]), { startFrame: 10, endFrameExclusive: 40 });
assert.deepEqual(shape(ranged), [[10, 30, 'a'], [30, 40, 'b']]);
assert.equal(layerAt(ranged, 0).sourceSeconds, 22 / 30);
assert.deepEqual([ranged.audio[0]!.startFrame, ranged.audio[0]!.sourceSeconds], [10, 22 / 30]);

// A covering clip hides what is below it; a smaller one does not.
const stacked = (scale: number) => eligible(timeline([clip('low', 0, 30), clip('top', 0, 30, { track: 'V2', transform: { scale } })]));
assert.deepEqual(shape(stacked(1)), [[0, 30, 'top']]);
assert.deepEqual(shape(stacked(0.5)), [[0, 30, 'low+top']]);
assert.equal(stacked(1).audio.length, 2, 'a hidden picture is still heard');

// A clip still waiting for its normalized render exports its own sound, on the same fast path.
assert.ok(eligible(timeline([clip('a', 0, 30, { normalizeAudioPending: true })])).audio[0]!.file.endsWith('a.mp4'));

// Hidden tracks are skipped even when unsupported; muted tracks are seen, not heard.
const hidden = eligible(timeline([clip('a', 0, 30), clip('x', 0, 30, { track: 'V2', kind: 'motion-graphic' })],
  { tracks: { V1: { kind: 'video', muted: true }, V2: { kind: 'video', hidden: true } } }));
assert.deepEqual([shape(hidden), hidden.audio.length], [[[0, 30, 'a']], 0]);

// Step keyframes split a clip, a short ramp becomes one-frame segments, and a slow pan is left to Remotion.
const keyed = (last: number, from = 0) => timeline([clip('a', 0, 60, { keyframes: { x: [{ frame: from, value: 0 }, { frame: last, value: 40 }] } })]);
assert.deepEqual(shape(eligible(keyed(21, 20))), [[0, 21, 'a'], [21, 60, 'a']]);
assert.equal(eligible(keyed(30, 20)).segments.length, 11);
assert.equal(decide(keyed(59)).eligible, false);

// Geometry has to stay the twin of the CSS that appearanceAt() gives the browser.
const canvas = { width: 1920, height: 1080 };
const moving = clip('g', 0, 40, {
  transform: { x: 3, scaleX: 1.5, scale: 2 },
  keyframes: { y: [{ frame: 0, value: -10 }, { frame: 30, value: 20, easing: 'ease-in-out' }], scale: [{ frame: 0, value: 1 }, { frame: 20, value: 3 }] },
});
for (let frame = 0; frame < 40; frame += 1) {
  const css = String(appearanceAt(moving, frame, false, canvas).foregroundStyle.transform);
  const [x, y, , scaleX, scaleY] = [...css.matchAll(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g)].map(Number);
  const geometry = geometryAt(moving, frame, timeline([moving]));
  for (const [actual, expected] of [
    [geometry.offsetX, x! * 19.2], [geometry.offsetY, y! * 10.8], [geometry.scaleX, scaleX!], [geometry.scaleY, scaleY!],
  ]) assert.ok(Math.abs(actual! - expected!) < 1e-6, `frame ${frame}: ${css} vs ${JSON.stringify(geometry)}`);
}

// Everything else goes to Remotion, each for its own reason.
const rejects = (reason: RegExp, state: TimelineState, request?: Record<string, unknown>) => {
  const decision = decide(state, request);
  assert.ok(!decision.eligible, `expected ${reason} to be rejected`);
  assert.match(decision.reason, reason);
};
const one = (extra: Partial<TimelineItem>) => timeline([clip('a', 0, 30, extra)]);
for (const codec of ['h265', 'av1']) assert.ok(decide(one({}), { codec }).eligible, `${codec} takes the fast path`);
rejects(/H\.264/, one({}), { codec: 'prores' });
rejects(/H\.264/, one({}), { format: 'audio' });
rejects(/transitions/, timeline([clip('a', 0, 30), clip('b', 30, 30)], {
  transitions: [{ id: 'x', type: 'fade', durationInFrames: 10, outgoingItemId: 'a', incomingItemId: 'b', trackId: 'V1' }],
} as unknown as Partial<TimelineState>));
rejects(/watermark/, timeline([clip('a', 0, 30)], { watermark: { enabled: true } } as unknown as Partial<TimelineState>));
rejects(/frame rate/, timeline([clip('a', 0, 30)], { fps: 29.97 }));
rejects(/transform\.rotation/, one({ transform: { rotation: 5 } }));
rejects(/transform\.opacity/, one({ transform: { opacity: 0.5 } }));
rejects(/transform\.borderRadius/, one({ transform: { borderRadius: 12 } }));
rejects(/animates opacity/, one({ keyframes: { opacity: [{ frame: 0, value: 0 }, { frame: 9, value: 1 }] } }));
rejects(/fades/, one({ fadeInFrames: 5 }));
rejects(/mirrored/, one({ transform: { scaleX: -1 } }));
rejects(/not a local upload/, one({ src: 'https://example.com/a.mp4' }));
rejects(/alpha/, one({ src: '/media/uploads/a.webm' }));
rejects(/browser renderer/, one({ kind: 'solid' }));
for (const field of ['filters', 'effects', 'chromaKey', 'backgroundFill', 'focusWindows', 'entrance', 'zoom', 'someFutureField']) {
  // Swapped in after planExport: its validator would refuse the placeholder value first.
  const decision = planFfmpegFastExport({ ...planExport({ state: one({}) }), state: one({ [field]: { any: 1 } } as Partial<TimelineItem>) }, () => 'C:/a.mp4');
  assert.match(decision.eligible ? 'eligible' : decision.reason, new RegExp(`uses ${field}`));
}
rejects(/backdrop/, timeline([{ ...text, props: { text: 'hi', bgEnabled: true } }]));
eligible(one({ transform: { rotation: 0, opacity: 1, borderRadius: 0 }, effects: [] } as Partial<TimelineItem>));

// Moving graphics become overlays: each is alone on its own frames of one packed timeline, and only the frames shown are drawn.
const graphic = (definition: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  definition: { version: 1, html: '<div data-part="box">x</div>', css: '.a { color: red }', propSchema: {}, props: {}, animations: [], ...definition }, ...extra,
}) as unknown as TimelineItem['graphic'];
const mg = (id: string, startFrame: number, durationInFrames: number, extra: Partial<TimelineItem> = {}): TimelineItem => ({
  id, name: id, kind: 'motion-graphic', track: 'V2', startFrame, durationInFrames, width: 1920, height: 1080, graphic: graphic(), ...extra,
});
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index);
const overlayAt = (plan: FastExportPlan, index: number) => {
  const layer = plan.segments[index]!.layers.at(-1)!;
  assert.ok(layer.kind === 'overlay');
  return layer.sourceStartFrame;
};
const split = mg('split', 40, 10, { srcInFrame: 25, designDurationInFrames: 60, fadeInFrames: 4, transform: { rotation: 5, opacity: 0.5 } });
const words: TimelineItem = { ...text, id: 'words', startFrame: 90, durationInFrames: 10, props: { text: 'hi', reveal: 'words' } };
const graphics = timeline([clip('a', 0, 45), clip('b', 45, 155), mg('spec', 10, 20), split, words]);
const overlaid = eligible(graphics);
assert.deepEqual(shape(overlaid), [
  [0, 10, 'a'], [10, 30, 'a+spec'], [30, 40, 'a'], [40, 45, 'a+split'], [45, 50, 'b+split'], [50, 90, 'b'], [90, 100, 'b+words'], [100, 200, 'b'],
]);
assert.deepEqual([overlayAt(overlaid, 1), overlayAt(overlaid, 3), overlayAt(overlaid, 4), overlayAt(overlaid, 6)], [0, 20, 25, 30]);
assert.deepEqual(overlaid.overlayFrames, range(0, 40));
assert.deepEqual(overlaid.overlays.map((item) => [item.id, item.startFrame, item.durationInFrames]), [['spec', 0, 20], ['split', 20, 10], ['words', 30, 10]]);
assert.deepEqual(overlaid.overlays[1], { ...split, track: 'V1', startFrame: 20 }, 'a split piece keeps its window, fade and transform');
assert.deepEqual([overlaid.stills.length, overlaid.audio.length], [0, 2]);
const trimmed = eligible(graphics, { startFrame: 25, endFrameExclusive: 85 });
assert.deepEqual([overlayAt(trimmed, 0), trimmed.overlayFrames], [15, [...range(15, 20), ...range(20, 30)]]);
assert.equal(eligible(timeline([mg('under', 0, 30, { track: 'V1' }), clip('top', 0, 30, { track: 'V2' })])).overlayFrames.length, 0, 'a covered graphic is not drawn');

// Captions off hides the graphics that carry text or colour, and only those.
const titled = [clip('a', 0, 100), mg('title', 0, 10, { props: { title: 'hi' } }), mg('shape', 20, 10)];
assert.equal(eligible(timeline(titled)).overlayFrames.length, 20);
assert.deepEqual(shape(eligible(timeline(titled, { captionsHidden: true }))), [[0, 20, 'a'], [20, 30, 'a+shape'], [30, 100, 'a']]);

// A graphic that needs the picture below it, or makes a sound, cannot be drawn alone.
const over = (extra: Partial<TimelineItem>) => timeline([clip('a', 0, 200), mg('g', 0, 10, extra)]);
eligible(over({ props: { title: 'Video tips' } }));
rejects(/filters its backdrop/, over({ graphic: graphic({ css: '.a { -webkit-backdrop-filter: blur(4px) }' }) }));
rejects(/filters its backdrop/, over({ graphic: graphic({}, { partOverrides: { box: { customCss: { 'backdrop-filter': 'blur(4px)' } } } }) }));
rejects(/blends with/, over({ graphic: graphic({}, { partOverrides: { box: { customCss: { 'mix-blend-mode': 'screen' } } } }) }));
rejects(/filters its backdrop/, over({ graphic: graphic({ html: '<div style="backdrop&#45;filter: blur(4px)">x</div>' }) }));
rejects(/invalid graphic/, over({ graphic: graphic({ html: '<video src="/media/uploads/a.mp4"></video>' }) }));
rejects(/plays media/, over({ props: { html: '<audio src="/media/uploads/a.wav">' } }));
// Legacy template code always needs the browser, however plain it looks; beside a graphic it never runs.
rejects(/runs template code/, over({ graphic: undefined, code: 'const A = () => null' }));
assert.equal(eligible(over({ code: 'const A = () => <Video />' })).segments[0]!.layers.at(-1)!.kind, 'overlay');
rejects(/uses effects/, over({ effects: [{ id: 'x', assetId: 'y' }] }));
rejects(/backdrop/, timeline([clip('a', 0, 200), { ...words, props: { ...words.props, bgEnabled: true } }]));

// Past a quarter of the export, one browser render is the better deal.
const share = (frames: number) => timeline([clip('a', 0, 200), mg('g', 0, frames)]);
eligible(share(50));
rejects(/more than 50 overlay frames are too many for 200/, share(51));
process.env.OPENCHATCUT_FAST_EXPORT_OVERLAY_RATIO = '0.5';
eligible(share(100));
rejects(/too many/, share(101));
process.env.OPENCHATCUT_FAST_EXPORT_OVERLAY_RATIO = '0';
rejects(/too many/, share(1));
delete process.env.OPENCHATCUT_FAST_EXPORT_OVERLAY_RATIO;

// An overlay may only be re-timed to a whole multiple of its rate.
rejects(/non-integer FPS retime from 30 to 24/, share(10), { fps: 24 });
rejects(/non-integer FPS retime from 24 to 30/, { ...share(10), fps: 24 }, { fps: 30 });

// Re-timing and chunk boundaries keep an overlay on the frame a full render would show.
for (const fps of [30, 60]) {
  const plan = eligible(timeline([clip('a', 0, 1500), mg('g', 590, 20)]), { fps });
  const pieces = chunkSegments(plan).flatMap((chunk) => chunk.segments).filter((segment) => segment.layers.at(-1)!.kind === 'overlay');
  assert.equal(pieces.length, 2, 'the 20 second chunk boundary cuts the overlay');
  for (const { startFrame, layers } of pieces) {
    const layer = layers.at(-1)!;
    assert.ok(layer.kind === 'overlay' && Math.abs(layer.sourceStartFrame - (startFrame * 30 / fps - 590)) < 1e-6);
  }
}

// Chunks tile the output exactly, whatever the rate conversion, and keep source time continuous.
for (const fps of [24, 30, 60]) {
  const plan = eligible(timeline([clip('a', 0, 1501), ...Array.from({ length: 40 }, (_, index) => clip(`s${index}`, 1501 + index, 1))]), { fps });
  let next = 0;
  for (const chunk of chunkSegments(plan)) {
    assert.equal(chunk.startFrame, next);
    for (const segment of chunk.segments) {
      assert.equal(segment.startFrame, next);
      next += segment.frames;
      const layer = segment.layers[0]!;
      if (layer.kind === 'video' && layer.itemId === 'a') assert.ok(Math.abs(layer.sourceSeconds - segment.startFrame / fps) < 1e-9);
    }
    assert.ok(chunk.segments.reduce((sum, segment) => sum + segment.layers.length, 0) <= 12);
  }
  assert.equal(next, Math.ceil(1541 * fps / 30));
}

// The app's resolver follows upload names and export-reference junctions, and nothing outside them.
const directory = await mkdtemp(join(tmpdir(), 'openchatcut-fast-plan-'));
try {
  const media = join(directory, 'media');
  const external = join(directory, 'external');
  await Promise.all([mkdir(join(media, 'export-references'), { recursive: true }), mkdir(external)]);
  await Promise.all([writeFile(join(external, 'my clip.mp4'), 'x'), writeFile(join(directory, 'secret.mp4'), 'x')]);
  await symlink(external, join(media, 'export-references', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  seedKeystore({ MEDIA_DIR: media });
  assert.ok(resolveLocalSource('/media/uploads/export-references/link/my%20clip.mp4')?.endsWith('my clip.mp4'));
  assert.equal(resolveLocalSource('/media/uploads/export-references/link/missing.mp4'), null);
  assert.equal(resolveLocalSource('/media/uploads/export-references/../../secret.mp4'), null);
  assert.equal(resolveLocalSource('https://example.com/a.mp4'), null);
} finally {
  await rm(directory, { recursive: true, force: true });
}

console.log('export-ffmpeg-plan.verify: whitelist, segments, overlays, geometry parity, chunks and source resolution OK');
