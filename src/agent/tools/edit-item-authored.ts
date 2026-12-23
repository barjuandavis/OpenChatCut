import type { TimelineState } from '../../editor/types';
import { defaultTrackId, resolveTrackId } from '../../editor/types';
import { rejectUnknownFields } from './edit-item-fields';
import type { OpResult } from './edit-item-generic-result';

/** Authored non-pool clips agents can create without an assetId. */
export const AUTHORED_ADD_KINDS: ReadonlySet<string> = new Set(['text', 'solid']);

const finiteNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const isHexColor = (value: unknown): value is string => (
  typeof value === 'string' && /^#([\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.test(value.trim())
);

const AUTHORED_ADD_KEYS: Record<string, true> = {
  type: true,
  track: true,
  trackId: true,
  startFrame: true,
  fromFrame: true,
  durationInFrames: true,
  name: true,
  // text
  text: true,
  fontSize: true,
  color: true,
  fontWeight: true,
  fontFamily: true,
  fontStyle: true,
  letterSpacing: true,
  lineHeight: true,
  textShadow: true,
  bgEnabled: true,
  bgColor: true,
  bgBorder: true,
  bgRadius: true,
  bgPaddingX: true,
  bgPaddingY: true,
  bgBlur: true,
  bgShadow: true,
  align: true,
  // P1 text reveals, highlights & outlined display type
  reveal: true,
  revealStaggerMs: true,
  revealDurationFrames: true,
  revealCaret: true,
  revealStartFrame: true,
  highlights: true,
  strokeWidth: true,
  strokeColor: true,
  fillTransparent: true,
  maxWidth: true,
  // P1 solid gradient & pattern
  gradient: true,
  pattern: true,
  patternColor: true,
  patternSize: true,
  patternOpacity: true,
};

/**
 * Authored text / solid adds — no pool assetId. Props land at creation so one
 * edit_item.adds entry can place a titled lower-third or solid fill.
 */
