// Runs the renderer in the headless Chromium that exports use, because shadow DOM, transform
// composition and font loading only exist there. Then checks the editor data model in Node.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, type HeadlessBrowser } from '@remotion/renderer';
import { build } from 'esbuild';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';
import { historyReduce, projectReduce } from '../editor/reduce';
import { buildCommands } from '../editor/storeCommandBuilder';
import { graphicFontsOf, timelineReadinessKey } from '../editor/timelineReadinessKey';
import type { MediaAsset, ProjectDoc, TimelineItem, TimelineState } from '../editor/types';
import { browserTimelineBlocker, GRAPHIC_WEB_RENDERER_BLOCKER } from '../export/browserExport';
import { motionGraphicRenderKey } from '../export/motionGraphicRefs';
import { collectReferencedFontFaces, collectReferencedFonts } from '../fonts/projectFonts';
import { runProjectMigrations } from '../persist/migrations';
import { dedupeAssets } from '../persist/migrations/normalize';
import { compileGraphicTimeline } from './evaluator';
import { effectiveTrack, trackDurationMs } from './overridePatch';
import { scopedFontFamilies, scopeFontCss } from './renderer';
import { normalizeGraphicInstance } from './structure';
import type { GraphicInstance, GraphicSpec } from './types';
import { validateGraphicInstance } from './validate';

const spec: GraphicSpec = {
  version: 1,
  html: '<div class="card" data-part="card"><h1 data-part="title" data-bind="title">Hi</h1>'
    + '<p data-part="note">two  words</p><p data-part="tag" data-bind="showTag">tag</p>'
    + '<div data-part="still" class="still">s</div></div>'
    + '<svg viewBox="0 0 100 100" width="100" height="100"><path data-part="line" d="M0 0H100" stroke="red" stroke-dasharray="100"></path>'
    + '<text data-part="label" x="0" y="50">ab cd</text></svg>',
  css: '.card { color: var(--accent); width: 200px; height: 100px } .still { transform: scale(2) } h1 { margin: 0; font-size: var(--size) }',
  fonts: [{ family: 'Probe Face', src: '/probe.woff2' }],
  propSchema: {
    title: { type: 'text' }, accent: { type: 'color', cssVar: '--accent' },
    size: { type: 'number', cssVar: '--size', unit: 'px' }, face: { type: 'font', cssVar: '--face' }, showTag: { type: 'boolean' },
  },
  props: { title: 'Hello big world', accent: 'rgb(1, 2, 3)', size: 40, face: 'Anton', showTag: true },
  animations: [
    { id: 'card-in', target: 'card', at: 0, duration: 1000, props: { x: [0, 100], opacity: [0, 1] } },
    { id: 'title-in', target: 'title', split: 'char', stagger: 100, at: 0, duration: 200, props: { opacity: [0, 1], y: [20, 0] } },
    { id: 'note-in', target: 'note', split: 'word', at: 0, duration: 100, props: { y: [10, 0] } },
    { id: 'still-in', target: 'still', at: 0, duration: 100, props: { opacity: [0, 1] } },
    { id: 'draw', target: 'line', at: 0, duration: 1000, props: { strokeDashoffset: [100, 0] } },
    { id: 'label-in', target: 'label', at: 0, duration: 1000, props: { x: [0, 10] } },
  ],
};
const overrides: Partial<GraphicInstance> = {
  propOverrides: { title: 'New <b>title</b>', accent: 'rgb(9, 8, 7)', showTag: false },
  partOverrides: {
    card: { translate: '10px 20px', rotate: '90deg', scale: '2', opacity: 0.5, borderRadius: '7px', customCss: { 'mix-blend-mode': 'screen' } },
    title: { opacity: 0.5, fontFamily: 'Press Start 2P' },
  },
};
assert.equal(validateGraphicInstance({ definition: spec, ...overrides }).ok, true, 'the fixture is a valid graphic');

// ── Chromium ───────────────────────────────────────────────────────────────

