// Flip t('中文') call sites and the it/ko/ru/th dictionary keys to English-first
// keys (see src/i18n/aliases.ts). Idempotent: run it again after merging code
// that still adds Chinese keys.
//   npx tsx scripts/i18n-flip.mts          rewrite
//   npx tsx scripts/i18n-flip.mts --check  exit 1 when something is left to flip
import fs from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';
import { keyAliases } from '../src/i18n/aliases.ts';
import { EN } from '../src/i18n/dict/en/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'src');
const CHECK = process.argv.includes('--check');
const TRANSLATORS = new Set(['t', 'translate']);
const aliases = new Map(Object.entries(keyAliases(EN)));

type Edit = [start: number, end: number, text: string];

function quote(text: string): string {
  return `'${JSON.stringify(text).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

type Node = { type: string; start: number; end: number; [field: string]: unknown };

const isNode = (value: unknown): value is Node => (
  Boolean(value) && typeof (value as Node).type === 'string' && typeof (value as Node).start === 'number'
);

function children(node: Node): Node[] {
  return Object.entries(node).flatMap(([field, value]) => (
    field === 'loc' || field.endsWith('Comments') ? []
      : Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : []
  ));
}

function literalEdit(node: Node): Edit[] {
  const text = node.type === 'StringLiteral' ? node.value as string
    : node.type === 'TemplateLiteral' && (node.expressions as unknown[]).length === 0
      ? (node.quasis as { value: { cooked: string } }[])[0]!.value.cooked : undefined;
  const key = text === undefined ? undefined : aliases.get(text);
  return key === undefined ? [] : [[node.start, node.end, quote(key)]];
}

/** The key argument of t(...): a literal, or literals behind ?: and parentheses. */
function keyEdits(node: Node): Edit[] {
  if (node.type === 'ParenthesizedExpression') return keyEdits(node.expression as Node);
  if (node.type === 'ConditionalExpression') {
    return [...keyEdits(node.consequent as Node), ...keyEdits(node.alternate as Node)];
  }
  return literalEdit(node);
}

function isTranslatorCall(node: Node): boolean {
  if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return false;
  const callee = node.callee as Node;
  const name = callee.type === 'Identifier' ? callee.name
    : callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression'
      ? (callee.property as Node).name : '';
  return TRANSLATORS.has(name as string) && (node.arguments as Node[]).length > 0;
}

function editsFor(file: string, code: string): Edit[] {
  const ast = parse(code, {
    sourceType: 'module',
    plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
    createParenthesizedExpressions: true,
  });
  const dictionary = /[\\/]i18n[\\/]dict[\\/](it|ko|ru|th)[\\/]/.test(file);
  const edits: Edit[] = [];
  const visit = (node: Node): void => {
    if (dictionary) {
      if (node.type === 'ObjectProperty' && !node.computed) edits.push(...literalEdit(node.key as Node));
    } else if (isTranslatorCall(node)) {
      edits.push(...keyEdits((node.arguments as Node[])[0]!));
    }
    children(node).forEach(visit);
  };
  visit(ast.program as unknown as Node);
  return edits;
}

let changedFiles = 0;
let changedKeys = 0;
for (const file of walk(SRC)) {
  if (!/\.tsx?$/.test(file) || /[\\/]i18n[\\/]dict[\\/](en|zh)[\\/]/.test(file)) continue;
  const code = fs.readFileSync(file, 'utf8');
  const edits = editsFor(file, code).sort((a, b) => b[0] - a[0]);
  if (edits.length === 0) continue;
  changedFiles += 1;
  changedKeys += edits.length;
  if (CHECK) {
    console.error(`${path.relative(ROOT, file)}: ${edits.length} Chinese key(s)`);
    continue;
  }
  fs.writeFileSync(file, edits.reduce((text, [start, end, key]) => text.slice(0, start) + key + text.slice(end), code));
}

console.log(`i18n-flip: ${changedKeys} key(s) in ${changedFiles} file(s) ${CHECK ? 'still Chinese' : 'flipped to English'}`);
if (CHECK && changedKeys > 0) process.exit(1);
