import { hash32 } from '../editor/mediaSourceRevision';
import { resolveTimelineRenderPlan } from '../editor/sequenceGraph';
import type { TimelineState } from '../editor/types';
import type { UseExportWorkflowOptions } from './exportWorkflowTypes';

type SignatureOptions = Pick<UseExportWorkflowOptions,
  'state' | 'project' | 'timelineId' | 'tab' | 'codec' | 'resolution' | 'fps' | 'requestedVideoBitrate' | 'encoderPreference'>;

/** Everything in a timeline except selection, notes and tab layout, which never reach the rendered file. */
function renderedContent(timeline: TimelineState): unknown {
  const {
    selectedId: _selectedId, selectedIds: _selectedIds, assets: _assets, markers: _markers,
    ...content
  } = timeline;
  const { name: _name, order: _order, hidden: _hidden, ...rendered } = content as typeof content & Record<string, unknown>;
  return rendered;
}

function exportedTimelines({ state, project, timelineId }: SignatureOptions): TimelineState[] {
  if (!project || !timelineId) return [state];
  try {
    const ids = new Set(resolveTimelineRenderPlan(project, timelineId).timelineIds);
    return project.timelines.filter((timeline) => ids.has(timeline.id));
  } catch {
    // An unrenderable graph cannot match a finished render's.
    return project.timelines;
  }
}

/** Identifies what a render was made from, to tell whether a kept render still matches the project. */
export function exportSourceSignature(options: SignatureOptions): string {
  const { tab, codec, resolution, fps, requestedVideoBitrate, encoderPreference } = options;
  const text = JSON.stringify([
    tab,
    tab === 'video' ? [codec, resolution, fps, requestedVideoBitrate, encoderPreference] : null,
    exportedTimelines(options).map(renderedContent),
  ]);
  return `${hash32(text, 0x811c9dc5)}${hash32(text, 0x9e3779b9)}-${text.length}`;
}