/** Serialized into the page, so it may only use its arguments and browser globals. */
async function probe(renderer: typeof import('./renderer'), definition: GraphicSpec, patch: Partial<GraphicInstance>) {
  const { mountGraphic, loadGraphicFonts, scopedFontFamilies: scopedNames } = renderer;
  const newHost = (): HTMLElement => {
    const box = document.createElement('div');
    // Hostile page styles that must not leak into the graphic.
    box.style.cssText = 'position:relative;width:400px;height:300px;color:lime;letter-spacing:9px';
    const host = document.createElement('div');
    box.append(host);
    document.body.append(box);
    return host;
  };
  const host = newHost();
  const graphic = mountGraphic(host, { definition });
  const shadow = host.shadowRoot!;
  const part = (id: string): HTMLElement => shadow.querySelector<HTMLElement>(`[data-part="${id}"]`)!;
  const html = (): string => shadow.innerHTML;

  graphic.renderAt(500);
  const title = Array.from(part('title').querySelectorAll<HTMLElement>('span span'));
  const authored = {
    transform: part('card').style.transform, opacity: part('card').style.opacity,
    color: getComputedStyle(part('card')).color, spacing: getComputedStyle(part('card')).letterSpacing,
    size: getComputedStyle(part('title')).fontSize, face: getComputedStyle(part('card')).getPropertyValue('--face'),
    units: title.length, text: part('title').textContent, lastUnitOpacity: title.at(-1)!.style.opacity,
    firstUnitOpacity: title[0].style.opacity, titleOpacity: part('title').style.opacity,
    words: part('note').childElementCount, noteText: part('note').textContent,
    dash: getComputedStyle(part('line')).strokeDashoffset,
    stillTransform: getComputedStyle(part('still')).transform,
    svgShift: getComputedStyle(part('label')).transform,
  };
  const at500 = html();

  // Same frame reached by another path, and by a cold mount.
  graphic.renderAt(900);
  graphic.renderAt(0);
  graphic.renderAt(500);
  const seekIsPure = html() === at500;
  const cold = newHost();
  mountGraphic(cold, { definition }).renderAt(500);
  const coldIsPure = cold.shadowRoot!.innerHTML === at500;

  const card = part('card');
  graphic.update({ definition, ...patch });
  graphic.renderAt(1000);
  const style = getComputedStyle(card);
  const edited = {
    sameNode: part('card') === card, translate: style.translate, rotate: style.rotate, scale: style.scale,
    transform: style.transform, opacity: style.opacity, radius: style.borderRadius, blend: style.mixBlendMode, color: style.color,
    box: card.getBoundingClientRect().toJSON(), hostBox: host.getBoundingClientRect().toJSON(),
    text: part('title').textContent, markup: part('title').querySelector('b') !== null,
    titleOpacity: getComputedStyle(part('title')).opacity,
    unitOpacity: getComputedStyle(part('title').querySelector('span span')!).opacity,
    family: getComputedStyle(part('title')).fontFamily, tag: getComputedStyle(part('tag')).display,
  };
  graphic.update({ definition });
  graphic.renderAt(500);
  const resetRestores = html() === at500;

  // Mounting again on the same host is what an export does for every frame.
  const again = mountGraphic(host, { definition });
  again.renderAt(500);
  const remountIsPure = html() === at500;

  const noTracks = Object.fromEntries(definition.animations.map(({ id }) => [id, { disabled: true }]));
  again.update({ definition, trackOverrides: noTracks });
  again.renderAt(0);
  const disabled = { transform: part('card').style.transform, opacity: part('card').style.opacity, spans: shadow.querySelectorAll('span').length };

  // Unvalidated input: nothing executable or remote may reach the DOM.
  const hostile = newHost();
  mountGraphic(hostile, {
    definition: {
      ...definition,
      html: '<div data-part="card" onclick="window.pwned=1">x<img src=x onerror="window.pwned=1"><script>window.pwned=1</script></div>',
      css: '@import url(//evil.test/a.css); .a { background: url(https://evil.test/a.png) }',
      animations: [],
    },
    partOverrides: { card: { background: 'url(https://evil.test/b.png)', customCss: { background: 'url(//evil.test)', transform: 'scale(9)' } } },
  }).renderAt(0);

  const fonts = [{ family: 'Probe Face', src: '/probe.woff2' }];
  const facesBefore = document.fonts.size;
  await Promise.all([loadGraphicFonts(fonts), loadGraphicFonts(fonts)]);
  await loadGraphicFonts(fonts);
  const addedFaces = document.fonts.size - facesBefore;
  const missing = [{ family: 'Missing Face', src: '/missing.woff2' }];
  const missingError = await loadGraphicFonts(missing).then(() => null, (error: Error) => error.message);

  // Two graphics give one family name different files. Every place that can name a family must follow its own.
  const declare = async (src: string) => {
    const own = [{ family: 'Shared', src }, { family: 'Shared', src, weight: '700' }];
    await loadGraphicFonts(own);
    const box = newHost();
    mountGraphic(box, {
      definition: {
        ...definition, fonts: own, animations: [], propSchema: { face: { type: 'font', cssVar: '--face' } }, props: { face: 'Shared' },
        html: ['css', 'short', 'prop', 'part', 'indirect'].map((id) => `<p><span data-part="${id}" class="${id}">Hamburg</span></p>`).join('')
          + '<p><span data-part="inline" style="font-family: \'Shared\'">Hamburg</span></p>',
        css: '[data-part] { font-size: 40px } .css { font-family: Shared, serif } .short { font: 40px "Shared" } .prop { font-family: var(--face) }'
          + ' .card { --own: shared } .indirect { --own: "Shared"; font-family: var(--own) }',
      },
      partOverrides: { part: { fontFamily: 'Shared' } },
    }).renderAt(0);
    const spans = Array.from(box.shadowRoot!.querySelectorAll('span'));
    return {
      name: scopedNames(own).get('shared')!, widths: spans.map((span) => Math.round(span.getBoundingClientRect().width)),
      families: spans.map((span) => getComputedStyle(span).fontFamily),
      faces: Array.from(document.fonts).filter((face) => face.family.includes(scopedNames(own).get('shared')!)).map((face) => `${face.weight} ${face.status}`),
    };
  };
  const shared = [await declare('/shared-a.woff2'), await declare('/shared-b.woff2')];
  const damagedError = (() => {
    try {
      mountGraphic(newHost(), { definition: { ...definition, html: '' } });
      return null;
    } catch (error) { return (error as Error).message; }
  })();
  return {
    shared, damagedError,
    authored, seekIsPure, coldIsPure, edited, resetRestores, remountIsPure, disabled,
    hostile: hostile.shadowRoot!.innerHTML, pwned: 'pwned' in window,
    addedFaces, fontReady: document.fonts.check(`16px "${scopedNames(fonts).get('probe face')}"`), missingError,
  };
}

