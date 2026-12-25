export { EDIT_ITEM_TOOL_SCHEMAS, EDIT_ITEM_TOOL_NAMES } from './schemas/edit-item-tools';
import type { AgentContext } from '../context';
import { GENERIC_ITEM_KINDS } from './edit-item-generic';
import { makeDraft } from '../../editor/store';
import type { DraftEngine } from '../../editor/store';
import { executeAtomicEditBatch } from './edit-item-batch';
import type { EditItemOperation } from './edit-item-batch';
import { commitPlan } from './edit-item-commit';
import type { Args, OpResult } from './edit-item-shared';
import { validateAdd, validateDelete, validateUpdate } from './edit-item-validate';
import { ensurePlacementTrack } from './track-tools';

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
      if (operation.bucket !== 'adds' || !GENERIC_ITEM_KINDS.has(String(operation.entry.type))) {
        return validateOperation(draft, operation);
      }
      // The per-entry flag wins over the batch-level default; validators never see it.
      const { createTrackIfMissing = args.createTrackIfMissing, ...entry } = operation.entry;
      if (createTrackIfMissing !== undefined && typeof createTrackIfMissing !== 'boolean') {
        return { error: 'createTrackIfMissing must be a boolean' };
      }
      if (createTrackIfMissing) {
        const kind = entry.type === 'audio' ? 'audio' : 'video';
        const error = ensurePlacementTrack(draft.context, kind, entry.track ?? entry.trackId ?? (kind === 'audio' ? 'A1' : 'V1'));
        if (error) return { error };
      }
      return validateOperation(draft, { ...operation, entry });
    },
    apply: (draft, plan) => commitPlan(draft.context, plan, ripple),
    publish: (draft) => ctx.commands.applyDoc(draft.engine.getDoc()),
  });
}
