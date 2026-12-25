import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { validateAuthoredAdd } from './edit-item-generic';
import { captionBoxStyle } from '../../captions/renderStyles';
import { CAPTION_STYLE_BY_ID } from '../../captions/styles';
import { mapCaptionStyle } from '../../captions/styleMap';
import { captionPageMotionStyle } from '../../captions/captionMotion';
import { SafeZoneOverlay } from '../../components/SafeZoneOverlay';
import { clampBoxToSafeRect, getSafeZonePreset, safeZoneBoundsForCanvas } from '../../geometry/safeZones';
import { isExternalServerDirectTool } from '../external-tool-policy';
import { execFontTool } from './font-tools';
import { makeDraft } from '../../editor/store';
import { docFromTimeline } from '../../persist/projectStore';
import type { TimelineState } from '../../editor/types';
import type { AgentContext } from '../context';
import type { CaptionPage } from '../../captions/types';

// 1. Standalone text styling props in edit_item.adds
const initialState = {
  items: [],
  fps: 30,
  trackOrder: ['V2', 'V1', 'A1'],
  tracks: { V1: { kind: 'video' }, V2: { kind: 'video' }, A1: { kind: 'audio' } },
  width: 1080,
  height: 1920,
  selectedId: null,
} as unknown as TimelineState;
const draft = makeDraft(docFromTimeline(initialState));
const textPlan = validateAuthoredAdd(draft.getState(), {
  type: 'text',
  text: 'Hook Title',
  fontFamily: 'Inter',
  fontStyle: 'italic',
  fontSize: 84,
  fontWeight: 800,
  letterSpacing: 1.5,
  lineHeight: 1.15,
  textShadow: '0 4px 12px rgba(0,0,0,0.8)',
  bgColor: 'rgba(0,0,0,0.75)',
  bgBorder: '1px solid #fff',
  bgRadius: 24,
  bgPaddingX: 28,
  bgPaddingY: 12,
  bgBlur: 12,
  bgShadow: '0 8px 24px rgba(0,0,0,0.5)',
});
assert.equal(textPlan.ok, true);
assert.equal(textPlan.plan, 'addText');
assert.equal(textPlan.fontFamily, 'Inter');
assert.equal(textPlan.letterSpacing, 1.5);
assert.equal(textPlan.lineHeight, 1.15);
assert.equal(textPlan.bgEnabled, true, 'providing bg* props enables backdrop by default');
assert.equal(textPlan.bgRadius, 24);
assert.equal(textPlan.bgPaddingX, 28);

const textId = draft.commands.addTextClip({
  text: 'Hook Title',
  fontFamily: 'Inter',
  letterSpacing: 1.5,
  lineHeight: 1.15,
  textShadow: '0 4px 12px rgba(0,0,0,0.8)',
  bgEnabled: true,
  bgColor: 'rgba(0,0,0,0.75)',
  bgPaddingX: 28,
  bgPaddingY: 12,
});
const placedText = draft.getState().items.find((it) => it.id === textId);
assert.equal(placedText?.props?.fontFamily, 'Inter');
assert.equal(placedText?.props?.bgEnabled, true);
assert.equal(placedText?.props?.bgPaddingX, 28);

// 2. Configurable caption box padding
const mappedStyle = mapCaptionStyle({ boxPaddingX: 20, boxPaddingY: 8, background: '#000000cc' }, 1920);
assert.equal(mappedStyle.styleOverride.boxPaddingX, 20);
assert.equal(mappedStyle.styleOverride.boxPaddingY, 8);
assert.equal(mappedStyle.ignored.length, 0);

const boxCss = captionBoxStyle({ ...CAPTION_STYLE_BY_ID['black-bar'], boxPaddingX: 20, boxPaddingY: 8 }, true, true);
assert.equal(boxCss.padding, '8px 20px');

const legacyBoxCss = captionBoxStyle(CAPTION_STYLE_BY_ID['black-bar'], true, true);
assert.equal(legacyBoxCss.padding, '0.1em 0.42em');
assert.equal(captionBoxStyle(CAPTION_STYLE_BY_ID.tiktok, true).padding, '0 .14em');
assert.equal(captionBoxStyle(CAPTION_STYLE_BY_ID.plain, true).padding, 0);
assert.equal(
  captionBoxStyle({ ...CAPTION_STYLE_BY_ID['black-bar'], boxPaddingX: 20 }, true, true).padding,
  '0.1em 20px',
  'configuring one axis keeps the other axis default',
);

// 3. Independent exit animation
const page: CaptionPage = { start: 1000, end: 2000, words: [] };
const exitOnly = captionPageMotionStyle('none', page, 1960, 'fade-down');
assert.ok(typeof exitOnly.opacity === 'number' && exitOnly.opacity < 1);
assert.match(String(exitOnly.transform), /translateY/);

const holdExit = captionPageMotionStyle('fade-up', page, 1960, 'none');
assert.equal(holdExit.opacity, 1, 'exitPreset=none disables default fade-out');

// 4. Social safe-zone presets (UI overlay + geometry bounds + clamping)
const tiktokMarkup = renderToStaticMarkup(<SafeZoneOverlay preset="tiktok" />);
assert.match(tiktokMarkup, /data-safe-zone-preset="tiktok"/);
assert.match(tiktokMarkup, /TikTok safe/);

const tiktokBounds = safeZoneBoundsForCanvas('tiktok', 1080, 1920);
assert.equal(tiktokBounds.safePixels.x, Math.round(0.04 * 1080));
assert.equal(tiktokBounds.safePixels.y, Math.round(0.11 * 1920));
const clamped = clampBoxToSafeRect({ x: 0, y: 0, width: 1, height: 1 }, getSafeZonePreset('youtube-shorts').safeRect);
assert.deepEqual(clamped, getSafeZonePreset('youtube-shorts').safeRect);

// 5. search_fonts + get_safe_zone exposed in offline MCP
assert.equal(isExternalServerDirectTool('search_fonts'), true);
assert.equal(isExternalServerDirectTool('get_safe_zone'), true);
const fontRes = await execFontTool('search_fonts', { query: 'Inter' }, {} as AgentContext) as { ok: boolean; count: number };
assert.equal(fontRes.ok, true);
assert.ok(fontRes.count > 0);

console.log('captions-text-safezone verify: all assertions passed');
