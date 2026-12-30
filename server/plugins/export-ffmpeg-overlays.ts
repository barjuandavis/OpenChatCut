// Which moving graphics Chromium may draw on their own, for FFmpeg to lay over the video.
import type { TimelineItem } from '../../src/editor/types.ts';
import { validateGraphicInstance } from '../../src/graphic-host/validate.ts';

/** Share of the exported frames that may be drawn as overlays before a full browser render is the better deal. */
const DEFAULT_OVERLAY_RATIO = 0.25;

/** On top of the fields every fast clip may use: what ClipWrapper and the graphic layers draw by themselves. */
const OVERLAY_ITEM_FIELDS = new Set([
  'code', 'graphic', 'templateId', 'designDurationInFrames', 'entrance', 'exit', 'focusWindows', 'filters', 'zoom',
]);

/** TextLayer blurs the picture behind an enabled background by default, which nothing drawn alone can do. */
export function textBlursBackdrop({ props = {} }: TimelineItem): boolean {
  return Boolean(props.bgEnabled) && Number(props.bgBlur ?? 20) > 0;
}

/** Null when the clip looks the same drawn alone on a transparent canvas, otherwise why it may not. */
export function overlayBlocker(item: TimelineItem, isPlainField: (key: string, value: unknown) => boolean): string | null {
  const label = `${item.kind} clip ${item.id}`;
  for (const [key, value] of Object.entries(item)) {
    if (!OVERLAY_ITEM_FIELDS.has(key) && !isPlainField(key, value)) return `${label} uses ${key}`;
  }
  if (item.kind === 'text' && textBlursBackdrop(item)) return `${label} blurs its backdrop`;
  // Template code can do anything, and no scan of its text can rule that out. It never runs beside a graphic.
  if (item.kind === 'motion-graphic' && !item.graphic) return `${label} runs template code`;
  const graphic = item.graphic && validateGraphicInstance(item.graphic);
  if (graphic && !graphic.ok) return `${label} has an invalid graphic: ${graphic.issues[0]?.message}`;
  // ponytail: a text scan of everything the clip draws, sanitized as the renderer does it. It can refuse
  // a harmless clip that merely mentions these words, which only costs speed.
  const content = JSON.stringify([graphic?.value, item.props, item.transform]);
  if (/backdrop-?filter/i.test(content)) return `${label} filters its backdrop`;
  if (/mix-?blend/i.test(content)) return `${label} blends with the picture below`;
  if (/<\s*(?:video|audio)\b/i.test(content)) return `${label} plays media`;
  return null;
}

/** Most overlay frames one export may draw. OPENCHATCUT_FAST_EXPORT_OVERLAY_RATIO overrides the share; 0 turns overlays off. */
export function overlayFrameLimit(totalFrames: number): number {
  const ratio = Number(process.env.OPENCHATCUT_FAST_EXPORT_OVERLAY_RATIO || DEFAULT_OVERLAY_RATIO);
  return totalFrames * (ratio >= 0 ? ratio : DEFAULT_OVERLAY_RATIO);
}
