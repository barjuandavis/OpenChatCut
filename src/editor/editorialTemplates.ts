import type { Tpl } from '../types';
import { colorOf, fontOf, type DesignStyle } from './designTypes';

const STACKED_BOARD_CODE = `const StackedBoard = ({ item }) => {
  const frame = useCurrentFrame();
  const p = item.props || {};
  const bg = p.bgColor || '#FFFFFF';
  const ink = p.inkColor || '#0E1A3D';
  const accent = p.accentColor || '#2F5BEA';
  const muted = p.mutedColor || '#5F6A86';
  const headingFont = p.headingFont || 'Plus Jakarta Sans, system-ui, sans-serif';
  const bodyFont = p.bodyFont || 'IBM Plex Sans, system-ui, sans-serif';
  const cueEval = occMotion.evalCues(p.cues, frame, { activeRow: 0, doneCount: 0 });
  const activeRow = Number(cueEval.state.activeRow ?? 0);
  const doneCount = Number(cueEval.state.doneCount ?? 0);
  const rows = String(p.rows || 'Audit inbox|Draft summary|Send follow-up').split('|').map((s) => s.trim()).filter(Boolean);
  const ent = occMotion.enter('land', frame, { durationFrames: 24 });
  return (
    <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', padding: 80 }}>
      <div style={{
        ...ent.style, width: 1120, background: bg, borderRadius: 40, border: '1px solid #DCE3EF',
        boxShadow: '0 36px 80px -44px rgba(14,26,61,0.45)', padding: 48, display: 'flex', flexDirection: 'column', gap: 20,
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <div style={{ fontFamily: headingFont, fontSize: 40, fontWeight: 800, color: ink, letterSpacing: '-0.02em' }}>{p.title || 'Workflow Checklist'}</div>
          <div style={{ fontFamily: bodyFont, fontSize: 24, color: muted }}>{p.aside || (doneCount + '/' + rows.length + ' done')}</div>
        </div>
        {rows.map((label, i) => {
          const focused = i === activeRow;
          const done = i < doneCount;
          const rowEnt = occMotion.enter('rise', frame, { delayFrames: 6 + i * 4, durationFrames: 15 });
          return (
            <div key={i} style={{
              ...rowEnt.style, display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '22px 28px', borderRadius: 24, background: focused ? '#FFFFFF' : '#EDF2FD',
              border: focused ? ('2px solid ' + accent) : '1px solid #DCE3EF',
              transform: rowEnt.style.transform + (focused ? ' translateY(-6px)' : ''),
            }}>
              <span style={{ fontFamily: bodyFont, fontSize: 30, fontWeight: 600, color: ink }}>{label}</span>
              <span style={{
                fontFamily: bodyFont, fontSize: 22, fontWeight: 600, padding: '8px 20px', borderRadius: 999,
                background: done ? '#E2F5E9' : '#DCE5FF', color: done ? '#137A43' : accent,
              }}>{done ? 'Done' : 'Pending'}</span>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};`;

const COUNT_HERO_CODE = `const CountHero = ({ item }) => {
  const frame = useCurrentFrame();
  const p = item.props || {};
  const ink = p.inkColor || '#0E1A3D';
  const accent = p.accentColor || '#2F5BEA';
  const headingFont = p.headingFont || 'Plus Jakarta Sans, system-ui, sans-serif';
  const bodyFont = p.bodyFont || 'IBM Plex Sans, system-ui, sans-serif';
  const cueEval = occMotion.evalCues(p.cues, frame, { count: Number(p.count ?? 3) });
  const count = Math.max(0, Math.min(12, Number(cueEval.state.count ?? p.count ?? 3)));
  const ent = occMotion.enter('rise', frame, { durationFrames: 18 });
  const sweep = occMotion.highlightSweep(frame, 18, 21);
  return (
    <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', padding: 100 }}>
      <div style={{ ...ent.style, display: 'flex', alignItems: 'center', gap: 56 }}>
        <div style={{
          fontFamily: headingFont, fontSize: 260, fontWeight: 800, lineHeight: 0.9, letterSpacing: '-0.06em',
          color: 'transparent', WebkitTextStroke: '6px ' + accent,
        }}>{String(p.numeral || count)}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20, maxWidth: 640 }}>
          <div style={{ fontFamily: headingFont, fontSize: 56, fontWeight: 800, color: ink, lineHeight: 1.12, position: 'relative' }}>
            <span style={{ position: 'relative', zIndex: 1 }}>{p.label || 'Key steps to ship'}</span>
            <span style={{
              position: 'absolute', left: -8, right: -8, bottom: 4, height: 22, background: '#C3D2FF',
              transform: 'skewX(-1.4deg) scaleX(' + sweep.toFixed(3) + ')', transformOrigin: '0% 50%', zIndex: 0, borderRadius: 6,
            }} />
          </div>
          <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
            {Array.from({ length: count }).map((_, i) => {
              const s = occMotion.spring(frame, { delayFrames: 10 + i * 3, durationFrames: 14 });
              return <div key={i} style={{ width: 28, height: 28, borderRadius: 999, background: accent, transform: 'scale(' + s.toFixed(3) + ')' }} />;
            })}
            <span style={{ fontFamily: bodyFont, fontSize: 28, color: '#47536F', marginLeft: 8 }}>{p.sublabel || 'Verified items'}</span>
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};`;

