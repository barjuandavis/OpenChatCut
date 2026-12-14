export type SafeZonePresetId = 'broadcast' | 'tiktok' | 'instagram-reels' | 'youtube-shorts';

export interface NormalizedRect {
  /** Left edge as fraction of canvas width (0..1). */
  x: number;
  /** Top edge as fraction of canvas height (0..1). */
  y: number;
  /** Width as fraction of canvas width (0..1). */
  width: number;
  /** Height as fraction of canvas height (0..1). */
  height: number;
}

export interface SafeZoneMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface SafeZonePreset {
  id: SafeZonePresetId;
  label: string;
  aspectHint: string;
  margins: SafeZoneMargins;
  safeRect: NormalizedRect;
  notes: string;
}

function makePreset(
  id: SafeZonePresetId,
  label: string,
  aspectHint: string,
  margins: SafeZoneMargins,
  notes: string,
): SafeZonePreset {
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    id,
    label,
    aspectHint,
    margins,
    safeRect: {
      x: round(margins.left),
      y: round(margins.top),
      width: round(Math.max(0, 1 - margins.left - margins.right)),
      height: round(Math.max(0, 1 - margins.top - margins.bottom)),
    },
    notes,
  };
}

export const SAFE_ZONE_PRESETS: readonly SafeZonePreset[] = [
  makePreset(
    'broadcast',
    'Broadcast',
    'any',
    { top: 0.1, right: 0.1, bottom: 0.1, left: 0.1 },
    'Standard 10% title-safe (5% action-safe) broadcast guide.',
  ),
  makePreset(
    'tiktok',
    'TikTok',
    '9:16',
    { top: 0.11, right: 0.16, bottom: 0.22, left: 0.04 },
    'Avoids top tabs/status bar, right engagement rail (like/comment/share), and bottom caption/audio/nav bar.',
  ),
  makePreset(
    'instagram-reels',
    'Instagram Reels',
    '9:16',
    { top: 0.11, right: 0.15, bottom: 0.24, left: 0.04 },
    'Avoids top camera/header chrome, right action stack, and bottom profile/caption/audio overlay.',
  ),
  makePreset(
    'youtube-shorts',
    'YouTube Shorts',
    '9:16',
    { top: 0.10, right: 0.15, bottom: 0.21, left: 0.04 },
    'Avoids top search/menu icons, right like/dislike/comment/share rail, and bottom channel/title/nav bar.',
  ),
];

export const SAFE_ZONE_PRESET_IDS: readonly SafeZonePresetId[] = SAFE_ZONE_PRESETS.map((p) => p.id);

const ALIAS_MAP: Record<string, SafeZonePresetId> = {
  broadcast: 'broadcast',
  title: 'broadcast',
  tiktok: 'tiktok',
  'instagram-reels': 'instagram-reels',
  reels: 'instagram-reels',
  instagram: 'instagram-reels',
  ig: 'instagram-reels',
  'youtube-shorts': 'youtube-shorts',
  shorts: 'youtube-shorts',
  youtube: 'youtube-shorts',
  yt: 'youtube-shorts',
};

export function resolveSafeZonePresetId(raw: unknown): SafeZonePresetId | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return ALIAS_MAP[key] ?? null;
}

export function getSafeZonePreset(id: SafeZonePresetId): SafeZonePreset {
  return SAFE_ZONE_PRESETS.find((p) => p.id === id) ?? SAFE_ZONE_PRESETS[0]!;
}

export function safeZoneBoundsForCanvas(id: SafeZonePresetId, width: number, height: number) {
  const preset = getSafeZonePreset(id);
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  return {
    ...preset,
    canvas: { width: w, height: h },
    safePixels: {
      x: Math.round(preset.safeRect.x * w),
      y: Math.round(preset.safeRect.y * h),
      width: Math.round(preset.safeRect.width * w),
      height: Math.round(preset.safeRect.height * h),
    },
  };
}

/** Clamp/intersect a normalized box [0..1] to stay within a platform safe rect. Returns null if no usable overlap remains. */
export function clampBoxToSafeRect(
  box: NormalizedRect,
  safe: NormalizedRect,
): NormalizedRect | null {
  const x1 = Math.max(box.x, safe.x);
  const y1 = Math.max(box.y, safe.y);
  const x2 = Math.min(box.x + box.width, safe.x + safe.width);
  const y2 = Math.min(box.y + box.height, safe.y + safe.height);
  if (x2 > x1 + 0.05 && y2 > y1 + 0.05) {
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }
  return null;
}
