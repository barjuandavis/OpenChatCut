// Placing one finished voiceover take. The clip must start exactly on its
// punch-in, so it goes to a free audio track (new if needed) instead of being
// pushed into the next gap of a busy one.
import { pickVoiceoverTrack } from '../audio/voiceoverSession';
import type { AtomicAction } from './reducerActions';
import { makeDraft } from './store';
import type { MediaAsset, ProjectDoc } from './types';

/** Actions for a single undo step that puts the take on the active timeline. */
export function placeVoiceoverActions(doc: ProjectDoc, asset: MediaAsset, startFrame: number): AtomicAction[] {
  const draft = makeDraft(doc);
  const track = pickVoiceoverTrack(draft.getState(), startFrame, startFrame + asset.durationInFrames)
    ?? draft.commands.createTrack('audio');
  draft.commands.addMediaItem(asset, { track, startFrame });
  return draft.takeActions().flatMap((action) => action.type === 'batch' ? action.actions : [action]);
}
