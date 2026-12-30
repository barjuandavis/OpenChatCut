import { collectReferencedFontFaces } from '../fonts/projectFonts';
import { graphicFontKey } from '../graphic-host/renderer';
import { normalizeGraphicInstance } from '../graphic-host/structure';
import type { GraphicFontSpec } from '../graphic-host/types';
import type { TimelineState } from './types';

/** Font files declared by the graphics on a timeline, one list per graphic: families are scoped to it. */
export function graphicFontsOf(state: TimelineState): GraphicFontSpec[][] {
  return state.items.flatMap((item) => {
    const fonts = item.graphic && normalizeGraphicInstance(item.graphic).definition.fonts;
    return fonts?.length ? [fonts] : [];
  });
}

export function timelineReadinessKey(state: TimelineState, dependencies: readonly TimelineState[] = []): string {
  const states = [state, ...dependencies];
  const templates = states.flatMap((entry) => entry.items
    .filter((item) => item.kind === 'motion-graphic' && item.code)
    .map((item) => item.code as string));
  const graphicFonts = states.flatMap(graphicFontsOf).map((fonts) => fonts.map(graphicFontKey));
  return JSON.stringify([states.flatMap(collectReferencedFontFaces), templates, graphicFonts]);
}