const FLOW_DIAGRAM_CODE = `const FlowDiagram = ({ item }) => {
  const frame = useCurrentFrame();
  const p = item.props || {};
  const accent = p.accentColor || '#2F5BEA';
  const ink = p.inkColor || '#0E1A3D';
  const bodyFont = p.bodyFont || 'IBM Plex Sans, system-ui, sans-serif';
  const steps = String(p.steps || 'Capture|Organize|Review|Publish').split('|').map((s) => s.trim()).filter(Boolean);
  const cueEval = occMotion.evalCues(p.cues, frame, { activeStep: 0 });
  const activeStep = Number(cueEval.state.activeStep ?? 0);
  const ent = occMotion.enter('stage', frame, { durationFrames: 16 });
  return (
    <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', padding: 80 }}>
      <div style={{ ...ent.style, display: 'flex', alignItems: 'center', gap: 28, flexWrap: 'wrap', justifyContent: 'center' }}>
        {steps.map((step, i) => {
          const pop = occMotion.spring(frame, { delayFrames: i * 10, durationFrames: 16 });
          const active = i === activeStep;
          return (
            <React.Fragment key={i}>
              {i > 0 && (
                <div style={{ width: 48, height: 4, borderRadius: 2, background: accent, opacity: Math.min(1, pop), transform: 'scaleX(' + Math.min(1, pop).toFixed(3) + ')', transformOrigin: '0% 50%' }} />
              )}
              <div style={{
                fontFamily: bodyFont, fontSize: 32, fontWeight: 600, padding: '16px 32px', borderRadius: 999,
                background: active ? accent : '#DCE5FF', color: active ? '#FFFFFF' : ink,
                transform: 'scale(' + Math.max(0.01, pop).toFixed(3) + ')',
                boxShadow: active ? '0 16px 36px -14px rgba(47,91,234,0.45)' : 'none',
              }}>{step}</div>
            </React.Fragment>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};`;

