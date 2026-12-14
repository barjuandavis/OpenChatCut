import assert from 'node:assert/strict';
import { prepareRenderInputProps } from './render-props.mjs';

const bigTranscript = Array.from({ length: 200 }, (_, i) => ({
  id: `w${i}`,
  text: `word${i}`,
  start: i * 250,
  end: i * 250 + 200,
}));

// 1. Flat timeline without captions: strips video transcripts/variants, omits project,
//    carries slimmed assets onto state.assets, preserves audio transcripts & media URLs.
{
  const state = {
    id: 'tl-main',
    fps: 30,
    width: 1920,
    height: 1080,
    items: [
      {
        id: 'v1',
        kind: 'video',
        name: 'clip.mp4',
        src: '/media/uploads/clip.mp4',
        normalizedAudioSrc: '/media/uploads/clip.m4a',
        startFrame: 0,
        durationInFrames: 300,
        transcript: bigTranscript,
        variants: [{ id: 'var1', languageCode: 'es', words: bigTranscript }],
        silenceFrames: [[0, 10]],
        deletedWordIdx: [0],
      },
      {
        id: 'a1',
        kind: 'audio',
        name: 'voice.wav',
        src: '/media/uploads/voice.wav',
        startFrame: 0,
        durationInFrames: 300,
        transcript: bigTranscript,
        deletedWordIdx: [1],
      },
    ],
  };
  const project = {
    activeTimelineId: 'tl-main',
    assets: [
      {
        id: 'asset-1',
        name: 'clip.mp4',
        src: '/media/uploads/clip.mp4',
        durationInFrames: 600,
        transcript: bigTranscript,
        thumbnails: ['data:image/jpeg;base64,AAAA'],
      },
    ],
    timelines: [
      state,
      { id: 'tl-other', fps: 30, width: 1920, height: 1080, items: [{ id: 'x', kind: 'video', transcript: bigTranscript }] },
    ],
  };

  const prepared = prepareRenderInputProps({
    state,
    project,
    timelineId: 'tl-main',
    serverVideoDecoder: 'offthread',
  });

  assert.equal('project' in prepared, false, 'project is omitted when there are no sequence items');
  assert.equal(prepared.serverVideoDecoder, 'offthread');
  assert.equal(prepared.timelineId, 'tl-main');

  const v1 = prepared.state.items[0];
  assert.equal(v1.src, '/media/uploads/clip.mp4');
  assert.equal(v1.normalizedAudioSrc, '/media/uploads/clip.m4a');
  assert.equal('transcript' in v1, false, 'video transcript stripped when no captions are enabled');
  assert.equal('variants' in v1, false, 'video variants stripped');
  assert.equal('silenceFrames' in v1, false, 'silenceFrames stripped');
  assert.equal('deletedWordIdx' in v1, false, 'deletedWordIdx stripped');

  const a1 = prepared.state.items[1];
  assert.equal(a1.transcript.length, 200, 'audio operational transcript preserved');
  assert.deepEqual(a1.deletedWordIdx, [1], 'audio deletedWordIdx preserved');

  assert.deepEqual(prepared.state.assets, [
    { id: 'asset-1', src: '/media/uploads/clip.mp4', name: 'clip.mp4', durationInFrames: 600 },
  ], 'assets slimmed to render-only fields');

  // Original input must not be mutated.
  assert.equal(state.items[0].transcript.length, 200, 'input state is not mutated');
}

// 2. Enabled caption track referencing a specific video item keeps that item's transcript
//    and strips unreferenced video items.
{
  const state = {
    id: 'tl-cap',
    fps: 30,
    width: 1920,
    height: 1080,
    tracks: {
      C1: {
        kind: 'caption',
        captions: {
          enabled: true,
          sourceEntries: [{ id: 'e1', itemId: 'v-captioned', visible: true }],
        },
      },
    },
    items: [
      { id: 'v-captioned', kind: 'video', src: '/media/a.mp4', transcript: bigTranscript, variants: [{ id: 'v' }] },
      { id: 'v-plain', kind: 'video', src: '/media/b.mp4', transcript: bigTranscript },
    ],
  };

  const prepared = prepareRenderInputProps({ state, timelineId: 'tl-cap' });
  assert.equal(prepared.state.items[0].transcript.length, 200, 'caption-referenced video keeps transcript');
  assert.equal(prepared.state.items[0].variants.length, 1, 'caption-referenced video keeps variants');
  assert.equal('transcript' in prepared.state.items[1], false, 'unreferenced video loses transcript');
}

// 3. Enabled caption track with sourceMode: 'timeline' keeps transcripts on all items.
{
  const state = {
    id: 'tl-merged',
    fps: 30,
    width: 1920,
    height: 1080,
    captions: { enabled: true, sourceMode: 'timeline' },
    items: [
      { id: 'v1', kind: 'video', src: '/media/a.mp4', transcript: bigTranscript },
      { id: 'v2', kind: 'video', src: '/media/b.mp4', transcript: bigTranscript },
    ],
  };
  const prepared = prepareRenderInputProps({ state, timelineId: 'tl-merged' });
  assert.equal(prepared.state.items[0].transcript.length, 200);
  assert.equal(prepared.state.items[1].transcript.length, 200);
}

// 4. Nested sequence timeline: keeps project with ONLY active + transitively reachable
//    timelines, and slims transcripts & assets across all kept timelines.
{
  const nestedLeaf = {
    id: 'tl-leaf',
    fps: 30,
    width: 1920,
    height: 1080,
    items: [{ id: 'leaf-v', kind: 'video', src: '/media/leaf.mp4', transcript: bigTranscript }],
  };
  const nestedMid = {
    id: 'tl-mid',
    fps: 30,
    width: 1920,
    height: 1080,
    items: [{ id: 'seq-leaf', kind: 'sequence', timelineId: 'tl-leaf', startFrame: 0, durationInFrames: 60 }],
  };
  const unused = {
    id: 'tl-unused',
    fps: 30,
    width: 1920,
    height: 1080,
    items: [{ id: 'unused-v', kind: 'video', src: '/media/u.mp4', transcript: bigTranscript }],
  };
  const root = {
    id: 'tl-root',
    fps: 30,
    width: 1920,
    height: 1080,
    items: [{ id: 'seq-mid', kind: 'sequence', timelineId: 'tl-mid', startFrame: 0, durationInFrames: 60 }],
  };
  const project = {
    activeTimelineId: 'tl-root',
    assets: [{ id: 'a1', src: '/media/leaf.mp4', durationInFrames: 90, transcript: bigTranscript }],
    timelines: [root, nestedMid, nestedLeaf, unused],
  };

  const prepared = prepareRenderInputProps({ state: root, project, timelineId: 'tl-root' });
  assert.ok(prepared.project, 'project retained for nested sequences');
  assert.deepEqual(
    prepared.project.timelines.map((t) => t.id),
    ['tl-root', 'tl-mid', 'tl-leaf'],
    'only active and transitively reachable timelines retained',
  );
  const keptLeaf = prepared.project.timelines.find((t) => t.id === 'tl-leaf');
  assert.equal('transcript' in keptLeaf.items[0], false, 'nested timeline video transcript stripped');
  assert.deepEqual(prepared.project.assets, [
    { id: 'a1', src: '/media/leaf.mp4', durationInFrames: 90 },
  ], 'project assets slimmed');
}

console.log('remotion render-props verification passed');