const directory = fileURLToPath(new URL('.', import.meta.url));
const bundle = await build({
  entryPoints: [join(directory, 'renderer.ts')], bundle: true, write: false, format: 'iife', globalName: 'graphicRenderer', logLevel: 'error',
});
const script = bundle.outputFiles[0].text;
const fontDirectory = join(directory, '../../assets/fonts/noto-sans-sc');
const fontFile = join(fontDirectory, readdirSync(fontDirectory, { recursive: true, encoding: 'utf8' }).find((name) => name.endsWith('.woff2'))!);
const sharedFonts: Record<string, string> = {
  '/shared-a.woff2': 'douyin-meihaoti/DouyinMeihaoti-Bold.woff2', '/shared-b.woff2': 'huxiaobo-nanshenti/HuxiaoboNanshenti-Regular.woff2',
};
const server = createServer((request, response) => {
  if (request.url === '/') response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><body></body>');
  else if (request.url === '/renderer.js') response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
  else if (request.url === '/probe.woff2') response.writeHead(200, { 'Content-Type': 'font/woff2' }).end(readFileSync(fontFile));
  else if (request.url && Object.hasOwn(sharedFonts, request.url)) response.writeHead(200, { 'Content-Type': 'font/woff2' }).end(readFileSync(join(directory, '../../assets/fonts', sharedFonts[request.url])));
  else response.writeHead(404).end();
});
await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const address = server.address();
assert.ok(address && typeof address !== 'string');