const CALLOUT_NOTE_CODE = `const CalloutNote = ({ item }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const p = item.props || {};
  const tone = p.tone || 'info';
  const accent = p.accentColor || '#2F5BEA';
  const headingFont = p.headingFont || 'Plus Jakarta Sans, system-ui, sans-serif';
  const bodyFont = p.bodyFont || 'IBM Plex Sans, system-ui, sans-serif';
  const palette = tone === 'warning'
    ? { bg: '#FFFFFF', fg: '#0E1A3D', badge: '#F5A524', border: '#DCE3EF' }
    : tone === 'flag'
      ? { bg: '#E2F5E9', fg: '#137A43', badge: '#137A43', border: '#B9E3D0' }
      : tone === 'error'
        ? { bg: '#FCE6EE', fg: '#B4235A', badge: '#B4235A', border: '#F5B8CE' }
        : { bg: '#EDF2FD', fg: '#0E1A3D', badge: accent, border: '#DCE3EF' };
  const cueEval = occMotion.evalCues(p.cues, frame, { body: p.body || 'Keep every frame focused on one clear idea.' });
  const bodyText = String(cueEval.state.body ?? p.body ?? '');
  const typed = p.typewriter ? occMotion.typedText(bodyText, frame, { startFrame: 12, fps }) : { text: bodyText, caretVisible: false };
  const ent = occMotion.enter('rise', frame, { durationFrames: 16 });
  return (
    <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', padding: 100 }}>
      <div style={{
        ...ent.style, width: 1200, background: palette.bg, borderRadius: 32, border: '1.5px solid ' + palette.border,
        boxShadow: '0 24px 56px -28px rgba(14,26,61,0.28)', padding: '36px 44px', display: 'flex', flexDirection: 'column', gap: 14,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ fontFamily: headingFont, fontSize: 38, fontWeight: 800, color: palette.fg }}>{p.title || 'Editorial Callout'}</div>
          {p.chip && <span style={{ fontFamily: bodyFont, fontSize: 22, fontWeight: 600, padding: '6px 18px', borderRadius: 999, background: palette.badge, color: '#FFFFFF' }}>{p.chip}</span>}
        </div>
        <div style={{ fontFamily: bodyFont, fontSize: 32, lineHeight: 1.4, color: palette.fg, opacity: 0.9 }}>
          {typed.text}
          {typed.caretVisible && <span style={{ display: 'inline-block', width: 4, height: 32, background: accent, marginLeft: 4, verticalAlign: '-4px' }} />}
        </div>
      </div>
    </AbsoluteFill>
  );
};`;

const END_CARD_CODE = `const EndCard = ({ item }) => {
  const frame = useCurrentFrame();
  const p = item.props || {};
  const bg = p.bgColor || '#F5F7FB';
  const ink = p.inkColor || '#0E1A3D';
  const accent = p.accentColor || '#F5A524';
  const headingFont = p.headingFont || 'Plus Jakarta Sans, system-ui, sans-serif';
  const cueEval = occMotion.evalCues(p.cues, frame, { headline: p.headline || 'Your turn' });
  const tasks = String(p.tasks || 'Open your workspace|Try the workflow once').split('|').map((s) => s.trim()).filter(Boolean);
  const ent = occMotion.enter('stage', frame, { durationFrames: 18 });
  const ruleW = 80 * occMotion.ease(Math.min(1, frame / 18), 'editorial');
  return (
    <AbsoluteFill style={{ background: bg, justifyContent: 'center', alignItems: 'center', padding: 100 }}>
      <div style={{ ...ent.style, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 28, textAlign: 'center' }}>
        <div style={{ fontFamily: headingFont, fontSize: 100, fontWeight: 800, color: ink, letterSpacing: '-0.02em', lineHeight: 1.08 }}>
          {String(cueEval.state.headline || 'Your turn')}
        </div>
        <div style={{ width: ruleW, height: 8, borderRadius: 4, background: accent }} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {tasks.map((task, i) => {
            const te = occMotion.enter('rise', frame, { delayFrames: 10 + i * 6, durationFrames: 15 });
            return <div key={i} style={{ ...te.style, fontFamily: headingFont, fontSize: 50, fontWeight: 700, color: ink }}>{task}</div>;
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};`;

