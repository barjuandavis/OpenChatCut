import fs from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';

const root = path.resolve(import.meta.dirname, '..');
const han = /\p{Script=Han}/u;
const issues = [];
let checked = 0;

// These are language data, not interface copy. Keep the exceptions local to
// their data declarations so new messages in the same modules still fail.
function languageData(file, value, parents) {
  if (value === '日本語' || (file === 'src/components/TopBar.tsx' && value === '中')) return true;
  if (file === 'server/key-probes.ts' && value === '测') return true;
  if (file === 'src/persist/migrations/normalize.ts' && value === '字幕') return true;
  if (file === 'src/agent/tools/schemas/font-tools.ts' && /思源黑体|抖音美好体/.test(value)) return true;
  return parents.some((node) => {
    if (node.type === 'ObjectProperty' && ['zh', 'labelZh', 'nameZh'].includes(node.key.name ?? node.key.value)) return true;
    if (file === 'src/agent/skills/skills-catalog.ts' && node.type === 'ObjectProperty' && node.key.name === 'scenarios') return true;
    if (node.type !== 'VariableDeclarator') return false;
    const id = node.id.name;
    if (file === 'src/agent/tool-routing.ts') return ['EDIT_VERBS', 'EDIT_TARGETS', 'GENERATE_VERBS', 'GENERATE_TARGETS', 'ROUTING_GROUPS'].includes(id);
    if (file === 'src/agent/tool-activation.ts') return id === 'READ_ONLY_TERMS';
    if (file === 'src/agent/skills/skill-deps.ts') return id === 'RULES';
    if (file === 'src/agent/sceneQuality.ts') return id === 'GENERIC_PHRASES';
    if (file === 'src/agent/vision.ts') return id === 'VISION_SYSTEM';
    if (file === 'src/transcript/edit.ts') return id === 'FILLER';
    if (file === 'src/captions/segmenterData.ts') return ['MODAL_PARTICLES', 'CJK_PARTICLES', 'NO_LINE_START', 'CJK_WORD_SUFFIXES', 'PAUSE_SUPPRESSED_CONNECTORS'].includes(id);
    if (file === 'src/fonts/localFonts.ts') return id === 'LOCAL_CJK_FONTS';
    if (file === 'src/fonts/googleFontCatalog.ts') return id === 'GOOGLE_FONT_CATALOG';
    if (file === 'src/components/settings/designStyleLocalization.ts') return id?.endsWith('_ZH');
    if (file === 'src/audio/soundLibrary.ts') return ['SOUND_GROUPS', 'SOUND_EFFECTS'].includes(id);
    return false;
  });
}

for (const dir of ['src', 'server']) {
  const base = path.join(root, dir);
  for (const entry of fs.readdirSync(base, { recursive: true })) {
    const file = dir + '/' + entry.replaceAll('\\', '/');
    if (!/\.tsx?$/.test(file) || /\.(verify|check|test)([.-])/.test(file)
      || file.startsWith('src/i18n/dict/') || file === 'src/i18n/aliases.ts') continue;
    checked++;
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    if (!han.test(source) && !/\\u[0-9a-f{]/i.test(source)) continue;
    const ast = parse(source, { sourceType: 'module', plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'] });
    const parents = [];
    function visit(node) {
      if (!node || typeof node.type !== 'string') return;
      const text = node.type === 'TemplateElement' ? node.value.cooked
        : ['StringLiteral', 'JSXText'].includes(node.type) ? node.value : null;
      if (text && han.test(text) && !languageData(file, text, parents)) {
        issues.push(`${file}:${node.loc.start.line}: ${JSON.stringify(text.slice(0, 85))}`);
      }
      parents.push(node);
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach(visit);
        else visit(child);
      }
      parents.pop();
    }
    visit(ast.program);
  }
}
if (issues.length) {
  console.error('Use English source text for user-facing messages.\n' + issues.join('\n'));
  process.exitCode = 1;
} else console.log(`English-first copy checked in ${checked} TypeScript files.`);
