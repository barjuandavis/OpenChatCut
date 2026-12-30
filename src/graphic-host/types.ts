// GraphicSpec v1: a declarative, code-free motion graphic. All times are absolute milliseconds.
import type { eases } from 'animejs/easings';

export type NamedEase = keyof typeof eases;
export type GraphicPropValue = string | number | boolean;
type CssVar = `--${string}`;

export interface GraphicFontSpec {
  family: string;
  src: string;
  weight?: string;
  style?: 'normal' | 'italic';
}

export type GraphicPropDef =
  | { type: 'text' }
  | { type: 'color'; cssVar?: CssVar }
  | {
      type: 'number';
      cssVar?: CssVar;
      unit?: 'px' | '%' | 'deg' | '';
      min?: number;
      max?: number;
      step?: number;
    }
  | { type: 'boolean' }
  | { type: 'font'; cssVar?: CssVar }
  | { type: 'select'; options: Array<string | { label: string; value: string }> }
  /** Reserved: the value is an OCC asset ID. The v1 validator rejects both types. */
  | { type: 'image' | 'video' };

/** Always starts with an explicit `from`, so evaluation never reads the DOM. */
export type Keyframes = readonly [from: number, to: number, ...rest: number[]];

/** x/y are px, rotate is deg, opacity is 0..1. */
export interface AnimatedProps {
  opacity?: Keyframes;
  x?: Keyframes;
  y?: Keyframes;
  rotate?: Keyframes;
  scale?: Keyframes;
  scaleX?: Keyframes;
  scaleY?: Keyframes;
  strokeDashoffset?: Keyframes;
}
export type AnimatedProp = keyof AnimatedProps;

export interface SpringEase {
  spring: { stiffness: number; damping: number; mass?: number; velocity?: number };
}

export type GraphicAnimationTrack = {
  /** Unique and stable across revisions: human track overrides are keyed by it. */
  id: string;
  label?: string;
  /** A `data-part` ID, never a CSS selector. */
  target: string;
  split?: 'char' | 'word';
  stagger?: number;
  at: number;
  props: AnimatedProps;
} & (
  /** `ease` defaults to linear and applies to each keyframe pair. */
  | { duration: number; ease?: NamedEase }
  /** A spring sets its own duration and settles at each keyframe. */
  | { ease: SpringEase; duration?: never }
);

export interface GraphicSpec {
  version: 1;
  html: string;
  css: string;
  fonts?: GraphicFontSpec[];
  propSchema: Record<string, GraphicPropDef>;
  props: Record<string, GraphicPropValue>;
  animations: GraphicAnimationTrack[];
}

/** Static styles only. `transform`, `transition` and `animation` belong to the evaluator. */
export interface PartStyleOverrides {
  translate?: string;
  rotate?: string;
  scale?: string;
  opacity?: number;
  padding?: string;
  margin?: string;
  width?: string;
  height?: string;
  color?: string;
  background?: string;
  border?: string;
  borderRadius?: string;
  boxShadow?: string;
  fontFamily?: string;
  fontSize?: string;
  fontWeight?: string;
  letterSpacing?: string;
  lineHeight?: string;
  textAlign?: string;
  /** Canonical kebab-case CSS properties that have no dedicated field above. */
  customCss?: Record<string, string>;
}

export interface GraphicTrackPatch {
  at?: number;
  duration?: number;
  ease?: NamedEase | SpringEase;
  stagger?: number;
  disabled?: boolean;
}

/** The override maps are the record of human edits. */
export interface GraphicInstance {
  definition: GraphicSpec;
  definitionRevision?: string;
  propOverrides?: Record<string, GraphicPropValue>;
  partOverrides?: Record<string, PartStyleOverrides>;
  trackOverrides?: Record<string, GraphicTrackPatch>;
}

export interface GraphicIssue {
  code: string;
  /** Dotted location, e.g. `animations.2.target`. */
  path: string;
  message: string;
}