export const EDITORIAL_TEMPLATES: Tpl[] = [
  {
    id: 'editorial-stacked-board',
    name: 'StackedBoard',
    category: 'Editorial',
    description: 'Layered editorial board with stacked status rows driven by stateful cues.',
    tags: ['editorial', 'board', 'checklist', 'cues'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 150,
    props: {
      title: 'Workflow Checklist',
      aside: 'Step-by-step',
      rows: 'Audit inbox|Draft summary|Send follow-up',
      bgColor: '#FFFFFF',
      inkColor: '#0E1A3D',
      accentColor: '#2F5BEA',
      mutedColor: '#5F6A86',
      headingFont: 'Plus Jakarta Sans',
      bodyFont: 'IBM Plex Sans',
      cues: [
        { atFrame: 0, label: 'Start', state: { activeRow: 0, doneCount: 0 } },
        { atFrame: 45, label: 'Row 1 done', state: { activeRow: 1, doneCount: 1 } },
        { atFrame: 95, label: 'Row 2 done', state: { activeRow: 2, doneCount: 2 } },
      ],
    },
    propSchema: [
      { key: 'title', type: 'text', label: 'Title', defaultValue: 'Workflow Checklist' },
      { key: 'aside', type: 'text', label: 'Aside', defaultValue: 'Step-by-step' },
      { key: 'rows', type: 'text', label: 'Rows (|-separated)', defaultValue: 'Audit inbox|Draft summary|Send follow-up' },
      { key: 'bgColor', type: 'color', label: 'Surface', defaultValue: '#FFFFFF' },
      { key: 'inkColor', type: 'color', label: 'Ink', defaultValue: '#0E1A3D' },
      { key: 'accentColor', type: 'color', label: 'Accent', defaultValue: '#2F5BEA' },
      { key: 'headingFont', type: 'font', label: 'Heading Font', defaultValue: 'Plus Jakarta Sans' },
      { key: 'bodyFont', type: 'font', label: 'Body Font', defaultValue: 'IBM Plex Sans' },
      { key: 'cues', type: 'cues', label: 'Cues', defaultValue: [] },
    ],
    thumb: null,
    code: STACKED_BOARD_CODE,
  },
  {
    id: 'editorial-count-hero',
    name: 'CountHero',
    category: 'Editorial',
    description: 'Outlined giant display numeral with highlight sweep and spring dot counter.',
    tags: ['editorial', 'numeral', 'metric', 'cues'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 120,
    props: {
      numeral: '3',
      count: 3,
      label: 'Key steps to ship',
      sublabel: 'Verified items',
      inkColor: '#0E1A3D',
      accentColor: '#2F5BEA',
      headingFont: 'Plus Jakarta Sans',
      bodyFont: 'IBM Plex Sans',
      cues: [{ atFrame: 0, label: 'Initial', state: { count: 3 } }],
    },
    propSchema: [
      { key: 'numeral', type: 'text', label: 'Numeral', defaultValue: '3' },
      { key: 'count', type: 'number', label: 'Dots', defaultValue: 3, min: 0, max: 12, step: 1 },
      { key: 'label', type: 'text', label: 'Headline', defaultValue: 'Key steps to ship' },
      { key: 'sublabel', type: 'text', label: 'Sublabel', defaultValue: 'Verified items' },
      { key: 'inkColor', type: 'color', label: 'Ink', defaultValue: '#0E1A3D' },
      { key: 'accentColor', type: 'color', label: 'Accent', defaultValue: '#2F5BEA' },
      { key: 'headingFont', type: 'font', label: 'Heading Font', defaultValue: 'Plus Jakarta Sans' },
      { key: 'bodyFont', type: 'font', label: 'Body Font', defaultValue: 'IBM Plex Sans' },
      { key: 'cues', type: 'cues', label: 'Cues', defaultValue: [] },
    ],
    thumb: null,
    code: COUNT_HERO_CODE,
  },
  {
    id: 'editorial-flow-diagram',
    name: 'FlowDiagram',
    category: 'Editorial',
    description: 'Pill-step flow diagram joined by animated connectors with cue-driven active step.',
    tags: ['editorial', 'flow', 'diagram', 'cues'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 150,
    props: {
      steps: 'Capture|Organize|Review|Publish',
      inkColor: '#0E1A3D',
      accentColor: '#2F5BEA',
      bodyFont: 'IBM Plex Sans',
      cues: [
        { atFrame: 0, label: 'Step 1', state: { activeStep: 0 } },
        { atFrame: 40, label: 'Step 2', state: { activeStep: 1 } },
        { atFrame: 80, label: 'Step 3', state: { activeStep: 2 } },
        { atFrame: 115, label: 'Step 4', state: { activeStep: 3 } },
      ],
    },
    propSchema: [
      { key: 'steps', type: 'text', label: 'Steps (|-separated)', defaultValue: 'Capture|Organize|Review|Publish' },
      { key: 'inkColor', type: 'color', label: 'Ink', defaultValue: '#0E1A3D' },
      { key: 'accentColor', type: 'color', label: 'Accent', defaultValue: '#2F5BEA' },
      { key: 'bodyFont', type: 'font', label: 'Body Font', defaultValue: 'IBM Plex Sans' },
      { key: 'cues', type: 'cues', label: 'Cues', defaultValue: [] },
    ],
    thumb: null,
    code: FLOW_DIAGRAM_CODE,
  },
  {
    id: 'editorial-callout-note',
    name: 'CalloutNote',
    category: 'Editorial',
    description: 'Editorial callout card supporting info, warning, flag, and error tones plus typewriter reveal.',
    tags: ['editorial', 'callout', 'note', 'cues'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 120,
    props: {
      tone: 'info',
      title: 'Editorial Callout',
      body: 'Keep every frame focused on one clear idea.',
      chip: 'Verified',
      typewriter: false,
      accentColor: '#2F5BEA',
      headingFont: 'Plus Jakarta Sans',
      bodyFont: 'IBM Plex Sans',
      cues: [{ atFrame: 0, label: 'Note', state: { body: 'Keep every frame focused on one clear idea.' } }],
    },
    propSchema: [
      { key: 'tone', type: 'select', label: 'Tone', defaultValue: 'info', options: ['info', 'warning', 'flag', 'error'] },
      { key: 'title', type: 'text', label: 'Title', defaultValue: 'Editorial Callout' },
      { key: 'body', type: 'text', label: 'Body', defaultValue: 'Keep every frame focused on one clear idea.' },
      { key: 'chip', type: 'text', label: 'Chip', defaultValue: 'Verified' },
      { key: 'typewriter', type: 'boolean', label: 'Typewriter', defaultValue: false },
      { key: 'accentColor', type: 'color', label: 'Accent', defaultValue: '#2F5BEA' },
      { key: 'headingFont', type: 'font', label: 'Heading Font', defaultValue: 'Plus Jakarta Sans' },
      { key: 'bodyFont', type: 'font', label: 'Body Font', defaultValue: 'IBM Plex Sans' },
      { key: 'cues', type: 'cues', label: 'Cues', defaultValue: [] },
    ],
    thumb: null,
    code: CALLOUT_NOTE_CODE,
  },
  {
    id: 'editorial-end-card',
    name: 'EndCard',
    category: 'Editorial',
    description: 'Clean "Your turn" closing card with animated accent rule and action lines.',
    tags: ['editorial', 'endcard', 'outro', 'cues'],
    width: 1920,
    height: 1080,
    fps: 30,
    durationInFrames: 150,
    props: {
      headline: 'Your turn',
      tasks: 'Open your workspace|Try the workflow once',
      bgColor: '#F5F7FB',
      inkColor: '#0E1A3D',
      accentColor: '#F5A524',
      headingFont: 'Plus Jakarta Sans',
      cues: [{ atFrame: 0, label: 'Prompt', state: { headline: 'Your turn' } }],
    },
    propSchema: [
      { key: 'headline', type: 'text', label: 'Headline', defaultValue: 'Your turn' },
      { key: 'tasks', type: 'text', label: 'Tasks (|-separated)', defaultValue: 'Open your workspace|Try the workflow once' },
      { key: 'bgColor', type: 'color', label: 'Background', defaultValue: '#F5F7FB' },
      { key: 'inkColor', type: 'color', label: 'Ink', defaultValue: '#0E1A3D' },
      { key: 'accentColor', type: 'color', label: 'Accent', defaultValue: '#F5A524' },
      { key: 'headingFont', type: 'font', label: 'Heading Font', defaultValue: 'Plus Jakarta Sans' },
      { key: 'cues', type: 'cues', label: 'Cues', defaultValue: [] },
    ],
    thumb: null,
    code: END_CARD_CODE,
  },
];

/** Auto-bind ProjectDoc.designStyle tokens (palette + fonts) into Editorial template default props. */
export function bindDesignStyleToTemplateProps(
  tpl: Tpl,
  style: DesignStyle | null | undefined,
): Record<string, unknown> {
  const base = { ...tpl.props };
  if (!style || tpl.category !== 'Editorial') return base;
  const accent = colorOf(style, 'accent') ?? colorOf(style, 'primary');
  const bg = colorOf(style, 'background');
  const ink = colorOf(style, 'text');
  const secondary = colorOf(style, 'secondary');
  const heading = fontOf(style, 'heading');
  const body = fontOf(style, 'body');
  if (accent && 'accentColor' in base) base.accentColor = accent;
  if (bg && 'bgColor' in base) base.bgColor = bg;
  if (ink && 'inkColor' in base) base.inkColor = ink;
  if (secondary && 'mutedColor' in base) base.mutedColor = secondary;
  if (heading && 'headingFont' in base) base.headingFont = heading;
  if (body && 'bodyFont' in base) base.bodyFont = body;
  return base;
}