let browser: HeadlessBrowser | undefined;
let seen: Awaited<ReturnType<typeof probe>>;
try {
  browser = await openBrowser('chrome', { logLevel: 'error' });
  const page = await browser.newPage({
    context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined,
  });
  await page.goto({ url: `http://127.0.0.1:${address.port}/`, timeout: 30_000 });
  const evaluate = page.evaluate.bind(page) as unknown as <T>(source: string) => Promise<T>;
  seen = await evaluate(`(async () => {
    const __name = (value) => value; // tsx wraps named functions in this helper.
    await new Promise((resolve, reject) => {
      const script = Object.assign(document.createElement('script'), { src: '/renderer.js', onload: resolve, onerror: reject });
      document.head.append(script);
    });
    return (${probe.toString()})(graphicRenderer, ${JSON.stringify(spec)}, ${JSON.stringify(overrides)});
  })()`);
} finally {
  await browser?.close({ silent: true });
  server.close();
}

const { authored, edited } = seen;
assert.equal(authored.transform, 'translate3d(50px, 0px, 0px) rotate(0deg) scale(1)');
assert.equal(authored.opacity, '0.5');
assert.equal(authored.color, 'rgb(1, 2, 3)', 'a color prop reaches the CSS through its variable');
assert.equal(authored.size, '40px', 'a number prop carries its unit');
assert.equal(authored.face, '"Anton", sans-serif');
assert.equal(authored.spacing, 'normal', 'page styles do not inherit into the graphic');
assert.equal(authored.units, 13, 'one unit per character, none for spaces');
assert.equal(authored.text, 'Hello big world', 'splitting keeps the text and its spaces');
assert.equal(authored.firstUnitOpacity, '1');
assert.equal(authored.lastUnitOpacity, '0', 'stagger delays later units');
assert.equal(authored.titleOpacity, '', 'a split parent never receives the animated opacity');
assert.deepEqual([authored.words, authored.noteText], [2, 'two  words']);
assert.equal(authored.dash, '50px');
assert.equal(authored.stillTransform, 'matrix(2, 0, 0, 2, 0, 0)', 'an opacity track leaves an authored transform alone');
assert.equal(authored.svgShift, 'matrix(1, 0, 0, 1, 5, 0)', 'SVG text can be moved as a whole');

assert.ok(seen.seekIsPure, 'seeking back paints the identical frame');
assert.ok(seen.coldIsPure, 'a cold mount paints the identical frame');
assert.ok(seen.remountIsPure, 'the export remount paints the identical frame');
assert.ok(seen.resetRestores, 'clearing overrides restores the authored state');

assert.ok(edited.sameNode, 'an override edit keeps the mounted elements');
assert.deepEqual([edited.translate, edited.rotate, edited.scale], ['10px 20px', '90deg', '2']);
assert.equal(edited.transform, 'matrix(1, 0, 0, 1, 100, 0)', 'the animation keeps its own transform');
// 200x100 card: x=100 is scaled by 2 and turned 90deg into +200 y, after translate(10, 20), around the center (100, 50).
assert.deepEqual(
  [edited.box.x - edited.hostBox.x, edited.box.y - edited.hostBox.y, edited.box.width, edited.box.height].map(Math.round),
  [10, 70, 200, 400], 'human translate, rotate and scale apply before the animated transform',
);
assert.equal(edited.opacity, '0.5', 'static opacity multiplies the animated value once');
assert.deepEqual([edited.titleOpacity, edited.unitOpacity], ['0.5', '1'], 'split children do not repeat the static opacity');
assert.deepEqual([edited.radius, edited.blend, edited.color], ['7px', 'screen', 'rgb(9, 8, 7)']);
assert.deepEqual([edited.text, edited.markup], ['New <b>title</b>', false], 'bound text is never parsed as markup');
assert.match(edited.family, /^"Press Start 2P"/, 'plain family names are quoted');
assert.equal(edited.tag, 'none', 'a false boolean hides its bound element');
assert.deepEqual(seen.disabled, { transform: '', opacity: '', spans: 0 }, 'disabled tracks leave no trace');

assert.equal(seen.pwned, false);
assert.doesNotMatch(seen.hostile, /evil|onclick|onerror|<img|<script|@import|scale\(9\)/);
assert.deepEqual([seen.addedFaces, seen.fontReady], [1, true], 'one face is registered per key and is ready');
assert.match(seen.missingError ?? '', /Missing Face/, 'a font that cannot load is reported');

