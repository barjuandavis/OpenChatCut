const pending = new Set<() => Promise<void>>();
let running = 0;

function drain() {
  while (running < 2 && pending.size) {
    const task = pending.values().next().value!;
    pending.delete(task);
    running++;
    void task().finally(() => {
      running--;
      drain();
    });
  }
}

/** Only start work for nearby cards. Drop queued cards skipped during fast scrolling. */
export function observePoster(card: Element, load: () => Promise<void>) {
  let active = true;
  const start = async () => {
    active = false;
    observer.disconnect();
    await load();
  };
  const observer = new IntersectionObserver((entries) => {
    if (!active) return;
    const entry = entries[entries.length - 1];
    if (entry.isIntersecting) {
      pending.add(start);
      drain();
    } else {
      pending.delete(start);
    }
  }, { rootMargin: '250px' });
  observer.observe(card);
  return () => {
    active = false;
    observer.disconnect();
    pending.delete(start);
  };
}
