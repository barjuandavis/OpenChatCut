import assert from 'node:assert/strict';
import {
  cssValueError, MAX_HTML_BYTES, MAX_NODES, sanitizeCustomCss, sanitizeGraphicCss, sanitizeGraphicHtml,
} from './sanitize';
import { MAX_CSS_BYTES } from './sanitizeCss';

// Valid HTML and SVG pass through unchanged, including camelCase SVG names.
const valid = '<div class="card" data-part="card"><h1 data-part="title" data-bind="title">A &amp; B</h1>'
  + '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"><stop offset="0%" stop-color="#fff"></stop></linearGradient></defs>'
  + '<path data-part="line" d="M0 0L10 10" pathLength="1" fill="url(#g)" stroke="rgb(1, 2, 3)" transform="rotate(4)"></path></svg></div>';
const passed = sanitizeGraphicHtml(valid);
assert.deepEqual(passed.issues, []);
assert.equal(passed.html, valid);
assert.deepEqual([...passed.parts.keys()], ['card', 'title', 'line']);
assert.deepEqual([...passed.binds], ['title']);
assert.equal(passed.parts.get('card')!.hasMarkup, true);
assert.equal(passed.parts.get('title')!.hasMarkup, false);
assert.equal(passed.parts.get('title')!.text, 'A & B');
assert.equal(passed.parts.get('line')!.hasTransform, true);
assert.equal(sanitizeGraphicHtml('<svg VIEWBOX="0 0 1 1"><PATH d="M0 0"/></svg>').html, '<svg viewBox="0 0 1 1"><path d="M0 0"></path></svg>');
assert.equal(sanitizeGraphicHtml('<p>1 < 2<!-- note --> ok</p>').html, '<p>1 &lt; 2 ok</p>');
assert.equal(sanitizeGraphicHtml(passed.html).html, passed.html, 'sanitizing is idempotent');

// Every attack is reported, and nothing executable survives in the output.
const attacks: [html: string, expected: string][] = [
  ['<p>a</p><script>alert(1)</script><p>b</p>', '<p>a</p><p>b</p>'],
  ['<ScRiPt >x</sCrIpT\n><p>b</p>', '<p>b</p>'],
  ['<svg><script>x</script><g/></svg>', '<svg><g></g></svg>'],
  ['<style>p{}</style>', ''],
  ['<iframe src="https://evil.test"><p>x</p></iframe>', ''],
  ['<object data="x"><p>x</p></object>', ''],
  ['<embed src="x"><p>ok</p>', '<p>ok</p>'],
  ['<link rel="stylesheet" href="x"><meta charset="x"><p>ok</p>', '<p>ok</p>'],
  ['<img src=x onerror=alert(1)>', ''],
  ['<svg><foreignObject><div onclick="x">x</div></foreignObject><g/></svg>', '<svg><g></g></svg>'],
  ['<svg onload="alert(1)"></svg>', '<svg></svg>'],
  ['<svg/onload=alert(1)></svg>', '<svg></svg>'],
  ['<div\nONCLICK\n=\n"x">a</div>', '<div>a</div>'],
  ['<div class="a"onclick="x">a</div>', '<div class="a">a</div>'],
  ['<div class="a>b" onclick=x>a</div>', '<div class="a&gt;b">a</div>'],
  ['<a href="javascript:alert(1)">x</a>', ''],
  ['<svg><g xlink:href="data:text/html,x"/></svg>', '<svg><g></g></svg>'],
  ['<svg><g fill="url(javascript:alert(1))"/></svg>', '<svg><g></g></svg>'],
  ['<svg><g fill="&#117;rl(vbscript:x)"/></svg>', '<svg><g></g></svg>'],
  ['<svg><g fill="url(/**/#a)"/></svg>', '<svg><g></g></svg>'],
  ['<svg><g clip-path="url(https://evil.test/#a)"/></svg>', '<svg><g></g></svg>'],
  ['<svg><div>x</div></svg>', '<svg></svg>'],
  ['<path d="M0 0"/>', ''],
  ['<div style="transform:scale(2);color:red">x</div>', '<div style="color: red">x</div>'],
  ['<div style="-webkit-transition: all 1s">x</div>', '<div>x</div>'],
  ['<div style="ANIMATION: spin 1s">x</div>', '<div>x</div>'],
  ['<div style="background:url(#a)">x</div>', '<div>x</div>'],
  ['<div style="background:u\\72l(https://evil.test)">x</div>', '<div>x</div>'],
  ['<!DOCTYPE html><p>x</p>', '<p>x</p>'],
  ['<svg><![CDATA[<script>x</script>]]></svg>', '<svg>x]]&gt;</svg>'],
  ['<div data-part="a.b">x</div>', '<div>x</div>'],
  ['<div>x', '<div>x</div>'],
  ['<div><span>x</div>', '<div><span>x</span></div>'],
  ['<div class="a', ''],
  ['<p><!-- x', ''],
  ['<script>never closed', ''],
];
for (const [html, expected] of attacks) {
  const result = sanitizeGraphicHtml(html);
  assert.equal(result.html, expected, html);
  assert.ok(result.issues.length > 0, `must report: ${html}`);
}