const [first, second] = seen.shared;
assert.notEqual(first.name, second.name, 'one family name with two files registers two families');
for (const { name, families, widths, faces } of seen.shared) {
  assert.match(name, /^__occ_gf_[\w-]+$/);
  assert.equal(families.length, 6);
  for (const family of families) assert.ok(family.startsWith(`"${name}"`) || family.startsWith(name), family);
  assert.equal(new Set(widths).size, 1, 'every way to name the family paints the same face');
  assert.deepEqual(faces.sort(), ['400 loaded', '700 loaded'], 'the weights of one family stay together');
}
assert.notEqual(first.widths[0], second.widths[0], 'each graphic paints with its own file');
assert.match(seen.damagedError ?? '', /incomplete/);

const inter = scopedFontFamilies([{ family: 'Inter', src: '/a.woff2' }]);
const untouched = '.a { font-family: "Inter Tight", Noto Inter, var(--Inter); color: red }';
assert.equal(scopeFontCss(untouched, inter), untouched, 'only whole family names are renamed');
assert.equal(scopeFontCss('.a { font-family: var(--x, inter), serif }', inter), `.a { font-family: var(--x, "${inter.get('inter')}"), serif }`);

// ── data model ─────────────────────────────────────────────────────────────

const asset: MediaAsset = {
  id: 'graphic', name: 'Card', kind: 'motion-graphic', src: '', durationInFrames: 60, width: 1920, height: 1080,
  graphicSpec: spec, graphicRevision: 'r1',
};
assert.equal(dedupeAssets([JSON.parse(JSON.stringify(asset))]).length, 1, 'a graphic without code survives reloading the project');

const initial: ProjectDoc = {
  version: CURRENT_PROJECT_VERSION, activeTimelineId: 'timeline', assets: [], mediaFolders: [],
  timelines: [{
    id: 'timeline', name: 'test', order: 0, fps: 30, width: 1920, height: 1080, items: [], selectedId: null,
    tracks: { v: { kind: 'video' } }, trackOrder: ['v'],
  }],
};
let history = { past: [] as ProjectDoc[], present: initial, future: [] as ProjectDoc[] };
const commands = buildCommands((action) => { history = historyReduce(history, action); }, () => history.present);
const clip = (): TimelineItem => history.present.timelines[0].items[0];
commands.addAsset(asset);
const id = commands.addMediaItem(history.present.assets[0]);
assert.deepEqual(clip().graphic, { definition: spec, definitionRevision: 'r1' });

const state = () => history.present.timelines[0];
const keyBefore = motionGraphicRenderKey(clip());
commands.updateGraphicInstance(id, { propOverrides: { title: 'Mine', size: 50 } });
commands.updateGraphicInstance(id, { propOverrides: { title: 'Mine' }, partOverrides: { note: { color: 'red' } } });
assert.deepEqual(clip().graphic?.propOverrides, { title: 'Mine' }, 'a present key replaces the whole map');
assert.notEqual(motionGraphicRenderKey(clip()), keyBefore, 'an override invalidates a rendered clip');
commands.undo();
assert.deepEqual(clip().graphic?.propOverrides, { title: 'Mine', size: 50 }, 'override edits are undoable');
commands.redo();

const revisions = [history.present.assets[0].sourceRevision];
const next: GraphicSpec = { ...spec, html: spec.html.replace('<p data-part="note">two  words</p>', ''), animations: spec.animations.filter(({ target }) => target !== 'note') };
for (const graphicSpec of [next, spec, next]) {
  commands.editMediaAsset('graphic', { graphicSpec, graphicRevision: 'r2' });
  revisions.push(history.present.assets[0].sourceRevision);
}
assert.ok(revisions.every((revision, index) => index === 0 || revision !== revisions[index - 1]), 'each revision invalidates derived work');
assert.equal(clip().graphic?.definitionRevision, 'r1', 'revising the asset leaves placed clips alone');

const synced = commands.syncGraphicFromAsset(id);
assert.ok(synced.ok);
assert.deepEqual(synced.dropped.map(({ kind, key }) => `${kind}.${key}`), ['partOverrides.note']);
assert.equal(clip().graphic?.definitionRevision, 'r2');
assert.deepEqual(clip().graphic?.propOverrides, { title: 'Mine' }, 'compatible human overrides survive a sync');
commands.updateGraphicInstance(id, { propOverrides: undefined });
assert.equal('propOverrides' in clip().graphic!, false, 'an undefined key removes the map');