export function validateAuthoredAdd(
  state: TimelineState,
  entry: Record<string, unknown>,
): OpResult {
  const type = String(entry.type ?? '');
  if (!AUTHORED_ADD_KINDS.has(type)) {
    return { error: `authored add type not supported: ${type}`, supported: [...AUTHORED_ADD_KINDS] };
  }
  const unknown = rejectUnknownFields(entry, AUTHORED_ADD_KEYS);
  if (unknown) return { error: unknown };
  if (entry.assetId !== undefined) {
    return { error: `${type} is authored — do not pass assetId; set text/color/name props directly` };
  }
  const track = resolveTrackId(state, entry.track ?? entry.trackId ?? 'V1', 'video')
    ?? defaultTrackId(state, 'video');
  if (!track) return { error: 'no video track for placement — create one first with edit_track action=create json={"trackType":"video"}' };
  const startFrame = finiteNum(entry.startFrame) ?? finiteNum(entry.fromFrame);
  const durationInFrames = finiteNum(entry.durationInFrames);
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
  if (type === 'solid') {
    const color = isHexColor(entry.color) ? entry.color.trim() : '#1a1a1a';
    const gradient = typeof entry.gradient === 'string' && entry.gradient.trim() ? entry.gradient.trim() : undefined;
    const pattern = entry.pattern === 'none' || entry.pattern === 'grid' || entry.pattern === 'dots'
      ? entry.pattern
      : undefined;
    const patternColor = typeof entry.patternColor === 'string' && entry.patternColor.trim() ? entry.patternColor.trim() : undefined;
    const patternSize = finiteNum(entry.patternSize);
    const patternOpacity = finiteNum(entry.patternOpacity);
    return {
      ok: true,
      kind: 'solid',
      plan: 'addSolid',
      track,
      color,
      ...(gradient ? { gradient } : {}),
      ...(pattern ? { pattern } : {}),
      ...(patternColor ? { patternColor } : {}),
      ...(patternSize !== undefined && patternSize > 0 ? { patternSize } : {}),
      ...(patternOpacity !== undefined && patternOpacity >= 0 && patternOpacity <= 1 ? { patternOpacity } : {}),
      ...(name ? { name } : {}),
      ...(startFrame !== undefined ? { startFrame: Math.max(0, Math.round(startFrame)) } : {}),
      ...(durationInFrames !== undefined && durationInFrames > 0
        ? { durationInFrames: Math.round(durationInFrames) }
        : {}),
    };
  }
  const text = typeof entry.text === 'string' && entry.text.trim() ? entry.text.trim() : 'Text';
  const color = isHexColor(entry.color) ? entry.color.trim() : '#ffffff';
  const fontSize = finiteNum(entry.fontSize);
  const fontWeight = finiteNum(entry.fontWeight);
  const fontFamily = typeof entry.fontFamily === 'string' && entry.fontFamily.trim() ? entry.fontFamily.trim() : undefined;
  const fontStyle = entry.fontStyle === 'italic' || entry.fontStyle === 'normal' ? entry.fontStyle : undefined;
  const letterSpacing = finiteNum(entry.letterSpacing)
    ?? (typeof entry.letterSpacing === 'string' && entry.letterSpacing.trim() ? entry.letterSpacing.trim() : undefined);
  const lineHeight = finiteNum(entry.lineHeight);
  const textShadow = typeof entry.textShadow === 'string' ? entry.textShadow.trim() : undefined;
  const bgColor = typeof entry.bgColor === 'string' && entry.bgColor.trim() ? entry.bgColor.trim() : undefined;
  const bgBorder = typeof entry.bgBorder === 'string' ? entry.bgBorder.trim() : undefined;
  const bgRadius = finiteNum(entry.bgRadius);
  const bgPaddingX = finiteNum(entry.bgPaddingX);
  const bgPaddingY = finiteNum(entry.bgPaddingY);
  const bgBlur = finiteNum(entry.bgBlur);
  const bgShadow = typeof entry.bgShadow === 'string' ? entry.bgShadow.trim() : undefined;
  const hasBgProp = bgColor !== undefined || bgBorder !== undefined || bgRadius !== undefined
    || bgPaddingX !== undefined || bgPaddingY !== undefined || bgBlur !== undefined || bgShadow !== undefined;
  const bgEnabled = typeof entry.bgEnabled === 'boolean'
    ? entry.bgEnabled
    : (hasBgProp ? true : undefined);
  const align = entry.align === 'left' || entry.align === 'right' || entry.align === 'center'
    ? entry.align
    : 'center';
  const reveal = entry.reveal === 'none' || entry.reveal === 'words' || entry.reveal === 'lines' || entry.reveal === 'typewriter'
    ? entry.reveal
    : undefined;
  const revealStaggerMs = finiteNum(entry.revealStaggerMs);
  const revealDurationFrames = finiteNum(entry.revealDurationFrames);
  const revealCaret = typeof entry.revealCaret === 'boolean' ? entry.revealCaret : undefined;
  const revealStartFrame = finiteNum(entry.revealStartFrame);
  const highlights = Array.isArray(entry.highlights) ? entry.highlights : undefined;
  const strokeWidth = finiteNum(entry.strokeWidth);
  const strokeColor = typeof entry.strokeColor === 'string' && entry.strokeColor.trim() ? entry.strokeColor.trim() : undefined;
  const fillTransparent = typeof entry.fillTransparent === 'boolean' ? entry.fillTransparent : undefined;
  const maxWidth = finiteNum(entry.maxWidth);
  return {
    ok: true,
    kind: 'text',
    plan: 'addText',
    track,
    text,
    color,
    align,
    ...(name ? { name } : {}),
    ...(fontSize !== undefined && fontSize > 0 ? { fontSize } : {}),
    ...(fontWeight !== undefined && fontWeight > 0 ? { fontWeight } : {}),
    ...(fontFamily ? { fontFamily } : {}),
    ...(fontStyle ? { fontStyle } : {}),
    ...(letterSpacing !== undefined ? { letterSpacing } : {}),
    ...(lineHeight !== undefined && lineHeight > 0 ? { lineHeight } : {}),
    ...(textShadow !== undefined ? { textShadow } : {}),
    ...(bgEnabled !== undefined ? { bgEnabled } : {}),
    ...(bgColor !== undefined ? { bgColor } : {}),
    ...(bgBorder !== undefined ? { bgBorder } : {}),
    ...(bgRadius !== undefined && bgRadius >= 0 ? { bgRadius } : {}),
    ...(bgPaddingX !== undefined && bgPaddingX >= 0 ? { bgPaddingX } : {}),
    ...(bgPaddingY !== undefined && bgPaddingY >= 0 ? { bgPaddingY } : {}),
    ...(bgBlur !== undefined && bgBlur >= 0 ? { bgBlur } : {}),
    ...(bgShadow !== undefined ? { bgShadow } : {}),
    ...(reveal !== undefined ? { reveal } : {}),
    ...(revealStaggerMs !== undefined && revealStaggerMs >= 0 ? { revealStaggerMs } : {}),
    ...(revealDurationFrames !== undefined && revealDurationFrames > 0 ? { revealDurationFrames } : {}),
    ...(revealCaret !== undefined ? { revealCaret } : {}),
    ...(revealStartFrame !== undefined && revealStartFrame >= 0 ? { revealStartFrame } : {}),
    ...(highlights !== undefined ? { highlights } : {}),
    ...(strokeWidth !== undefined && strokeWidth >= 0 ? { strokeWidth } : {}),
    ...(strokeColor !== undefined ? { strokeColor } : {}),
    ...(fillTransparent !== undefined ? { fillTransparent } : {}),
    ...(maxWidth !== undefined && maxWidth > 0 ? { maxWidth } : {}),
    ...(startFrame !== undefined ? { startFrame: Math.max(0, Math.round(startFrame)) } : {}),
    ...(durationInFrames !== undefined && durationInFrames > 0
      ? { durationInFrames: Math.round(durationInFrames) }
      : {}),
  };
}
