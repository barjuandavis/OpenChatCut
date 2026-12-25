import { startTransition, useEffect, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { AbsoluteFill, cancelRender, continueRender, delayRender, useRemotionEnvironment } from 'remotion';
import { loadTimelineFonts } from '../fonts/projectFonts';
import { prepareTemplate } from '../template-host';
import type { TimelineState } from './types';

interface TimelineReadinessGateProps {
  state: TimelineState;
  dependencies?: readonly TimelineState[];
  /** Outlives this keyed gate: false until the composition has been ready once. */
  openedRef: RefObject<boolean>;
  children: () => ReactNode;
}

const yieldToMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function prepareTimelineTemplates(state: TimelineState): Promise<void> {
  const templates = state.items.filter((item) => item.kind === 'motion-graphic' && item.code);
  for (let i = 0; i < templates.length; i += 1) {
    const item = templates[i]!;
    if (i > 0) await yieldToMain();
    try {
      await prepareTemplate(item.code as string);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${item.name} — compile error:\n${message}`);
    }
  }
}

export function TimelineReadinessGate({ state, dependencies = [], openedRef, children }: TimelineReadinessGateProps) {
  const { isPlayer } = useRemotionEnvironment();
  const [readinessStates] = useState(() => [state, ...dependencies]);
  const [handle] = useState(() => delayRender('Preparing project fonts and templates'));
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    let continued = false;
    const release = () => {
      if (continued) return;
      continued = true;
      continueRender(handle);
    };
    const fail = (reason: unknown) => {
      if (continued) return;
      continued = true;
      const readinessError = reason instanceof Error ? reason : new Error(String(reason));
      if (active) setError(readinessError.message);
      try {
        cancelRender(readinessError);
      } catch {
        // The Player keeps the explicit error UI above; headless rendering is already cancelled.
      }
    };
    Promise.resolve()
      .then(() => Promise.all(readinessStates.flatMap((entry) => [loadTimelineFonts(entry), prepareTimelineTemplates(entry)])))
      .then(
      () => {
        // The first open mounts in slices so a long timeline does not freeze the editor. Later gates
        // stay urgent, since playback frames would hold a transition back and blank the preview; so do
        // exports, where a frame may be captured as soon as release() runs.
        if (active && isPlayer && !openedRef.current) startTransition(() => setReady(true));
        else if (active) setReady(true);
        if (active) openedRef.current = true;
        release();
      },
      (reason: unknown) => fail(reason),
    );
    return () => { active = false; release(); };
  }, [handle, isPlayer, openedRef, readinessStates]);

  if (error) return <AbsoluteFill style={{ color: '#f88', fontFamily: 'monospace', fontSize: 20, padding: 40, whiteSpace: 'pre-wrap' }}>{error}</AbsoluteFill>;
  return ready ? children() : null;
}