// A cleared map stays cleared after the action has been stored as JSON, as a pending proposal is.
commands.updateGraphicInstance(id, { propOverrides: { title: 'Mine' } });
const beforeClear = history.present;
let stored = '';
buildCommands((action) => { stored = JSON.stringify(action); }, () => beforeClear).updateGraphicInstance(id, { propOverrides: undefined });
assert.equal('propOverrides' in projectReduce(beforeClear, JSON.parse(stored)).timelines[0].items[0].graphic!, false);
commands.updateGraphicInstance(id, { propOverrides: undefined });

commands.toggleTrackFlag('v', 'locked');
const locked = history.present;
commands.updateGraphicInstance(id, { propOverrides: { title: 'No' } });
assert.equal(commands.syncGraphicFromAsset(id).ok, false);
assert.equal(history.present, locked, 'a locked track rejects graphic edits');
assert.equal(projectReduce(locked, { type: 'syncGraphicFromAsset', id: 'gone' }), locked);

assert.equal(browserTimelineBlocker(state()), GRAPHIC_WEB_RENDERER_BLOCKER, 'exports avoid the renderer that skips shadow trees');
assert.match(timelineReadinessKey(state()), /Probe Face\|\/probe\.woff2\|400\|normal/);
const withFamilies = { ...state(), items: [{ ...clip(), graphic: { ...clip().graphic!, partOverrides: { title: { fontFamily: 'Oswald' }, card: { fontFamily: 'Probe Face' } } } }] };
assert.deepEqual(collectReferencedFonts(withFamilies), ['Anton', 'Oswald'], 'catalog fonts load; bundled files are not looked up');

