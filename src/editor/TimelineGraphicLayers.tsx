import { useContext, type CSSProperties, type ReactNode } from 'react';
import { AbsoluteFill, Internals } from 'remotion';
import { GraphicLayer } from '../graphic-host/GraphicLayer';
import { getCompiledTemplate } from '../template-host';
import type { AspectFit, TimelineItem, Watermark } from './types';
import { VisualClipSurface } from './TimelineMediaLayer';
import { fontFamilyCss } from '../fonts/googleFontCatalog';
import { motionGraphicTime } from './motionGraphicTime';
import { easeProgress } from './keyframes';

export interface TextHighlightSpec {
  phrase: string;
  startFrame: number;
  durationFrames?: number;
  color?: string;
}

function useSafeFrameAndFps(explicitFrame?: number, explicitFps?: number): { frame: number; fps: number } {
  const seq = useContext(Internals.SequenceContext);
  let timeline: { frame?: Record<string, number> } | undefined;
  try {
    timeline = Internals.Timeline.useTimelineContext();
  } catch {
    timeline = undefined;
  }
  const comp = useContext(Internals.CompositionManager);
  const frameMap = timeline?.frame;
  const rawTimelineFrame = frameMap && typeof frameMap === 'object'
    ? (Object.values(frameMap)[0] ?? 0)
    : 0;
  const frame = explicitFrame ?? Math.max(0, rawTimelineFrame - (seq?.cumulatedFrom ?? 0));
  const fps = explicitFps ?? comp?.compositions?.[0]?.fps ?? 30;
  return { frame, fps: fps > 0 ? fps : 30 };
}

function solidPatternStyle(props: Record<string, unknown>): CSSProperties | null {
  const pattern = props.pattern;
  if (pattern !== 'grid' && pattern !== 'dots') return null;
  const color = typeof props.patternColor === 'string' && props.patternColor.trim()
    ? props.patternColor.trim()
    : 'rgba(47, 91, 234, 0.15)';
  const size = Math.max(8, Number(props.patternSize ?? (pattern === 'grid' ? 96 : 32)));
  const opacity = Math.max(0, Math.min(1, Number(props.patternOpacity ?? 1)));
  if (pattern === 'grid') {
    return {
      backgroundImage: `linear-gradient(to right, ${color} 1px, transparent 1px), linear-gradient(to bottom, ${color} 1px, transparent 1px)`,
      backgroundSize: `${size}px ${size}px`,
      opacity,
    };
  }
  return {
    backgroundImage: `radial-gradient(${color} 1.5px, transparent 1.5px)`,
    backgroundSize: `${size}px ${size}px`,
    opacity,
  };
}

export function SolidLayer({ item, canvasW, canvasH, borderRadius }: {
  item: TimelineItem;
  canvasW: number;
  canvasH: number;
  borderRadius: number;
}) {
  const props = item.props ?? {};
  const color = String(props.color ?? '#1a1a1a');
  const gradient = typeof props.gradient === 'string' && props.gradient.trim() ? props.gradient.trim() : '';
  const patternStyle = solidPatternStyle(props);
  return (
    <VisualClipSurface item={item} fit="cover" canvasW={canvasW} canvasH={canvasH} borderRadius={borderRadius}>
      <AbsoluteFill style={{ background: gradient || color }} />
      {patternStyle && <AbsoluteFill style={patternStyle} />}
    </VisualClipSurface>
  );
}

export function WatermarkLayer({ watermark, canvasH }: { watermark: Watermark; canvasH: number }) {
  const style: React.CSSProperties = {
    position: 'absolute',
    color: '#ffffff',
    opacity: Math.max(0, Math.min(1, watermark.opacity)),
    fontSize: Math.round(canvasH * 0.035),
    fontWeight: 700,
    fontFamily: 'Geist, system-ui, -apple-system, sans-serif',
    textShadow: '0 2px 8px rgba(0,0,0,0.6)',
    whiteSpace: 'nowrap',
  };
  const pad = Math.round(canvasH * 0.04);
  if (watermark.position[0] === 't') style.top = pad;
  else style.bottom = pad;
  if (watermark.position[1] === 'l') style.left = pad;
  else style.right = pad;
  return <AbsoluteFill style={{ pointerEvents: 'none' }}><div style={style}>{watermark.text}</div></AbsoluteFill>;
}

