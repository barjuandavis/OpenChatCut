import type { GraphicInstance } from '../graphic-host/types';
import { reconcileGraphicRevision, type DroppedOverride } from '../graphic-host/overrides';
import { timelineItemAssetId } from './mediaAssetUsage';
import { sourceRevisionOf } from './mediaSourceRevision';
import type { MediaAsset, TimelineItem } from './types';

/** The snapshot a newly placed clip carries, or undefined for legacy code graphics. */
export function graphicFromAsset(asset: Pick<MediaAsset, 'graphicSpec' | 'graphicRevision'>): GraphicInstance | undefined {
  return asset.graphicSpec && { definition: asset.graphicSpec, definitionRevision: asset.graphicRevision };
}

/** Replaces whole top-level keys. A key present with `undefined` or an empty map is removed. */
export function patchGraphicInstance(graphic: GraphicInstance, patch: Partial<GraphicInstance>): GraphicInstance {
  const { definition = graphic.definition, ...rest } = { ...graphic, ...patch };
  return { definition, ...Object.fromEntries(Object.entries(rest).filter(([, value]) => (
    value !== undefined && !(typeof value === 'object' && Object.keys(value).length === 0)
  ))) };
}

export type GraphicSyncResult =
  | { ok: true; item: TimelineItem; dropped: DroppedOverride[] }
  | { ok: false; error: string };

/** Moves a placed clip to its pool asset's current definition, keeping compatible human overrides. */
export function syncGraphicItem(item: TimelineItem | undefined, assets: readonly MediaAsset[]): GraphicSyncResult {
  if (!item) return { ok: false, error: 'The clip no longer exists' };
  const assetId = timelineItemAssetId(item, assets);
  const asset = assets.find((candidate) => candidate.id === assetId);
  if (!asset?.graphicSpec) return { ok: false, error: `"${item.name}" has no graphic asset in the media pool` };
  const sourceRevision = sourceRevisionOf(asset);
  try {
    const { instance, diagnostics } = reconcileGraphicRevision(
      item.graphic ?? { definition: asset.graphicSpec }, asset.graphicSpec, asset.graphicRevision ?? sourceRevision,
    );
    return { ok: true, item: { ...item, graphic: instance, sourceRevision }, dropped: diagnostics };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
