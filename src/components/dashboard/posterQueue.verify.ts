import assert from 'node:assert/strict';
import { observePoster } from './posterQueue';

const listeners: ((visible: boolean) => void)[] = [];
const original = globalThis.IntersectionObserver;
class Observer {
  constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
    listeners.push((isIntersecting) => callback([{ isIntersecting }]));
  }
  observe() {}
  disconnect() {}
}
globalThis.IntersectionObserver = Observer as unknown as typeof IntersectionObserver;
try {
  const started: number[] = [];
  const cards = Array.from({ length: 120 }, (_, id) => observePoster({} as Element, async () => {
    started.push(id);
  }));
  listeners.forEach((notify, id) => notify(id < 5));
  assert.deepEqual(started, [0, 1], 'at most two poster jobs start together');
  listeners[2](false);
  cards[3]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(started, [0, 1, 4], 'skip offscreen and unmounted cards');
  listeners[119](true);
  assert.deepEqual(started, [0, 1, 4, 119], 'scrolling loads the newly visible card');
  cards.forEach((cancel) => cancel());
} finally {
  globalThis.IntersectionObserver = original;
}
