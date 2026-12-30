import { timelineItemAssetId } from '../../editor/mediaAssetUsage';
import { graphicFromAsset, syncGraphicItem } from '../../editor/graphicItem';
import type { AtomicAction } from '../../editor/reducerActions';
import type { MediaAsset, TimelineItem } from '../../editor/types';
import { splitGraphicText } from '../../graphic-host/evaluator';
import {
  editGraphicOverrides, graphicInstanceRevisionOf, graphicRevisionOf, trackDurationMs, type GraphicOverridePatch,
} from '../../graphic-host/overridePatch';
import { reconcileGraphicRevision, type DroppedOverride } from '../../graphic-host/overrides';
import { sanitizeGraphicHtml } from '../../graphic-host/sanitize';
import type { GraphicInstance, GraphicIssue, GraphicSpec } from '../../graphic-host/types';
import { validateGraphicSpec } from '../../graphic-host/validate';
import type { AgentContext } from '../context';

export { GRAPHIC_TOOL_SCHEMAS, GRAPHIC_TOOL_NAMES } from './schemas/graphic-tools';

type Args = Record<string, unknown>;

const DEFINITION_KEYS = ['html', 'css', 'propSchema', 'props', 'animations', 'fonts'] as const;
const OVERRIDE_KEYS = ['propOverrides', 'partOverrides', 'trackOverrides'] as const;
const DEFAULT_SECONDS = 3;

const isRecord = (value: unknown): value is Args => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const rejected = (what: string, issues: GraphicIssue[]) => ({ error: `${what} rejected; nothing was changed. Fix every issue and resend.`, issues });

function describeParts(spec: GraphicSpec) {
  return [...sanitizeGraphicHtml(spec.html).parts].map(([id, part]) => ({
    id,
    svg: part.svg,
    ...(part.bind ? { bind: part.bind } : part.hasMarkup ? {} : { text: part.text.trim() }),
    tracks: spec.animations.filter((track) => track.target === id).map((track) => track.id),
  }));
}

function animationEndMs(spec: GraphicSpec): number {
  const { parts } = sanitizeGraphicHtml(spec.html);
  return spec.animations.reduce((end, track) => {
    const part = parts.get(track.target);
    const text = part?.bind ? String(spec.props[part.bind]) : part?.text ?? '';
    const units = track.split ? splitGraphicText(text, track.split).length : 1;
    return Math.max(end, track.at + (track.stagger ?? 0) * Math.max(0, units - 1) + trackDurationMs(track));
  }, 0);
}