// Damaged project files: the item stays, usable fields survive, and nothing that reads fonts throws.
const sound = clip().graphic!;
assert.equal(normalizeGraphicInstance(sound), sound, 'a sound graphic is not copied');
const springCard = { id: 'card-in', target: 'card', at: 0, ease: { spring: { stiffness: 200, damping: 14 } }, props: { x: [0, 100] } };
const badEases = [{}, [], null, 'bogus', { spring: {} }, { spring: { stiffness: 0, damping: 9 } }, { spring: { stiffness: '9', damping: 9 } }, { spring: { stiffness: 9, damping: null } }];
const damage: Record<string, unknown> = {
  'no css': { ...sound, definition: { ...spec, css: undefined } },
  'bad fonts': { ...sound, definition: { ...spec, fonts: [null, 'x', { family: 'X' }, { family: 'Kept', src: '/kept.woff2' }] } },
  'fonts not a list': { ...sound, definition: { ...spec, fonts: { family: 'X' } } },
  'bad maps': { ...sound, definition: { ...spec, propSchema: { a: null, title: { type: 'text' } }, props: 3, animations: {} } },
  'bad overrides': { ...sound, partOverrides: { title: null, card: { color: 'red' } }, propOverrides: [], trackOverrides: 'x' },
  ...Object.fromEntries(badEases.map((ease) => [`bad ease ${JSON.stringify(ease)}`, { ...sound, trackOverrides: { 'card-in': { ease, at: 50 } } }])),
  'bad authored eases': { ...sound, definition: { ...spec, animations: [...badEases.map((ease, i) => ({ ...spec.animations[0], id: `bad${i}`, ease })), springCard] } },
  'bad timing': {
    ...sound,
    trackOverrides: {
      'card-in': { at: -1, duration: 0, stagger: 'x', disabled: 'yes', props: null, ease: 'outQuad' },
      'title-in': { at: 0, duration: 5, stagger: 0, disabled: true },
    },
  },
  'ease without duration on a spring': { ...sound, definition: { ...spec, animations: [springCard] }, trackOverrides: { 'card-in': { ease: 'outQuad', duration: -5, at: 7 } } },
  'bad prop defs': {
    ...sound,
    definition: {
      ...spec,
      propSchema: {
        ...spec.propSchema,
        pick: { type: 'select', options: [{ label: { bad: 1 }, value: 'a' }, { label: 'B', value: {} }, null, 'c', { label: 'D', value: 'd' }] },
        amount: { type: 'number', label: { bad: 1 }, cssVar: 'amount', unit: {}, min: '0', max: null, step: 2 },
      },
    },
  },
  'unsafe fonts': {
    ...sound,
    definition: {
      ...spec,
      fonts: [
        { family: 'Bad', src: 'javascript:alert(1)' }, { family: 'Bad2', src: 'http://evil/x.woff2' }, { family: 'Bad3', src: 'data:font/woff2,x' },
        { family: 'Bad4', src: 'file:///x.woff2' }, { family: 'Bad5', src: '//evil/x.woff2' }, { family: ' ', src: '/x.woff2' },
        { family: 'Bad6', src: '/x.woff2', style: 'oblique' }, { family: 'Bad7', src: '/x.woff2', weight: 700 },
        { family: 'Kept', src: 'https://fonts.test/kept.woff2', weight: '700', style: 'italic' },
      ],
    },
  },
  'no definition': { propOverrides: { title: 'Mine' } },
  'not an object': 'corrupt',
};
for (const [name, graphic] of Object.entries(damage)) {
  const raw = { ...state(), items: [{ ...clip(), graphic }, { ...clip(), id: 'healthy', graphic: sound }] } as TimelineState;
  assert.doesNotThrow(() => { collectReferencedFontFaces(raw); timelineReadinessKey(raw); graphicFontsOf(raw); }, name);
  const graphicSpec = (graphic as Partial<GraphicInstance>).definition ?? 'corrupt';
  const migrated = runProjectMigrations(JSON.parse(JSON.stringify({
    ...history.present, assets: [{ ...asset, graphicSpec }, { ...asset, id: 'healthy' }], timelines: [raw],
  })));
  assert.ok(migrated, name);
  const [item, healthy] = migrated.doc.timelines[0].items;
  assert.deepEqual([item.id, migrated.doc.assets.map((entry) => entry.id)], [clip().id, ['graphic', 'healthy']], name);
  assert.deepEqual(healthy.graphic, sound, name);
  for (const definition of [item.graphic!.definition, migrated.doc.assets[0].graphicSpec!]) {
    assert.equal(typeof definition.html, 'string', name);
    assert.equal(typeof definition.css, 'string', name);
    assert.ok(Array.isArray(definition.animations) && Object.values(definition.propSchema).every(Boolean), name);
  }
  const { definition: { animations, propSchema, fonts }, trackOverrides } = item.graphic!;
  assert.doesNotThrow(() => compileGraphicTimeline({ animations }, trackOverrides), name);
  for (const track of animations) assert.ok(trackDurationMs(effectiveTrack(track, trackOverrides?.[track.id])) > 0, name);
  if (name.startsWith('bad ease ')) assert.deepEqual(trackOverrides, { 'card-in': { at: 50 } }, name);
  if (name === 'bad authored eases') assert.deepEqual(animations, [springCard]);
  if (name === 'bad timing') assert.deepEqual(trackOverrides, { 'card-in': { ease: 'outQuad' }, 'title-in': { at: 0, duration: 5, stagger: 0, disabled: true } });
  if (name === 'ease without duration on a spring') assert.deepEqual(trackOverrides, { 'card-in': { at: 7 } });
  if (name === 'bad prop defs') {
    assert.deepEqual(propSchema, {
      ...spec.propSchema, pick: { type: 'select', options: ['c', { label: 'D', value: 'd' }] }, amount: { type: 'number', step: 2 },
    });
  }
  if (name === 'unsafe fonts') assert.deepEqual(fonts, [{ family: 'Kept', src: 'https://fonts.test/kept.woff2', weight: '700', style: 'italic' }]);
  if (name === 'bad fonts') assert.deepEqual(item.graphic!.definition.fonts, [{ family: 'Kept', src: '/kept.woff2' }]);
  if (name === 'bad overrides') assert.deepEqual(item.graphic!.partOverrides, { card: { color: 'red' } });
  if (name === 'no definition') assert.deepEqual(item.graphic!.propOverrides, { title: 'Mine' });
}

console.log('renderer.verify: Chromium rendering, fonts, sanitizing and the graphic data model passed');