function parseHighlights(raw: unknown): TextHighlightSpec[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const e = entry as Record<string, unknown>;
    const phrase = typeof e.phrase === 'string' ? e.phrase : '';
    const startFrame = typeof e.startFrame === 'number' && Number.isFinite(e.startFrame) ? e.startFrame : 0;
    if (!phrase) return [];
    return [{
      phrase,
      startFrame,
      durationFrames: typeof e.durationFrames === 'number' && e.durationFrames > 0 ? e.durationFrames : 21,
      color: typeof e.color === 'string' && e.color.trim() ? e.color.trim() : '#C3D2FF',
    }];
  });
}

function renderWithHighlights(text: string, highlights: readonly TextHighlightSpec[], frame: number): ReactNode {
  if (!highlights.length || !text) return text;
  type Segment = { text: string; highlight?: TextHighlightSpec };
  let segments: Segment[] = [{ text }];
  for (const hl of highlights) {
    const next: Segment[] = [];
    for (const seg of segments) {
      if (seg.highlight || !seg.text.includes(hl.phrase)) {
        next.push(seg);
        continue;
      }
      const idx = seg.text.indexOf(hl.phrase);
      if (idx > 0) next.push({ text: seg.text.slice(0, idx) });
      next.push({ text: hl.phrase, highlight: hl });
      const after = seg.text.slice(idx + hl.phrase.length);
      if (after) next.push({ text: after });
    }
    segments = next;
  }
  return segments.map((seg, i) => {
    if (!seg.highlight) return <span key={i}>{seg.text}</span>;
    const dur = Math.max(1, seg.highlight.durationFrames ?? 21);
    const p = frame < seg.highlight.startFrame
      ? 0
      : easeProgress((frame - seg.highlight.startFrame) / dur, 'sweep');
    return (
      <span key={i} style={{ position: 'relative', display: 'inline-block' }}>
        {p > 0 && (
          <span
            aria-hidden
            style={{
              position: 'absolute',
              left: '-0.1em',
              right: '-0.1em',
              top: '0.02em',
              bottom: '0.02em',
              background: seg.highlight.color ?? '#C3D2FF',
              borderRadius: '0.18em',
              transform: `skewX(-1.4deg) scaleX(${Math.max(0, Math.min(1, p)).toFixed(4)})`,
              transformOrigin: '0% 50%',
              zIndex: -1,
            }}
          />
        )}
        <span style={{ position: 'relative', zIndex: 1 }}>{seg.text}</span>
      </span>
    );
  });
}

function renderTextContent(
  rawText: string,
  props: Record<string, unknown>,
  frame: number,
  fps: number,
  highlights: readonly TextHighlightSpec[],
): ReactNode {
  const reveal = props.reveal === 'words' || props.reveal === 'lines' || props.reveal === 'typewriter'
    ? props.reveal
    : 'none';
  if (reveal === 'none') {
    return highlights.length ? renderWithHighlights(rawText, highlights, frame) : rawText;
  }
  const startFrame = typeof props.revealStartFrame === 'number' && Number.isFinite(props.revealStartFrame)
    ? Math.max(0, props.revealStartFrame)
    : 0;
  const elapsedFrames = frame - startFrame;
  const elapsedMs = (elapsedFrames / fps) * 1000;

  if (reveal === 'typewriter') {
    const staggerMs = Math.max(4, Number(props.revealStaggerMs ?? 16));
    const chars = elapsedMs <= 0 ? 0 : Math.min(rawText.length, Math.floor(elapsedMs / staggerMs) * 3);
    const visible = rawText.slice(0, chars);
    const showCaret = Boolean(props.revealCaret ?? true) && chars < rawText.length && elapsedFrames >= 0;
    return (
      <>
        {highlights.length ? renderWithHighlights(visible, highlights, frame) : visible}
        {showCaret && (
          <span
            aria-hidden
            style={{
              display: 'inline-block',
              width: '0.08em',
              height: '0.9em',
              marginLeft: '0.06em',
              verticalAlign: '-0.08em',
              background: '#2F5BEA',
            }}
          />
        )}
      </>
    );
  }

  const staggerMs = Math.max(0, Number(props.revealStaggerMs ?? (reveal === 'words' ? 55 : 120)));
  const durFrames = Math.max(1, Number(props.revealDurationFrames ?? 28));
  const durMs = (durFrames / fps) * 1000;
  const lines = rawText.split('\n');

  if (reveal === 'lines') {
    return lines.map((line, li) => {
      const p = easeProgress((elapsedMs - staggerMs * li) / durMs, 'editorial');
      const dy = (1 - p) * 118;
      const rot = (1 - p) * 4;
      return (
        <span key={li} style={{ display: 'block', overflow: 'hidden' }}>
          <span style={{
            display: 'inline-block',
            transform: `translateY(${dy.toFixed(2)}%) rotate(${rot.toFixed(2)}deg)`,
            transformOrigin: '0% 100%',
          }}>
            {highlights.length ? renderWithHighlights(line, highlights, frame) : line}
          </span>
        </span>
      );
    });
  }

  // reveal === 'words': clipped-up tilted word reveal (film-kit heading enter 'words')
  let wordIndex = 0;
  return lines.map((line, li) => {
    const words = line.split(' ');
    return (
      <span key={li} style={{ display: 'block' }}>
        {words.map((word, wi) => {
          const k = wordIndex++;
          const p = easeProgress((elapsedMs - staggerMs * k) / durMs, 'editorial');
          const dy = (1 - p) * 118;
          const rot = (1 - p) * 6;
          return (
            <span
              key={wi}
              style={{
                display: 'inline-block',
                overflow: 'hidden',
                verticalAlign: 'bottom',
                marginRight: wi < words.length - 1 ? '0.26em' : undefined,
              }}
            >
              <span style={{
                display: 'inline-block',
                transform: `translateY(${dy.toFixed(2)}%) rotate(${rot.toFixed(2)}deg)`,
                transformOrigin: '0% 100%',
              }}>
                {highlights.length ? renderWithHighlights(word, highlights, frame) : word}
              </span>
            </span>
          );
        })}
      </span>
    );
  });
}

