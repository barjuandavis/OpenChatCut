export { EDIT_ITEM_TOOL_SCHEMAS, EDIT_ITEM_TOOL_NAMES } from './schemas/edit-item-tools';
import type { AgentContext } from '../context';
import { resolveTrackId, timelineTrackIds, trackKind } from '../../editor/types';
import { GENERIC_ITEM_KINDS } from './edit-item-generic';
import { makeDraft } from '../../editor/store';
import type { DraftEngine } from '../../editor/store';
import { executeAtomicEditBatch } from './edit-item-batch';
import type { EditItemOperation } from './edit-item-batch';
import { commitPlan } from './edit-item-commit';
import type { Args, OpResult } from './edit-item-shared';
import { validateAdd, validateDelete, validateUpdate } from './edit-item-validate';

interface EditItemDraft {
  engine: DraftEngine;
  context: AgentContext;
}

function validateOperation(draft: EditItemDraft, operation: EditItemOperation): OpResult {
  if (operation.bucket === 'adds') return validateAdd(draft.context, operation.entry);
  if (operation.bucket === 'updates') return validateUpdate(draft.context, operation.entry);
  return validateDelete(draft.context, operation.entry);
}

export async function execEditItemTool(
  name: string,
  args: Args,
  ctx: AgentContext,
): Promise<unknown> {
  if (name !== 'edit_item') return { error: `unknown tool ${name}` };
  const ripple = args.ripple === true;
  return executeAtomicEditBatch<EditItemDraft>(args, {
    createDraft: () => {
      const engine = makeDraft(ctx.getDoc());
      return {
        engine,
        context: {
          ...ctx,
          commands: engine.commands,
          getState: engine.getState,
          getDoc: engine.getDoc,
        },
      };
    },
    validate: (draft, operation) => {
      const { bucket, entry } = operation;
      if (args.createTrackIfMissing === true && bucket === 'adds' && GENERIC_ITEM_KINDS.has(String(entry.type))) {
        const state = draft.engine.getState();
        const kind = entry.type === 'audio' ? 'audio' : 'video';
        const prefix = kind === 'audio' ? 'A' : 'V';
        const ref = entry.track ?? entry.trackId ?? prefix + '1';
        if (!resolveTrackId(state, ref, kind)) {
          const count = timelineTrackIds(state).filter((id) => trackKind(state, id) === kind).length;
          if (String(ref).trim().toUpperCase() !== prefix + (count + 1)) return { error: `expected an existing ${kind} track or ${prefix}${count + 1}` };
          draft.engine.commands.createTrack(kind);
        }
      }
      return validateOperation(draft, operation);
    },
    apply: (draft, plan) => commitPlan(draft.context, plan, ripple),
    publish: (draft) => ctx.commands.applyDoc(draft.engine.getDoc()),
  });
}
