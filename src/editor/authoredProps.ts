export interface SolidPropsInput {
  color?: string;
  gradient?: string;
  pattern?: 'none' | 'grid' | 'dots';
  patternColor?: string;
  patternSize?: number;
  patternOpacity?: number;
}

export interface TextPropsInput {
  text?: string;
  fontSize?: number;
  color?: string;
  fontWeight?: number;
  fontFamily?: string;
  fontStyle?: 'normal' | 'italic';
  letterSpacing?: number | string;
  lineHeight?: number;
  textShadow?: string;
  bgEnabled?: boolean;
  bgColor?: string;
  bgBorder?: string;
  bgRadius?: number;
  bgPaddingX?: number;
  bgPaddingY?: number;
  bgBlur?: number;
  bgShadow?: string;
  align?: 'left' | 'center' | 'right';
  reveal?: 'none' | 'words' | 'lines' | 'typewriter';
  revealStaggerMs?: number;
  revealDurationFrames?: number;
  revealCaret?: boolean;
  revealStartFrame?: number;
  highlights?: Array<{ phrase: string; startFrame: number; durationFrames?: number; color?: string }>;
  strokeWidth?: number;
  strokeColor?: string;
  fillTransparent?: boolean;
  maxWidth?: number;
}

export function buildSolidProps(at?: SolidPropsInput): Record<string, unknown> {
  return {
    color: at?.color ?? '#1a1a1a',
    ...(at?.gradient ? { gradient: at.gradient } : {}),
    ...(at?.pattern ? { pattern: at.pattern } : {}),
    ...(at?.patternColor ? { patternColor: at.patternColor } : {}),
    ...(typeof at?.patternSize === 'number' ? { patternSize: at.patternSize } : {}),
    ...(typeof at?.patternOpacity === 'number' ? { patternOpacity: at.patternOpacity } : {}),
  };
}

export function buildTextProps(at?: TextPropsInput): Record<string, unknown> {
  const align = at?.align === 'left' || at?.align === 'right' ? at.align : 'center';
  return {
    text: at?.text?.trim() || 'Double-click to edit text',
    fontSize: typeof at?.fontSize === 'number' && Number.isFinite(at.fontSize) ? at.fontSize : 96,
    color: at?.color?.trim() || '#ffffff',
    fontWeight: typeof at?.fontWeight === 'number' && Number.isFinite(at.fontWeight) ? at.fontWeight : 700,
    align,
    ...(at?.fontFamily ? { fontFamily: at.fontFamily } : {}),
    ...(at?.fontStyle ? { fontStyle: at.fontStyle } : {}),
    ...(at?.letterSpacing !== undefined ? { letterSpacing: at.letterSpacing } : {}),
    ...(typeof at?.lineHeight === 'number' && Number.isFinite(at.lineHeight) ? { lineHeight: at.lineHeight } : {}),
    ...(at?.textShadow !== undefined ? { textShadow: at.textShadow } : {}),
    ...(at?.bgEnabled !== undefined ? { bgEnabled: at.bgEnabled } : {}),
    ...(at?.bgColor !== undefined ? { bgColor: at.bgColor } : {}),
    ...(at?.bgBorder !== undefined ? { bgBorder: at.bgBorder } : {}),
    ...(typeof at?.bgRadius === 'number' && Number.isFinite(at.bgRadius) ? { bgRadius: at.bgRadius } : {}),
    ...(typeof at?.bgPaddingX === 'number' && Number.isFinite(at.bgPaddingX) ? { bgPaddingX: at.bgPaddingX } : {}),
    ...(typeof at?.bgPaddingY === 'number' && Number.isFinite(at.bgPaddingY) ? { bgPaddingY: at.bgPaddingY } : {}),
    ...(typeof at?.bgBlur === 'number' && Number.isFinite(at.bgBlur) ? { bgBlur: at.bgBlur } : {}),
    ...(at?.bgShadow !== undefined ? { bgShadow: at.bgShadow } : {}),
    ...(at?.reveal ? { reveal: at.reveal } : {}),
    ...(typeof at?.revealStaggerMs === 'number' ? { revealStaggerMs: at.revealStaggerMs } : {}),
    ...(typeof at?.revealDurationFrames === 'number' ? { revealDurationFrames: at.revealDurationFrames } : {}),
    ...(at?.revealCaret !== undefined ? { revealCaret: at.revealCaret } : {}),
    ...(typeof at?.revealStartFrame === 'number' ? { revealStartFrame: at.revealStartFrame } : {}),
    ...(at?.highlights?.length ? { highlights: at.highlights } : {}),
    ...(typeof at?.strokeWidth === 'number' ? { strokeWidth: at.strokeWidth } : {}),
    ...(at?.strokeColor ? { strokeColor: at.strokeColor } : {}),
    ...(at?.fillTransparent !== undefined ? { fillTransparent: at.fillTransparent } : {}),
    ...(typeof at?.maxWidth === 'number' ? { maxWidth: at.maxWidth } : {}),
  };
}
