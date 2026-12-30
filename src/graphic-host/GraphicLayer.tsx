import { useLayoutEffect, useRef, useState } from 'react';
import { useCurrentFrame, useRemotionEnvironment, useVideoConfig } from 'remotion';
import { mountGraphic, type GraphicRenderer } from './renderer';
import type { GraphicInstance } from './types';

/** Hosts one graphic on Remotion's frame clock. The parent supplies the positioned design box. */
export function GraphicLayer({ graphic }: { graphic: GraphicInstance }) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { isRendering } = useRemotionEnvironment();
  const hostRef = useRef<HTMLDivElement>(null);
  const mounted = useRef<{ renderer: GraphicRenderer; instance: GraphicInstance } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A layout effect runs before the browser paints and before an export captures the frame.
  useLayoutEffect(() => {
    try {
      const current = mounted.current;
      // Exports rebuild the DOM for every frame, so no raster state can leak between frames.
      if (isRendering || current?.renderer.definition !== graphic.definition) {
        mounted.current = { renderer: mountGraphic(hostRef.current!, graphic), instance: graphic };
      } else if (current.instance !== graphic) {
        current.renderer.update(graphic);
        current.instance = graphic;
      }
      mounted.current!.renderer.renderAt((frame / fps) * 1000);
      setError(null);
    } catch (reason) {
      // An export must fail rather than ship an error message or a missing graphic.
      if (isRendering) throw reason;
      mounted.current = null;
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, [frame, fps, graphic, isRendering]);

  return (
    <>
      <div ref={hostRef} style={{ position: 'absolute', inset: 0, visibility: error ? 'hidden' : undefined }} />
      {error && <div style={{ position: 'absolute', inset: 0, color: '#f88', fontFamily: 'monospace', fontSize: 20, padding: 40, whiteSpace: 'pre-wrap' }}>{`Graphic error:\n${error}`}</div>}
    </>
  );
}
