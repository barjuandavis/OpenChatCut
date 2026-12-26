import { t } from '../../i18n/locale';
import { theme } from '../../theme';
import type { PreviewSnapGuides } from './previewSnap';
import {
  previewEdgeMidpoints,
  type PreviewCandidateGeometry,
  type PreviewPoint,
  type PreviewScaleEdge,
  type PreviewSize,
} from './previewTransform';

export const previewPercentPosition = (point: PreviewPoint, canvas: PreviewSize) => ({
  left: `${point.x / canvas.width * 100}%`,
  top: `${point.y / canvas.height * 100}%`,
});

/** Corner (scale) and edge (crop) handles of the selection box. */
export function PreviewResizeHandles({ corners, canvas }: {
  corners: PreviewCandidateGeometry['corners'];
  canvas: PreviewSize;
}) {
  const edgeMidpoints = previewEdgeMidpoints(corners);
  const edgeHandles: Array<{ edge: PreviewScaleEdge; label: string }> = [
    { edge: 'n', label: t('Crop top edge (drag in to cover the top)') },
    { edge: 's', label: t('Crop bottom edge (drag in to cover the bottom)') },
    { edge: 'e', label: t('Crop right edge (drag in to cover the right side)') },
    { edge: 'w', label: t('Crop left edge (drag in to cover the left side)') },
  ];
  return (
    <>
      {corners.map((point, index) => (
        <button
          key={index}
          type="button"
          className={`cc-preview-transform-handle cc-preview-transform-scale cc-preview-transform-scale-${index}`}
          data-preview-handle={`scale-${index}`}
          aria-label={t('Scale clip proportionally from corner {n}', { n: index + 1 })}
          style={previewPercentPosition(point, canvas)}
        />
      ))}
      {edgeHandles.map(({ edge, label }) => (
        <button
          key={edge}
          type="button"
          className={`cc-preview-transform-handle cc-preview-transform-crop cc-preview-transform-crop-${edge}`}
          data-preview-handle={`crop-${edge}`}
          aria-label={label}
          style={previewPercentPosition(edgeMidpoints[edge], canvas)}
        />
      ))}
    </>
  );
}

/** 1px hairlines on the canvas edge or center the dragged clip is locked to. */
export function PreviewSnapGuideLines({ guides, canvas }: { guides: PreviewSnapGuides; canvas: PreviewSize }) {
  // The far edge is pulled in by its own width so the line stays inside the frame.
  const offset = (guide: number, size: number) => (guide >= size ? 'calc(100% - 1px)' : `${guide / size * 100}%`);
  const line = { position: 'absolute', zIndex: 2, background: theme.accent, pointerEvents: 'none' } as const;
  return (
    <>
      {guides.x !== undefined && (
        <div aria-hidden data-preview-snap-guide="x" style={{ ...line, left: offset(guides.x, canvas.width), top: 0, bottom: 0, width: 1 }} />
      )}
      {guides.y !== undefined && (
        <div aria-hidden data-preview-snap-guide="y" style={{ ...line, top: offset(guides.y, canvas.height), left: 0, right: 0, height: 1 }} />
      )}
    </>
  );
}
