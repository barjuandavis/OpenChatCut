import assert from 'node:assert/strict';
import { timelineAnchorScrollLeft, timelineCursorAnchor, timelinePlayheadAnchorX } from './timelineZoom';
import {
  clearTimelineViewStates,
  loadTimelineViewState,
  saveTimelineViewState,
  type TimelineViewStorage,
} from './timelineViewState';

class MemoryStorage implements TimelineViewStorage {
  private readonly values: Record<string, string> = {};

  getItem(key: string): string | null {
    return this.values[key] ?? null;
  }

  setItem(key: string, value: string): void {
    this.values[key] = value;
  }

  removeItem(key: string): void {
    delete this.values[key];
  }
}

const storage = new MemoryStorage();
assert.equal(loadTimelineViewState(storage, 'project-a', 'timeline-a'), null, '无记录的 timeline 必须走 fit/default，而不是继承别的 timeline');

saveTimelineViewState(storage, 'project-a', 'timeline-a', {
  playhead: 120,
  zoom: 2.25,
  scrollLeft: 640,
  trackScale: 1.4,
});
saveTimelineViewState(storage, 'project-a', 'timeline-b', {
  playhead: 8,
  zoom: 0.75,
  scrollLeft: 24,
  trackScale: 0.8,
});

assert.deepEqual(loadTimelineViewState(storage, 'project-a', 'timeline-a'), {
  playhead: 120,
  zoom: 2.25,
  scrollLeft: 640,
  trackScale: 1.4,
});
assert.deepEqual(loadTimelineViewState(storage, 'project-a', 'timeline-b'), {
  playhead: 8,
  zoom: 0.75,
  scrollLeft: 24,
  trackScale: 0.8,
});

// Simulate A → B → A switching. A's exact view returns; B never leaks its frame or zoom into A.
const switchedToB = loadTimelineViewState(storage, 'project-a', 'timeline-b');
const switchedBackToA = loadTimelineViewState(storage, 'project-a', 'timeline-a');
assert.equal(switchedToB?.playhead, 8);
assert.equal(switchedBackToA?.playhead, 120);
assert.equal(switchedBackToA?.zoom, 2.25);
assert.equal(switchedBackToA?.scrollLeft, 640);
assert.equal(switchedBackToA?.trackScale, 1.4);

// Independent writers (playhead paint and zoom/scroll controller) merge without flattening the other fields.
saveTimelineViewState(storage, 'project-a', 'timeline-a', { playhead: 144 });
assert.deepEqual(loadTimelineViewState(storage, 'project-a', 'timeline-a'), {
  playhead: 144,
  zoom: 2.25,
  scrollLeft: 640,
  trackScale: 1.4,
});
assert.equal(loadTimelineViewState(storage, 'project-b', 'timeline-a'), null, 'project id is also part of the persistence boundary');

clearTimelineViewStates(storage, 'project-a');
assert.equal(loadTimelineViewState(storage, 'project-a', 'timeline-a'), null);
assert.equal(loadTimelineViewState(storage, 'project-a', 'timeline-b'), null);

const playhead = 200;
const header = 112;
const viewportWidth = 500;
const scrollLeft = 160;
const currentPixelsPerFrame = 2;
const anchor = timelinePlayheadAnchorX(playhead, scrollLeft, viewportWidth, header, currentPixelsPerFrame);
assert.equal(anchor, 352);
for (const pixelsPerFrame of [1.5, 4]) {
  const updatedScroll = timelineAnchorScrollLeft(
    { frame: playhead, viewportX: anchor, zoom: pixelsPerFrame }, header, 1,
  );
  assert.equal(header + playhead * pixelsPerFrame - updatedScroll, anchor,
    'zooming keeps a visible playhead at its existing viewport coordinate');
}
const visibleCenter = header + (viewportWidth - header) / 2;
assert.equal(timelinePlayheadAnchorX(0, scrollLeft, viewportWidth, header, 2), visibleCenter);
assert.equal(timelinePlayheadAnchorX(800, scrollLeft, viewportWidth, header, 2), visibleCenter);
assert.equal(timelineAnchorScrollLeft({ frame: 0, viewportX: header, zoom: 4 }, header, 1), 0,
  'zooming at frame zero stays on the first frame');

// Ctrl+wheel: the frame under the cursor stays under it, even when several steps land before a commit
// and the browser rounds every applied scroll position to a whole pixel.
{
  const basePx = 1.2;
  const pointerX = 700;
  const frameAtCursor = (scroll: number, zoom: number) => (pointerX + scroll - header) / (basePx * zoom);
  const start = { scrollLeft: 30_000, zoom: 1 };
  const frame = frameAtCursor(start.scrollLeft, start.zoom);
  let view = start;
  let held: ReturnType<typeof timelineCursorAnchor> | null = null;
  for (let step = 0; step < 40; step += 1) {
    const target: number = (held?.zoom ?? view.zoom) * (step < 25 ? 1 / 1.12 : 1.12);
    held = timelineCursorAnchor(pointerX, view, held, target, header, basePx);
    // Only every third step reaches the DOM.
    if (step % 3 === 2) view = { scrollLeft: Math.round(timelineAnchorScrollLeft(held, header, basePx)), zoom: target };
  }
  assert.ok(Math.abs(held!.frame - frame) < 1e-6, 'rapid zooming does not drift off the cursor');
  const settled = Math.round(timelineAnchorScrollLeft(held!, header, basePx));
  assert.ok(Math.abs(frameAtCursor(settled, held!.zoom) - frame) * basePx * held!.zoom <= 0.51);

  // The cursor moved between two uncommitted steps: anchor what is under it now.
  const moved = timelineCursorAnchor(pointerX + 60, start, { frame, viewportX: pointerX, zoom: 2 }, 3, header, basePx);
  assert.ok(Math.abs(moved.frame - (frame + 60 / (basePx * 2))) < 1e-9);
}

console.log('timelineViewState.verify: ok (timelineId 隔离/切换恢复/partial merge/项目清理)');