function createGraphic(args: Args, ctx: AgentContext): unknown {
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (!name) return { error: 'name is required' };
  if (!isPositive(args.width) || !isPositive(args.height)) return { error: 'width and height must be positive numbers' };
  const result = validateGraphicSpec({
    version: 1,
    html: args.html,
    css: args.css ?? '',
    propSchema: args.propSchema ?? {},
    props: args.props ?? {},
    animations: args.animations ?? [],
    ...(args.fonts !== undefined && { fonts: args.fonts }),
  });
  if (!result.ok) return rejected('definition', result.issues);

  const fps = ctx.getState().fps || 30;
  const endMs = Math.round(animationEndMs(result.value));
  const seconds = isPositive(args.durationInSeconds) ? args.durationInSeconds : Math.max(DEFAULT_SECONDS, endMs / 1000);
  const durationInFrames = Math.max(1, isPositive(args.durationInFrames) ? Math.round(args.durationInFrames) : Math.ceil(seconds * fps - 1e-6));
  const asset: MediaAsset = {
    id: globalThis.crypto?.randomUUID?.() ?? `graphic_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    name,
    kind: 'motion-graphic',
    src: '',
    durationInFrames,
    width: Math.round(args.width),
    height: Math.round(args.height),
    graphicSpec: result.value,
    graphicRevision: graphicRevisionOf(result.value),
  };
  ctx.commands.addAsset(asset);
  const lengthMs = (durationInFrames / fps) * 1000;
  return {
    ok: true,
    assetId: asset.id,
    name,
    definitionRevision: asset.graphicRevision,
    width: asset.width,
    height: asset.height,
    durationInFrames,
    animationEndMs: endMs,
    parts: describeParts(result.value),
    ...(lengthMs + 1 < endMs && { warning: `The graphic lasts ${Math.round(lengthMs)} ms but its animations run until ${endMs} ms, so the end is cut off.` }),
    note: 'In the media pool, not on the timeline yet. Place it with edit_item adds:[{type:"motion-graphic", assetId}].',
  };
}

type Target =
  | { kind: 'asset'; asset: MediaAsset; graphic: GraphicInstance }
  | { kind: 'clip'; item: TimelineItem; graphic: GraphicInstance }
  | { kind: 'error'; error: string };

/** Exact id, or a prefix that matches one entry only: editing the wrong graphic is worse than failing. */
function findById<T extends { id: string }>(entries: readonly T[], id: string): T | string {
  const exact = entries.find((entry) => entry.id === id);
  if (exact) return exact;
  const matches = entries.filter((entry) => entry.id.startsWith(id));
  if (matches.length === 1) return matches[0];
  return matches.length === 0 ? `not found: ${id}` : `"${id}" matches ${matches.length} ids; pass more characters`;
}

function resolveTarget(args: Args, ctx: AgentContext): Target {
  const assetId = typeof args.assetId === 'string' ? args.assetId.trim() : '';
  const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : '';
  if (!assetId === !itemId) return { kind: 'error', error: 'pass exactly one of assetId (media pool) or itemId (timeline clip)' };
  const found = assetId ? findById(ctx.getDoc().assets, assetId) : findById(ctx.getState().items, itemId);
  if (typeof found === 'string') return { kind: 'error', error: `${assetId ? 'asset' : 'clip'} ${found}` };
  const graphic = assetId ? graphicFromAsset(found as MediaAsset) : (found as TimelineItem).graphic;
  if (!graphic) {
    return { kind: 'error', error: `"${found.name}" is not a declarative graphic. For code-based motion graphics use edit_asset or update_item_props.` };
  }
  return assetId
    ? { kind: 'asset', asset: found as MediaAsset, graphic }
    : { kind: 'clip', item: found as TimelineItem, graphic };
}

const revisionOf = (graphic: GraphicInstance): string => graphic.definitionRevision ?? graphicRevisionOf(graphic.definition);

const overridesOf = ({ propOverrides = {}, partOverrides = {}, trackOverrides = {} }: GraphicInstance) => (
  { propOverrides, partOverrides, trackOverrides }
);

function clipsOf(asset: MediaAsset, ctx: AgentContext): TimelineItem[] {
  const { assets } = ctx.getDoc();
  return ctx.getState().items.filter((item) => item.graphic && timelineItemAssetId(item, assets) === asset.id);
}

function inspectGraphic(args: Args, ctx: AgentContext): unknown {
  const target = resolveTarget(args, ctx);
  if (target.kind === 'error') return { error: target.error };
  const { graphic } = target;
  const shared = {
    definitionRevision: revisionOf(graphic),
    definition: graphic.definition,
    parts: describeParts(graphic.definition),
    animationEndMs: Math.round(animationEndMs(graphic.definition)),
  };
  if (target.kind === 'asset') {
    const { asset } = target;
    return {
      ok: true,
      assetId: asset.id,
      name: asset.name,
      width: asset.width ?? null,
      height: asset.height ?? null,
      durationInFrames: asset.durationInFrames,
      ...shared,
      clips: clipsOf(asset, ctx).map((item) => ({
        itemId: item.id,
        name: item.name,
        definitionRevision: revisionOf(item.graphic!),
        instanceRevision: graphicInstanceRevisionOf(item.graphic!),
        upToDate: revisionOf(item.graphic!) === shared.definitionRevision,
        ...overridesOf(item.graphic!),
      })),
    };
  }
  const { item } = target;
  const { assets } = ctx.getDoc();
  const asset = assets.find((candidate) => candidate.id === timelineItemAssetId(item, assets));
  return {
    ok: true,
    itemId: item.id,
    name: item.name,
    width: item.width ?? null,
    height: item.height ?? null,
    startFrame: item.startFrame,
    durationInFrames: item.durationInFrames,
    ...shared,
    instanceRevision: graphicInstanceRevisionOf(graphic),
    ...overridesOf(graphic),
    sourceAsset: asset?.graphicSpec ? { assetId: asset.id, definitionRevision: asset.graphicRevision ?? graphicRevisionOf(asset.graphicSpec) } : null,
  };
}

/** Merges the changed fields over the current definition and validates the whole. */
function reviseDefinition(current: GraphicSpec, patch: Args): { spec: GraphicSpec } | { error: string; issues?: GraphicIssue[] } {
  const unknown = Object.keys(patch).filter((key) => !(DEFINITION_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) return { error: `unknown definition fields: ${unknown.join(', ')}; use ${DEFINITION_KEYS.join(', ')}` };
  if (Object.keys(patch).length === 0) return { error: 'definition is empty; pass the fields to change' };
  const result = validateGraphicSpec({ ...current, ...patch });
  return result.ok ? { spec: result.value } : rejected('definition', result.issues);
}

const reportDropped = (dropped: readonly DroppedOverride[]) => dropped.map(({ kind, key, reason, message, value }) => (
  { kind, key, reason, message, value }
));

function editAsset(asset: MediaAsset, graphic: GraphicInstance, args: Args, ctx: AgentContext): unknown {
  if (OVERRIDE_KEYS.some((key) => args[key] !== undefined)) {
    return { error: 'overrides belong to one clip; pass its itemId, or change the asset through definition' };
  }
  if (!isRecord(args.definition)) return { error: 'pass definition with the fields to change' };
  const revised = reviseDefinition(graphic.definition, args.definition);
  if ('error' in revised) return revised;
  const previous = revisionOf(graphic);
  const definitionRevision = graphicRevisionOf(revised.spec);
  const patch = { graphicSpec: revised.spec, graphicRevision: definitionRevision };
  const actions: AtomicAction[] = [{ type: 'pool.updateAsset', id: asset.id, patch }];
  // The clips are planned against the asset as this batch leaves it, so the report matches the result.
  const assets = ctx.getDoc().assets.map((entry) => (entry.id === asset.id ? { ...entry, ...patch } : entry));
  const updatedClips: unknown[] = [];
  const skippedClips: unknown[] = [];
  for (const item of clipsOf(asset, ctx)) {
    if (args.updateClips !== 'matching' && args.updateClips !== 'all') {
      skippedClips.push({ itemId: item.id, reason: 'keeps its own copy; pass updateClips:"matching" when the user wants placed clips changed too' });
    } else if (args.updateClips === 'matching' && revisionOf(item.graphic!) !== previous) {
      skippedClips.push({ itemId: item.id, reason: 'its own source has diverged; pass updateClips:"all" to replace it' });
    } else if (isLocked(item, ctx)) skippedClips.push({ itemId: item.id, reason: 'its track is locked' });
    else {
      const synced = syncGraphicItem(item, assets);
      if (synced.ok) {
        actions.push({ type: 'syncGraphicFromAsset', id: item.id });
        updatedClips.push({
          itemId: item.id,
          definitionRevision,
          instanceRevision: graphicInstanceRevisionOf(synced.item.graphic!),
          droppedOverrides: reportDropped(synced.dropped),
        });
      } else skippedClips.push({ itemId: item.id, reason: synced.error });
    }
  }
  ctx.commands.batch(actions, 'Edit graphic');
  return { ok: true, assetId: asset.id, previousRevision: previous, definitionRevision, parts: describeParts(revised.spec), updatedClips, skippedClips };
}

const isLocked = (item: TimelineItem, ctx: AgentContext): boolean => ctx.getState().tracks?.[item.track]?.locked === true;

function editClip(item: TimelineItem, graphic: GraphicInstance, args: Args, ctx: AgentContext): unknown {
  if (isLocked(item, ctx)) return { error: `the track of "${item.name}" is locked` };
  let next = graphic;
  let dropped: DroppedOverride[] = [];
  if (args.definition !== undefined) {
    if (!isRecord(args.definition)) return { error: 'definition must be an object' };
    const revised = reviseDefinition(graphic.definition, args.definition);
    if ('error' in revised) return revised;
    const reconciled = reconcileGraphicRevision(graphic, revised.spec, graphicRevisionOf(revised.spec));
    next = reconciled.instance;
    dropped = reconciled.diagnostics;
  }
  const patch: Args = {};
  for (const key of OVERRIDE_KEYS) {
    if (args[key] === undefined) continue;
    if (!isRecord(args[key])) return { error: `${key} must be an object` };
    patch[key] = args[key];
  }
  if (args.definition === undefined && Object.keys(patch).length === 0) {
    return { error: 'nothing to change; pass definition, propOverrides, partOverrides or trackOverrides' };
  }
  const edited = editGraphicOverrides(next, patch as GraphicOverridePatch);
  if (!edited.ok) return rejected('overrides', edited.issues);
  ctx.commands.updateGraphicInstance(item.id, edited.value);
  return {
    ok: true,
    itemId: item.id,
    previousRevision: revisionOf(graphic),
    definitionRevision: revisionOf(edited.value),
    instanceRevision: graphicInstanceRevisionOf(edited.value),
    ...overridesOf(edited.value),
    droppedOverrides: reportDropped(dropped),
  };
}

function editGraphic(args: Args, ctx: AgentContext): unknown {
  const target = resolveTarget(args, ctx);
  if (target.kind === 'error') return { error: target.error };
  const currentRevision = revisionOf(target.graphic);
  const conflict = 'the graphic changed since you read it; call inspect_graphic, rebase your change on its current state and retry';
  if (target.kind === 'asset') {
    if (args.definition !== undefined && typeof args.expectedRevision !== 'string') {
      return { error: 'definition edits need expectedRevision; read the graphic with inspect_graphic first', currentRevision };
    }
    if (args.expectedRevision !== undefined && args.expectedRevision !== currentRevision) return { error: conflict, currentRevision };
    return editAsset(target.asset, target.graphic, args, ctx);
  }
  // Edits made by hand never change definitionRevision, so a clip is guarded by the whole instance.
  const currentInstanceRevision = graphicInstanceRevisionOf(target.graphic);
  if (typeof args.expectedInstanceRevision !== 'string') {
    return { error: 'clip edits need expectedInstanceRevision; read the clip with inspect_graphic first', currentRevision, currentInstanceRevision };
  }
  if (args.expectedInstanceRevision !== currentInstanceRevision
    || (args.expectedRevision !== undefined && args.expectedRevision !== currentRevision)) {
    return { error: conflict, currentRevision, currentInstanceRevision };
  }
  return editClip(target.item, target.graphic, args, ctx);
}

export async function execGraphicTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  switch (name) {
    case 'create_graphic': return createGraphic(args, ctx);
    case 'inspect_graphic': return inspectGraphic(args, ctx);
    case 'edit_graphic': return editGraphic(args, ctx);
    default: return { error: `unknown tool ${name}` };
  }
}
