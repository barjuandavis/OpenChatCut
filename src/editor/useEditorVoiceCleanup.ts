import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { applyVoiceCleanup } from '../audio/voiceCleanup';
import type { VoiceCleanupControlProps } from '../components/inspector/InspectorTypes';
import type { t as translate } from '../i18n/locale';
import { showAppToast } from '../ui/appToast';
import type { EditorCommands } from './store';
import type { ProjectDoc, TimelineItem, TimelineState, VoiceCleanup } from './types';

/** Lives in the editor, not the Inspector: a render keeps going while other clips are selected. */
export function useEditorVoiceCleanup({ stateRef, docRef, commands, projectId, t }: {
  stateRef: RefObject<TimelineState>;
  docRef: RefObject<ProjectDoc>;
  commands: EditorCommands;
  projectId: string;
  t: typeof translate;
}): VoiceCleanupControlProps {
  const [pending, setPending] = useState<VoiceCleanupControlProps['pending']>(null);
  const runRef = useRef<object | null>(null);
  useEffect(() => () => {
    runRef.current = null;
    setPending(null);
  }, [projectId]);

  const onChange = useCallback(async (items: readonly TimelineItem[], patch: Partial<VoiceCleanup>) => {
    if (runRef.current) return;
    const run = {};
    runRef.current = run;
    const isCurrent = () => runRef.current === run;
    setPending({ itemIds: items.map((item) => item.id), patch });
    try {
      const outcome = await applyVoiceCleanup({
        items, patch, commands, isCurrent, getState: () => stateRef.current, getDoc: () => docRef.current,
      });
      if (!isCurrent()) return;
      if (outcome === 'stale') showAppToast(t('Clip changed. Try again.'), { error: true });
      else if (outcome === 'locked') showAppToast(t('Clip is locked or cannot be updated.'), { error: true });
      else if (Object.values(patch).includes(true)) showAppToast(t('Voice cleanup applied'));
    } catch {
      if (isCurrent()) showAppToast(t('Voice cleanup failed; no clips were modified. Check that the clip has sound, then try again.'), { error: true });
    } finally {
      if (isCurrent()) {
        runRef.current = null;
        setPending(null);
      }
    }
  }, [commands, docRef, stateRef, t]);

  return useMemo(() => ({ pending, onChange }), [onChange, pending]);
}