export function TextLayer({ item, canvasW, canvasH, fit, frame: explicitFrame, fps: explicitFps }: {
  item: TimelineItem;
  canvasW: number;
  canvasH: number;
  fit: AspectFit;
  frame?: number;
  fps?: number;
}) {
  const { frame, fps } = useSafeFrameAndFps(explicitFrame, explicitFps);
  // Text clips carry no intrinsic raster size; defaulting the layout box to the
  // canvas keeps scale at 1. A 1920x1080 default cover-scales 1.78x on a 9:16
  // canvas and clips long lines at both edges.
  const dw = item.width ?? canvasW;
  const dh = item.height ?? canvasH;
  const scale = fit === 'cover' ? Math.max(canvasW / dw, canvasH / dh) : Math.min(canvasW / dw, canvasH / dh);
  const props = item.props ?? {};
  const align = (props.align === 'left' || props.align === 'right' ? props.align : 'center') as 'left' | 'center' | 'right';
  const justify = align === 'left' ? 'flex-start' : align === 'right' ? 'flex-end' : 'center';

  // Typography properties:
  const rawFamily = String(props.fontFamily ?? '').trim();
  const fontFamily = rawFamily ? fontFamilyCss(rawFamily, 'system-ui, -apple-system, sans-serif')
    : 'Geist, system-ui, -apple-system, sans-serif';
  const fontStyle = (props.fontStyle ? String(props.fontStyle) : 'normal') as 'normal' | 'italic';
  const fontWeight = Number(props.fontWeight ?? 700);
  const fontSize = Number(props.fontSize ?? 96);
  const color = String(props.color ?? '#ffffff');
  const letterSpacing = props.letterSpacing !== undefined
    ? (typeof props.letterSpacing === 'number' ? `${props.letterSpacing}px` : String(props.letterSpacing))
    : 'normal';
  const lineHeight = props.lineHeight !== undefined ? Number(props.lineHeight) : 1.2;
  const textShadow = props.textShadow !== undefined
    ? String(props.textShadow)
    : '0 3px 16px rgba(0,0,0,0.55)';
  const strokeWidth = typeof props.strokeWidth === 'number' && Number.isFinite(props.strokeWidth) && props.strokeWidth > 0
    ? props.strokeWidth
    : 0;
  const strokeColor = typeof props.strokeColor === 'string' && props.strokeColor.trim()
    ? props.strokeColor.trim()
    : '#2F5BEA';
  const fillTransparent = Boolean(props.fillTransparent);
  const maxWidth = typeof props.maxWidth === 'number' && Number.isFinite(props.maxWidth) && props.maxWidth > 0
    ? props.maxWidth
    : undefined;
  const highlights = parseHighlights(props.highlights);

  // Container / backdrop properties:
  const bgEnabled = Boolean(props.bgEnabled ?? false);
  const rawText = String(props.text ?? "Text");
  const content = renderTextContent(rawText, props, frame, fps, highlights);

  const textNode = (
    <div style={{
      color: fillTransparent ? 'transparent' : color,
      fontSize,
      fontWeight,
      fontStyle,
      fontFamily,
      letterSpacing,
      lineHeight,
      textAlign: align,
      textShadow: fillTransparent && props.textShadow === undefined ? 'none' : textShadow,
      whiteSpace: 'pre-wrap',
      width: bgEnabled ? undefined : '100%',
      ...(maxWidth !== undefined ? { maxWidth } : {}),
      ...(strokeWidth > 0 ? { WebkitTextStroke: `${strokeWidth}px ${strokeColor}`, paintOrder: 'stroke fill' } : {}),
    }}>
      {content}
    </div>
  );

  let body = textNode;

  if (bgEnabled) {
    const defaultBg = 'rgba(10, 15, 26, 0.85)';
    const defaultBorder = '1px solid rgba(255, 255, 255, 0.16)';
    const defaultRadius = 9999;
    const defaultPadX = 32;
    const defaultPadY = 10;
    const defaultBlur = 20;
    const defaultShadow = '0 12px 36px rgba(0, 0, 0, 0.65), 0 2px 8px rgba(0, 0, 0, 0.4)';

    const bgColor = props.bgColor !== undefined ? String(props.bgColor) : defaultBg;
    const bgBorder = props.bgBorder !== undefined ? String(props.bgBorder) : defaultBorder;
    const bgRadius = props.bgRadius !== undefined ? Number(props.bgRadius) : defaultRadius;
    const bgPaddingX = props.bgPaddingX !== undefined ? Number(props.bgPaddingX) : defaultPadX;
    const bgPaddingY = props.bgPaddingY !== undefined ? Number(props.bgPaddingY) : defaultPadY;
    const bgBlur = props.bgBlur !== undefined ? Number(props.bgBlur) : defaultBlur;
    const bgShadow = props.bgShadow !== undefined ? String(props.bgShadow) : defaultShadow;

    body = (
      <div style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: bgColor,
        backdropFilter: bgBlur > 0 ? `blur(${bgBlur}px)` : undefined,
        WebkitBackdropFilter: bgBlur > 0 ? `blur(${bgBlur}px)` : undefined,
        border: bgBorder,
        borderRadius: bgRadius,
        padding: `${bgPaddingY}px ${bgPaddingX}px`,
        boxShadow: bgShadow,
        maxWidth: '88%',
      }}>
        {textNode}
      </div>
    );
  }

  return (
    <AbsoluteFill style={{ justifyContent: 'center', alignItems: 'center', overflow: 'hidden' }}>
      <div style={{ width: dw, height: dh, flexShrink: 0, transform: `scale(${scale})`, display: 'flex', alignItems: 'center', justifyContent: justify, padding: '0 96px', boxSizing: 'border-box' }}>
        {body}
      </div>
    </AbsoluteFill>
  );
}

