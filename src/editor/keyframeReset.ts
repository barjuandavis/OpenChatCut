import type { Action } from './reduce';
import { getKeyframePropertyDefinition } from './keyframeRegistry';
import type { ClipTransform, KeyframeProp } from './types';

export interface KeyframeResetBatch {
  actions: Action[];
  label: string;
}

export function keyframeResetBatch(
  id: string,
  requestedProps: readonly KeyframeProp[],
): KeyframeResetBatch {
  const props = [...new Set(requestedProps)];
  const actions: Action[] = props.map((prop) => ({ type: 'clearKeyframes', id, prop }));
  const transform: ClipTransform = {};
  let resetVolume = false;
  let resetBlur = false;

  for (const prop of props) {
    const definition = getKeyframePropertyDefinition(prop);
    if (definition.toTransformPatch) {
      const patch = definition.toTransformPatch(definition.defaultValue);
      if (patch.crop && transform.crop) {
        transform.crop = { ...transform.crop, ...patch.crop };
        const { crop: _crop, ...rest } = patch;
        Object.assign(transform, rest);
      } else {
        Object.assign(transform, patch);
      }
    } else if (prop === 'volume') {
      resetVolume = true;
    } else if (prop === 'blur') {
      resetBlur = true;
    }
  }

  const visualProps = props.filter((prop) => prop !== 'volume' && prop !== 'blur');
  if (visualProps.length > 1) transform.crop = undefined;

  if (Object.keys(transform).length) actions.push({ type: 'setTransform', id, patch: transform });
  if (resetVolume) actions.push({ type: 'setVolume', id, volume: 1 });
  if (resetBlur) actions.push({ type: 'setFilters', id, patch: { blur: 0 } });
  return {
    actions,
    label: props.length === 1 ? `Reset ${props[0]}` : 'Reset transform',
  };
}
