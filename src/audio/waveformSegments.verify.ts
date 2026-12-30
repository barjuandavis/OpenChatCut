// The waveform drawn on a clip must show the source audio that AudioClip plays there.
// Peaks encode their own source frame, so each drawn column can be read back as a frame
// and compared with the spans the real AudioClip mounts.
// npx tsx src/audio/waveformSegments.verify.ts
import assert from 'node:assert/strict';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClipMediaLayers } from '../components/timeline/ClipMediaLayers';
import { reduce } from '../editor/reduce';
import { AudioClip } from '../editor/TimelineMediaLayer';
import type { TimelineItem, TimelineState } from '../editor/types';
import { useClipPreview } from '../media/clipPreview';
import type { TranscriptWord } from '../transcript/types';
import { playedWaveformSegments } from './waveformSegments';

const fps = 30;
const px = 2; // one waveform column per timeline frame
const height = 20_001;
const sourceFrames = 300;
const src = '/media/uploads/waveform-segments.wav';
// 10 words, one per second, 900 ms long: wN starts at source frame N*30.
const words: TranscriptWord[] = Array.from({ length: 10 }, (_, i) => ({ text: `w${i}`, start: i * 1000, end: i * 1000 + 900 }));
const clip = (over: Partial<TimelineItem> = {}): TimelineItem => ({
  id: 'a', track: 'A1', startFrame: 40, durationInFrames: 297, kind: 'audio', name: 'a', src, transcript: words, ...over,
});
const stateOf = (item: TimelineItem): TimelineState => ({
  fps, width: 1920, height: 1080, selectedId: null,
  trackOrder: ['V1', 'A1'], tracks: { V1: { kind: 'video' }, A1: { kind: 'audio' } }, items: [item],
});
const byId = (state: TimelineState, id: string) => state.items.find((item) => item.id === id)!;

// Load the preview through the real hook. The probe renders nothing, so a stub container is enough.
const noop = () => undefined;
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop };
Object.assign(globalThis, {
  React, // plain `tsx` compiles JSX to React.createElement
  IS_REACT_ACT_ENVIRONMENT: true, window: globalThis, document: doc, HTMLIFrameElement: class {},
  fetch: async () => Response.json({
    peaks: Array.from({ length: sourceFrames }, (_, frame) => (frame + 1) / 1000),
    peaksPerSecond: fps, durationMs: (sourceFrames / fps) * 1000,
  }),
});
const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', ownerDocument: doc, addEventListener: noop, removeEventListener: noop };
const Probe = () => { useClipPreview(src, 'audio'); return null; };
await React.act(async () => { createRoot(container as unknown as HTMLElement).render(React.createElement(Probe)); });

type Window = { startFrame: number; endFrame: number };
const layerProps = (item: TimelineItem, visibleWindow: Window = { startFrame: 0, endFrame: 10_000 }, sourceDurationInFrames?: number) => ({
  item, px, fps, height, visibleWindow, clipStartFrame: item.startFrame, durationInFrames: item.durationInFrames,
  srcInFrame: item.srcInFrame ?? 0, playbackRate: item.playbackRate ?? 1, sourceDurationInFrames,
});

/** Timeline frame -> source frame, read from the rendered SVG. */
function drawn(item: TimelineItem, visibleWindow?: Window, poolFrames?: number): Map<number, number> {
  const html = renderToStaticMarkup(React.createElement(ClipMediaLayers, layerProps(item, visibleWindow, poolFrames)));
  const left = Number(/left:([\d.]+)/.exec(html)?.[1] ?? 0);
  const frames = new Map<number, number>();
  for (const [, x, top, bottom] of html.matchAll(/M([\d.]+) ([\d.]+)V([\d.]+)/g)) {
    frames.set(item.startFrame + Math.floor((left + Number(x)) / px), Math.round((Number(bottom) - Number(top)) / 20) - 1);
  }
  return frames;
}

/** Timeline frame -> source frame, read from the elements the real AudioClip returns. */
function played(item: TimelineItem, poolFrames?: number): Map<number, number> {
  type Node = { props: { from?: number; durationInFrames: number; children: Node | Node[]; trimBefore: number; playbackRate?: number } };
  const root = AudioClip({
    item, fps, muted: false, gainAt: () => 1, premountFor: 0, browserRenderer: false, sourceDurationInFrames: poolFrames,
  }) as unknown as Node;
  const sequences = root.props.from === undefined ? root.props.children as Node[] : [root];
  const frames = new Map<number, number>();
  for (const { props } of sequences) {
    const media = (props.children as Node).props;
    for (let f = 0; f < props.durationInFrames; f += 1) frames.set(props.from! + f, media.trimBefore + f * (media.playbackRate ?? 1));
  }
  return frames;
}

