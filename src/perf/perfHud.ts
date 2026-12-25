// Whether the live performance HUD is on screen: off by default, remembered on this machine.
import { useEffect, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cc.perfHud';
const listeners = new Set<() => void>();

function readStored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

let visible = readStored();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function togglePerfHud(): void {
  visible = !visible;
  try {
    localStorage.setItem(STORAGE_KEY, visible ? '1' : '0');
  } catch { /* Storage is disabled: the choice lasts until reload. */ }
  for (const listener of listeners) listener();
}

export function usePerfHudVisible(): boolean {
  return useSyncExternalStore(subscribe, () => visible);
}

/** Ctrl/Cmd + Shift + P. Works while typing too: the chord produces no text and no catalog action uses it. */
export function usePerfHudShortcut(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.altKey || !event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'p') return;
      event.preventDefault();
      togglePerfHud();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
