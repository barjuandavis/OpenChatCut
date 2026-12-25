import { useEffect, useRef, useState } from 'react';

const FEEDBACK_MS = 1_800;

export type ActionState = 'idle' | 'busy' | 'done' | 'failed';

/** Runs an action and holds its outcome briefly, so the button that started it can say how it went. */
export function useActionFeedback(action: () => Promise<boolean>): [ActionState, () => void] {
  const [state, setState] = useState<ActionState>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const run = (): void => {
    if (state === 'busy') return;
    window.clearTimeout(timer.current);
    setState('busy');
    void action().catch(() => false).then((ok) => {
      setState(ok ? 'done' : 'failed');
      timer.current = window.setTimeout(() => setState('idle'), FEEDBACK_MS);
    });
  };
  return [state, run];
}
