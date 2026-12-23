import type { CSSProperties } from 'react';
import { getSafeZonePreset, type SafeZonePresetId } from '../geometry/safeZones';
import type { LayoutPreflightWarning } from '../editor/captionAnchor';

const frame = (inset: string, opacity: number): CSSProperties => ({
  position: 'absolute',
  inset,
  boxSizing: 'border-box',
  border: `0.5px dashed rgba(255,255,255,${opacity})`,
  borderRadius: 2,
});

const centerLine: CSSProperties = {
  position: 'absolute',
  background: 'rgba(255,255,255,0.18)',
};

const dangerShade: CSSProperties = {
  position: 'absolute',
  background: 'rgba(239, 68, 68, 0.16)',
};

/** Editor-only title/action & social platform safety guides; never rendered into the export. */
export function SafeZoneOverlay({ preset = 'broadcast', warnings }: {
  preset?: SafeZonePresetId;
  warnings?: readonly LayoutPreflightWarning[];
}) {
  const warningBadge = warnings && warnings.length > 0 ? (
    <div
      data-safe-zone-warnings={warnings.length}
      style={{
        position: 'absolute',
        top: 8,
        right: 8,
        maxWidth: '46%',
        padding: '4px 8px',
        borderRadius: 4,
        background: 'rgba(180, 35, 90, 0.88)',
        color: '#FFFFFF',
        fontSize: 10.5,
        fontWeight: 600,
        lineHeight: 1.35,
      }}
    >
      {warnings.slice(0, 2).map((w, i) => <div key={i}>{w.message}</div>)}
      {warnings.length > 2 && <div>+{warnings.length - 2} more</div>}
    </div>
  ) : null;

  if (preset === 'broadcast') {
    return (
      <div aria-hidden="true" data-safe-zone-preset="broadcast" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
        <div style={frame('5%', 0.55)} />
        <div style={frame('10%', 0.35)} />
        <div style={{ ...centerLine, left: '50%', top: '46%', width: 1, height: '8%' }} />
        <div style={{ ...centerLine, top: '50%', left: '46%', height: 1, width: '8%' }} />
        {warningBadge}
      </div>
    );
  }

  const info = getSafeZonePreset(preset);
  const topPct = `${(info.margins.top * 100).toFixed(1)}%`;
  const bottomPct = `${(info.margins.bottom * 100).toFixed(1)}%`;
  const leftPct = `${(info.margins.left * 100).toFixed(1)}%`;
  const rightPct = `${(info.margins.right * 100).toFixed(1)}%`;

  return (
    <div aria-hidden="true" data-safe-zone-preset={info.id} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
      {/* Shaded platform UI chrome danger zones */}
      <div style={{ ...dangerShade, top: 0, left: 0, right: 0, height: topPct }} />
      <div style={{ ...dangerShade, bottom: 0, left: 0, right: 0, height: bottomPct }} />
      <div style={{ ...dangerShade, top: topPct, bottom: bottomPct, right: 0, width: rightPct }} />
      <div style={{ ...dangerShade, top: topPct, bottom: bottomPct, left: 0, width: leftPct }} />
      {/* Unobstructed safe-area frame */}
      <div style={{
        position: 'absolute',
        top: topPct,
        right: rightPct,
        bottom: bottomPct,
        left: leftPct,
        boxSizing: 'border-box',
        border: '1px dashed rgba(255,255,255,0.7)',
        borderRadius: 4,
      }}>
        <span style={{
          position: 'absolute',
          top: 4,
          left: 6,
          fontSize: 10,
          fontWeight: 600,
          letterSpacing: '0.02em',
          color: 'rgba(255,255,255,0.82)',
          textShadow: '0 1px 3px rgba(0,0,0,0.8)',
        }}>
          {info.label} safe
        </span>
      </div>
      {warningBadge}
    </div>
  );
}