const codes = (html: string): string[] => sanitizeGraphicHtml(html).issues.map((issue) => issue.code);
assert.deepEqual(codes('<div data-part="a"></div><div data-part="a"></div>'), ['duplicate-part']);
assert.deepEqual(codes('<p>a<div>b</div></p>'), ['html-syntax'], 'browsers move a block out of <p>');
assert.deepEqual(codes('x'.repeat(MAX_HTML_BYTES + 1)), ['html-too-large']);
assert.deepEqual(codes('<br>'.repeat(MAX_NODES)), []);
assert.deepEqual(codes('<br>'.repeat(MAX_NODES + 1)), ['html-too-many-nodes']);

// CSS
const css = sanitizeGraphicCss(
  '/* card */ .card > [data-part="x"] { COLOR: red; --glow: rgba(0,0,0,.5); content: "a;}b"; transform: rotate(3deg); fill: url("#g") }'
  + ' @media (min-width: 10px) { .a, .b:not(.c) { inset: calc(1px + var(--y)) } }',
);
assert.deepEqual(css.issues, []);
assert.equal(css.css, '.card > [data-part="x"] { color: red; --glow: rgba(0,0,0,.5); content: "a;}b"; transform: rotate(3deg); fill: url("#g") }\n'
  + '@media (min-width: 10px) {\n.a, .b:not(.c) { inset: calc(1px + var(--y)) }\n}');
assert.deepEqual(sanitizeGraphicCss(css.css).css, css.css, 'sanitizing is idempotent');

const cssAttacks: [css: string, expected: string][] = [
  ['@import "https://evil.test/a.css"; .a { color: red }', '.a { color: red }'],
  ['@IMPORT url(x); .a { color: red }', '.a { color: red }'],
  ['@font-face { font-family: x; src: url(x) } .a { color: red }', '.a { color: red }'],
  ['@keyframes spin { from { opacity: 0 } to { opacity: 1 } } .a { color: red }', '.a { color: red }'],
  ['@media print { @import "x"; .a { transition: all 1s; color: red } }', '@media print {\n.a { color: red }\n}'],
  ['.a { color: red !important; top: 1px }', '.a { top: 1px }'],
  ['.a { color: red ! /**/ important; top: 1px }', '.a { top: 1px }'],
  ['.a { transition-duration: 1s; animation-name: x; -webkit-animation: x; top: 1px }', '.a { top: 1px }'],
  ['.a { width: expression(alert(1)); top: 1px }', '.a { top: 1px }'],
  ['.a { behavior: url(#x); -moz-binding: url(#x); top: 1px }', '.a { top: 1px }'],
  ['.a { background: url(https://evil.test); top: 1px }', '.a { top: 1px }'],
  ['.a { background: url(//evil.test); top: 1px }', '.a { top: 1px }'],
  ['.a { background: URL( "javascript:x" ); top: 1px }', '.a { top: 1px }'],
  ['.a { background: url(data:text/html;x); top: 1px }', '.a { top: 1px }'],
  ['.a { --x: url(http://evil.test); top: 1px }', '.a { top: 1px }'],
  ['.a { background: image-set("https://evil.test" 1x); top: 1px }', '.a { top: 1px }'],
  ['.a { top: 1px; .b { color: red } }', '.a { top: 1px }'],
  [':root { --x: 1 } body { color: red } .body { top: 1px }', '.body { top: 1px }'],
  ['.a { tr\\61nsition: all 1s }', ''],
  ['.a { content: "</style><script>" }', ''],
  ['.a { color: red', ''],
  ['.a { content: "x', ''],
  ['.a { color: rgb(1, 2 }', ''],
  ['.a { color: red } /* open', ''],
  [`.a { top: ${'1'.repeat(MAX_CSS_BYTES)} }`, ''],
];
for (const [input, expected] of cssAttacks) {
  const result = sanitizeGraphicCss(input);
  assert.equal(result.css, expected, input.slice(0, 80));
  assert.ok(result.issues.length > 0, `must report: ${input.slice(0, 80)}`);
}

const custom = (values: Record<string, string>) => sanitizeCustomCss(values);
assert.deepEqual(custom({ 'mix-blend-mode': 'screen', 'padding-left': '4px' }), {
  css: { 'mix-blend-mode': 'screen', 'padding-left': '4px' }, issues: [],
});
for (const property of [
  'transform', '-webkit-transform', 'transition', 'animation-name', 'behavior', 'fontVariant', 'top; color', '__proto__',
  'opacity', 'font-size', 'border-radius', '-webkit-border-radius', 'background', 'translate', 'font',
]) {
  const result = custom({ [property]: '1px' });
  assert.deepEqual(result.css, {}, property);
  assert.equal(result.issues[0].path, `customCss.${property}`);
}
for (const value of ['1px !important', '1px; transform: none', 'url(https://evil.test)', '}', '', 'a(']) {
  assert.deepEqual(custom({ top: value }).css, {}, value);
}
assert.equal(cssValueError('"Inter", sans-serif'), null);

// Hostile input must not cause quadratic scanning.
const started = performance.now();
sanitizeGraphicCss(`.a { top: ${'a'.repeat(30_000)} }`);
sanitizeGraphicCss('@media{'.repeat(4_000));
sanitizeGraphicHtml(`<div ${'a'.repeat(60_000)}>`);
sanitizeGraphicHtml('<'.repeat(60_000));
assert.ok(performance.now() - started < 3_000, 'sanitizer must stay fast on hostile input');

console.log('graphic-host sanitize checks passed');