function MotionGraphicWindow({ item, children }: { item: TimelineItem; children: ReactNode }) {
  const parent = useContext(Internals.SequenceContext);
  const time = parent ? motionGraphicTime(parent, item) : null;
  if (!parent || !time) return <>{children}</>;
  return (
    <Internals.SequenceContext.Provider value={{ ...parent, ...time }}>
      {children}
    </Internals.SequenceContext.Provider>
  );
}

export function ItemLayer({ item, canvasW, canvasH, fit, borderRadius }: {
  item: TimelineItem;
  canvasW: number;
  canvasH: number;
  fit: AspectFit;
  borderRadius: number;
}) {
  const dw = item.width ?? 1920;
  const dh = item.height ?? 1080;
  const scale = fit === 'cover' ? Math.max(canvasW / dw, canvasH / dh) : Math.min(canvasW / dw, canvasH / dh);
  try {
    const Template = item.graphic ? null : getCompiledTemplate(item.code ?? '');
    return (
      <VisualClipSurface item={item} fit={fit} canvasW={canvasW} canvasH={canvasH} borderRadius={borderRadius}>
        <div style={{ position: 'absolute', inset: 0, display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
          <div style={{ width: dw, height: dh, position: 'relative', flexShrink: 0, transform: `scale(${scale})` }}>
            <MotionGraphicWindow item={item}>
              {Template
                ? <Template item={{ props: item.props ?? {}, width: dw, height: dh }} />
                : <GraphicLayer graphic={item.graphic!} />}
            </MotionGraphicWindow>
          </div>
        </div>
      </VisualClipSurface>
    );
  } catch (error) {
    return (
      <AbsoluteFill style={{ color: '#f88', fontFamily: 'monospace', fontSize: 20, padding: 40, whiteSpace: 'pre-wrap' }}>
        {(item.name + ' — compile error:\n') + (error instanceof Error ? error.message : String(error))}
      </AbsoluteFill>
    );
  }
}
