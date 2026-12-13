import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./ClipFx.tsx', import.meta.url), 'utf8');

assert.doesNotMatch(
  source,
  /import \{[^}]*\bVideo\b[^}]*\} from 'remotion'/,
  'effect preview must not reintroduce the HTML video decoder path',
);
assert.match(
  source,
  /<MediaVideo[\s\S]*onVideoFrame=\{onVideoFrame\}/,
  'effect preview must receive decoded frames from @remotion/media',
);
assert.doesNotMatch(
  source,
  /setRenderedKey\(renderKey\)/,
  'effect playback must not schedule a second React render for every decoded frame',
);
assert.match(
  source,
  /const onVideoFrame = useCallback\([\s\S]*?\[staging\],?\s*\);/,
  'onVideoFrame must keep a stable callback identity across frames',
);
assert.match(
  source,
  /!isRendering && hasRenderedRef\.current/,
  'ClipFx must not emit transient media-loading fallback after rendering in Player mode',
);
assert.match(
  source,
  /STALL_FALLBACK_MS/,
  'ClipFx must restore fallback reporting after a prolonged Player stall',
);
assert.match(
  source,
  /prevSourceKeyRef\.current === sourceKey[\s\S]*?hasRenderedRef\.current = false/,
  'ClipFx must reset hasRenderedRef when the input media source changes',
);
assert.match(
  source,
  /createGlRuntime\(canvas,\s*\{\s*preserveDrawingBuffer:\s*isRendering\s*\}\)/,
  'ClipFx must disable preserveDrawingBuffer in live preview',
);

const transitionSource = await readFile(new URL('./GlTransition.tsx', import.meta.url), 'utf8');
assert.match(
  transitionSource,
  /!rendering && hasRenderedFrameRef\.current/,
  'GlTransition must not emit transient media-loading fallback after rendering in Player mode',
);
assert.match(
  transitionSource,
  /STALL_FALLBACK_MS/,
  'GlTransition must restore fallback reporting after a prolonged Player stall',
);
assert.match(
  transitionSource,
  /prevSourceKeyRef\.current === sourceKey[\s\S]*?hasRenderedFrameRef\.current = false/,
  'GlTransition must reset hasRenderedFrameRef when transition input sources change',
);
assert.match(
  transitionSource,
  /createGlRuntime\(canvas,\s*\{\s*preserveDrawingBuffer:\s*rendering\s*\}\)/,
  'GlTransition must disable preserveDrawingBuffer in live preview',
);

const runtimeSource = await readFile(new URL('./runtime.ts', import.meta.url), 'utf8');
assert.equal(
  (runtimeSource.match(/gl\.getUniformLocation\(/g) ?? []).length,
  1,
  'runtime must cache uniform locations through a single lookup helper',
);
assert.equal(
  (runtimeSource.match(/gl\.getAttribLocation\(/g) ?? []).length,
  2,
  'runtime must cache a_position and a_texCoord once at program link time',
);
assert.match(
  runtimeSource,
  /options\?: CreateGlRuntimeOptions/,
  'runtime must expose an explicit preserveDrawingBuffer option',
);

console.log('clipFxPreview.verify: GL preview uses the shared @remotion/media decoder path and playback guards');
