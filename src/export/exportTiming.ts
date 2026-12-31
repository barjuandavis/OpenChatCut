import type { ExportProgress } from './exportWorkflowTypes';

const MIN_SAMPLE_MS = 5000;
const MIN_SAMPLE_SHARE = 0.1;

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Frames when the renderer counts them, otherwise percent (motion-graphic batches). */
function renderedWork(progress: ExportProgress): { done: number; total: number } {
  return progress.processedFrames !== undefined && progress.totalFrames
    ? { done: progress.processedFrames, total: progress.totalFrames }
    : { done: progress.percent, total: 100 };
}

/**
 * Carries the render-speed sample across progress updates. It starts at the first
 * rendered frame, so queueing, media preparation and browser startup never count
 * as render speed, and restarts when a fallback renderer begins again from zero.
 */
export function withRenderSample(previous: ExportProgress, next: ExportProgress, now: number): ExportProgress {
  const { done, total } = renderedWork(next);
  if (next.phase !== 'rendering' || done <= 0) return { ...next, renderSample: undefined };
  const sample = previous.renderSample;
  if (!sample || sample.total !== total || done < sample.done) {
    return { ...next, renderSample: { startedAt: now, startDone: done, at: now, done, total } };
  }
  return { ...next, renderSample: done > sample.done ? { ...sample, at: now, done } : sample };
}

/** Time left, counting down between progress updates; null until there is enough progress to tell, 0 once all is rendered. */
export function exportRemainingMs({ renderSample: sample }: ExportProgress, now: number): number | null {
  if (sample && sample.done >= sample.total) return 0;
  if (!sample || sample.done === sample.startDone) return null;
  const sampledMs = sample.at - sample.startedAt;
  const sampledDone = sample.done - sample.startDone;
  if (sampledMs < MIN_SAMPLE_MS && sampledDone < sample.total * MIN_SAMPLE_SHARE) return null;
  const remaining = sampledMs * (sample.total - sample.done) / sampledDone - Math.max(0, now - sample.at);
  return remaining > 0 ? remaining : null;
}
