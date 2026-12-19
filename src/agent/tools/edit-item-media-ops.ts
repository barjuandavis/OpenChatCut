import type { MediaAsset, TimelineItem, TimelineState } from '../../editor/types';
import { rejectUnknownFields } from './edit-item-fields';

type OpResult = Record<string, unknown>;

const finiteNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const MEDIA_OP_UPDATE_KEYS: Record<string, true> = {
  type: true,
  itemId: true,
  id: true,
  operation: true,
  assetId: true,
  src: true,
  name: true,
  durationInFrames: true,
  width: true,
  height: true,
  sourceFilename: true,
  allowShorter: true,
};

function findItem(items: TimelineItem[], id: unknown): TimelineItem | null {
  const q = String(id ?? '');
  if (!q) return null;
  return items.find((it) => it.id === q || it.id.startsWith(q)) ?? null;
}

function findAsset(assets: readonly MediaAsset[] | undefined, id: unknown): MediaAsset | null {
  const q = String(id ?? '').trim();
  if (!q || !assets?.length) return null;
  return assets.find((asset) => asset.id === q || asset.id.startsWith(q)) ?? null;
}

/** Clip-level replace_media (bake shell) or relink_media (file-backed only). */
export function validateMediaSourceUpdate(
  state: TimelineState,
  entry: Record<string, unknown>,
  assets?: readonly MediaAsset[],
): OpResult {
  const op = String(entry.operation ?? '');
  if (op !== 'replace_media' && op !== 'relink_media') {
    return {
      ok: false,
      error: `update operation not supported: ${op}`,
      code: 'unknown-operation',
      supported: ['slip', 'replace_media', 'relink_media'],
    };
  }
  const unknown = rejectUnknownFields(entry, MEDIA_OP_UPDATE_KEYS);
  if (unknown) return { error: unknown, code: 'unknown-field' };
  const itemRef = entry.itemId ?? entry.id;
  const item = findItem(state.items, itemRef);
  if (!item) {
    return { ok: false, error: `item not found: ${String(itemRef ?? '')}`, code: 'unknown-item' };
  }
  const assetRef = typeof entry.assetId === 'string' && entry.assetId.trim() ? entry.assetId.trim() : undefined;
  const poolAsset = assetRef ? findAsset(assets ?? state.assets, assetRef) : null;
  if (assetRef && !poolAsset) {
    return { ok: false, error: `asset not found: ${assetRef}`, code: 'unknown-asset' };
  }
  const src = String(entry.src ?? poolAsset?.src ?? '').trim();
  if (!src) return { error: `${op} requires src or assetId (replacement media path, URL, or pool asset id)` };
  if (src.startsWith('blob:') || src.startsWith('file:')) {
    return { error: 'src must be a project media path or https URL, not a blob:/file: URL' };
  }
  if (op === 'replace_media') {
    return {
      ok: true,
      plan: 'replaceMedia',
      kind: item.kind,
      itemId: item.id,
      src,
      note: 'Replaces the clip with a video shell at the same track/start/duration (MG/text bake path); effects/transform are dropped.',
    };
  }
  if (item.kind === 'motion-graphic' || item.kind === 'text' || item.kind === 'solid') {
    return { error: 'relink_media is for file-backed clips (video/audio/image/gif/svg); use replace_media to bake MG/text into video' };
  }
  const name = typeof entry.name === 'string' && entry.name.trim()
    ? entry.name.trim()
    : poolAsset?.name;
  const sourceFilename = typeof entry.sourceFilename === 'string' && entry.sourceFilename.trim()
    ? entry.sourceFilename.trim()
    : poolAsset?.sourceFilename;
  const durationInFrames = finiteNum(entry.durationInFrames) ?? poolAsset?.durationInFrames;
  const width = finiteNum(entry.width) ?? poolAsset?.width;
  const height = finiteNum(entry.height) ?? poolAsset?.height;
  if ((item.kind === 'video' || item.kind === 'audio')
    && durationInFrames !== undefined
    && durationInFrames > 0
    && Math.floor(durationInFrames) < item.durationInFrames
    && entry.allowShorter !== true) {
    return {
      ok: false,
      code: 'replacement-too-short',
      error: `replacement media (${Math.floor(durationInFrames)} frames) is shorter than clip duration (${item.durationInFrames} frames); pass allowShorter:true to shorten the clip to fit`,
      itemId: item.id,
      clipDurationInFrames: item.durationInFrames,
      replacementDurationInFrames: Math.floor(durationInFrames),
    };
  }
  return {
    ok: true,
    plan: 'relinkMedia',
    kind: item.kind,
    itemId: item.id,
    src,
    ...(poolAsset ? { assetId: poolAsset.id } : {}),
    ...(name ? { name } : {}),
    ...(sourceFilename ? { sourceFilename } : {}),
    ...(durationInFrames !== undefined && durationInFrames > 0 ? { durationInFrames: Math.round(durationInFrames) } : {}),
    ...(width !== undefined && width > 0 ? { width: Math.round(width) } : {}),
    ...(height !== undefined && height > 0 ? { height: Math.round(height) } : {}),
    note: 'Clip-only relink: keeps clip track, start, and duration (detaches former pool master). Prefer manage_media_pool relink_asset to update pool + all linked clips.',
  };
}