function assertDrawnAsPlayed(item: TimelineItem, label: string, window?: Window, poolFrames?: number): void {
  const expected = [...played(item, poolFrames)].filter(([frame]) => !window || (frame >= window.startFrame && frame < window.endFrame));
  const actual = drawn(item, window, poolFrames);
  assert.ok(expected.length > 0, `${label}: something plays`);
  assert.deepEqual([...actual.keys()], expected.map(([frame]) => frame), `${label}: drawn where it plays`);
  for (const [frame, source] of expected) {
    // A column edge may round into the neighbouring peak.
    assert.ok(Math.abs(actual.get(frame)! - source) <= 1, `${label}: frame ${frame} plays ${source}, drawn ${actual.get(frame)}`);
  }
}
const spans = (item: TimelineItem) =>
  playedWaveformSegments(item, fps, sourceFrames)?.map((s) => `${s.srcStartFrame}-${s.srcEndFrame}`).join(' ') ?? null;

const deleted = byId(reduce(stateOf(clip()), { type: 'deleteWords', id: 'a', idxs: [2, 3] }), 'a');
assert.equal(spans(deleted), '0-57 120-297', 'deleted words are not in the waveform');
assertDrawnAsPlayed(deleted, 'word deletion');
assertDrawnAsPlayed(deleted, 'scrolled into a segment', { startFrame: 60, endFrame: 130 });

const split = reduce(stateOf(deleted), { type: 'split', id: 'a', atFrame: 80, newId: 'b' });
assert.deepEqual([spans(byId(split, 'a')), spans(byId(split, 'b'))].map((s) => typeof s), ['string', 'string']);
assertDrawnAsPlayed(byId(split, 'a'), 'split, left half');
assertDrawnAsPlayed(byId(split, 'b'), 'split, right half');

const trimmed = { ...deleted, startFrame: 70, srcInFrame: 30, durationInFrames: 100 };
assert.equal(spans(trimmed), '30-57 120-193', 'trims count in the edited stream');
assertDrawnAsPlayed(trimmed, 'trim');

const capped = byId(reduce(stateOf(clip()), { type: 'cleanScript', id: 'a', silenceFrames: 1, removeFillers: false }), 'a');
assert.ok(playedWaveformSegments(capped, fps, sourceFrames)!.length > 1, 'capped pauses cut the clip up');
assertDrawnAsPlayed(capped, 'capped pauses');
assertDrawnAsPlayed(clip({ transcriptPlayOrder: [5, 6, 7, 8, 9, 0, 1, 2, 3, 4], durationInFrames: 294 }), 'moved blocks');

// The pool's length decides what plays, even where the media's own metadata (300 frames here) disagrees.
assert.equal(drawn(deleted, undefined, 100).size, 57, 'a shorter pool length drops the segment past it');
assertDrawnAsPlayed(deleted, 'pool shorter than the container', undefined, 100);
const lateWord = clip({ durationInFrames: 60, deletedWordIdx: [0], transcript: [words[0], { text: 'late', start: 11_000, end: 11_900 }] });
assert.equal(playedWaveformSegments(lateWord, fps, sourceFrames), null, 'by the container length nothing is left');
assert.equal(playedWaveformSegments(lateWord, fps, 400)?.length, 1, 'by the pool length the late word plays');

// When pool duration is absent, both AudioClip and ClipMediaLayers pass undefined (no container clamp).
assert.equal(played(lateWord, undefined).size, 27, 'with undefined pool length AudioClip plays the late word');
assert.equal(playedWaveformSegments(lateWord, fps, undefined)?.length, 1, 'with undefined pool length waveform keeps the late word');

// Clips that play straight through keep the linear waveform, speed included.
for (const [label, plain] of [
  ['no transcript', clip({ transcript: undefined, srcInFrame: 20, durationInFrames: 100 })],
  ['continuous audio', clip({ continuousAudio: true, srcInFrame: 20, durationInFrames: 100 })],
  ['hallucinated word', clip({ transcript: [{ text: 'Music', start: 24_420, end: 24_440 }] })],
] as const) {
  assert.equal(spans(plain), null, label);
  assertDrawnAsPlayed(plain, label);
}
assert.equal(playedWaveformSegments(clip({ kind: 'video' }), fps), null, 'video plays its media');

// An edit can keep the clip's length: the memo must still let it through.
const { compare } = ClipMediaLayers as unknown as { compare: (a: object, b: object) => boolean };
const base = clip();
assert.equal(compare(layerProps(base), layerProps({ ...base, name: 'renamed' })), true, 'unrelated edits do not redraw');
for (const edit of [
  { transcript: [...words] }, { transcriptStale: true }, { deletedWordIdx: [1] }, { silenceFrames: 3 }, { gapCapsMs: { 1: 0 } },
  { transcriptPlayOrder: [1, 0] }, { cutPadFrames: 4 }, { continuousAudio: true },
] as Array<Partial<TimelineItem>>) {
  assert.equal(compare(layerProps(base), layerProps({ ...base, ...edit })), false, `${Object.keys(edit)[0]} redraws the waveform`);
}
assert.equal(compare(layerProps(base), layerProps(base, undefined, 100)), false, 'a new pool length redraws the waveform');

console.log('waveformSegments.verify: the drawn waveform is the audio that plays');
