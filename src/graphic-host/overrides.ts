// Carries human edits across an agent's revision of the definition.
import type { GraphicInstance, GraphicSpec } from './types';
import { validateGraphicInstance, validateGraphicSpec } from './validate';

const KINDS = ['propOverrides', 'partOverrides', 'trackOverrides'] as const;

export interface DroppedOverride {
  kind: (typeof KINDS)[number];
  /** Prop key, part ID or track ID. */
  key: string;
  /** Set when only this field of the override was dropped. */
  field?: string;
  reason: 'removed' | 'incompatible';
  message: string;
  /** The dropped human value, so a UI can offer to restore it. */
  value: unknown;
}

/**
 * Keeps every override, or part of one, that is still valid against `nextDefinition` and reports the rest.
 * Throws when `nextDefinition` itself is invalid: validate an agent's revision before merging it.
 */
export function reconcileGraphicRevision(
  instance: GraphicInstance,
  nextDefinition: GraphicSpec,
  nextRevision: string,
): { instance: GraphicInstance; diagnostics: DroppedOverride[] } {
  const next = validateGraphicSpec(nextDefinition);
  if (!next.ok) throw new Error(`Invalid graphic definition: ${next.issues.map(({ path, message }) => `${path} ${message}`).join('; ')}`);

  const overrides = Object.fromEntries(KINDS.map((kind) => [kind, new Map<string, unknown>(Object.entries(instance[kind] ?? {}))]));
  const diagnostics: DroppedOverride[] = [];
  const drop = (kind: DroppedOverride['kind'], key: string, reason: DroppedOverride['reason'], message: string, field = ''): void => {
    const value = overrides[kind].get(key);
    if (typeof value === 'object' && value !== null && Object.hasOwn(value, field) && Object.keys(value).length > 1) {
      const { [field]: dropped, ...kept } = value as Record<string, unknown>;
      diagnostics.push({ kind, key, field, reason, message, value: dropped });
      overrides[kind].set(key, kept);
      return;
    }
    diagnostics.push({ kind, key, reason, message, value });
    overrides[kind].delete(key);
  };

  // A value can stay valid while its meaning changes, such as text "red" becoming a color.
  for (const key of overrides.propOverrides.keys()) {
    const before = instance.definition.propSchema[key]?.type;
    const after = next.value.propSchema[key]?.type;
    if (before && after && before !== after) drop('propOverrides', key, 'incompatible', `prop type changed from ${before} to ${after}`);
  }

  // The validator decides compatibility. Dropping one override can resolve or reveal another
  // problem (two patched tracks that overlap), so remove one at a time until it passes.
  for (;;) {
    const candidate = {
      definition: next.value,
      definitionRevision: nextRevision,
      ...Object.fromEntries(KINDS.flatMap((kind) => (
        overrides[kind].size > 0 ? [[kind, Object.fromEntries(overrides[kind])]] : []
      ))),
    };
    const result = validateGraphicInstance(candidate);
    if (result.ok) return { instance: result.value, diagnostics };
    const { code, path, message } = result.issues[0];
    const owner = KINDS.flatMap((kind) => [...overrides[kind].keys()].map((key) => ({ kind, key })))
      .find(({ kind, key }) => path === `${kind}.${key}` || path.startsWith(`${kind}.${key}.`));
    if (!owner) throw new Error(`Cannot reconcile graphic overrides: ${path} ${message}`);
    const removed = ['unknown-prop', 'missing-target', 'missing-track'].includes(code);
    drop(owner.kind, owner.key, removed ? 'removed' : 'incompatible', message, path.split('.')[2]);
  }
}
