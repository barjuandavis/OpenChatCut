import { isNormalizeAudioOn } from '../../audio/normalizeAudio';
import { voiceCleanupOf } from '../../audio/voiceCleanup';
import type { TimelineItem, VoiceCleanup } from '../../editor/types';
import { useT } from '../../i18n/locale';
import type { VoiceCleanupControlProps } from './InspectorTypes';

/** Same names and meaning as the switches in the Voiceover dialog. */
const SWITCHES = [
  { key: 'echoReduction', label: 'Echo reduction', help: 'Reduces room echo and background noise', busy: 'Applying…' },
  { key: 'enhanceVoice', label: 'Enhance voice', help: 'Cleans up and levels the voice on this computer', busy: 'Enhancing…' },
] as const satisfies ReadonlyArray<{ key: keyof VoiceCleanup; label: string; help: string; busy: string }>;

export function VoiceCleanupControl({ items, control }: {
  items: readonly TimelineItem[];
  control: VoiceCleanupControlProps;
}) {
  const t = useT();
  const { pending } = control;
  const pendingHere = pending && items.some((item) => pending.itemIds.includes(item.id)) ? pending.patch : null;
  const uploaded = items.every((item) => item.src?.startsWith('/media/uploads/'));
  const notes = [
    !uploaded && t('Upload to the media pool first (/media/uploads)'),
    pending && !pendingHere && t('Another clip is being processed. Wait for it to finish.'),
    items.some((item) => item.processedAudioSrc && !item.voiceCleanup) && t('Turning on voice cleanup removes the rendered VST3 effect.'),
    items.some(isNormalizeAudioOn) && t('Changing voice cleanup removes audio normalization.'),
  ].filter((note): note is string => !!note);
  return (
    <>
      {SWITCHES.map(({ key, label, help, busy }) => {
        const count = items.filter((item) => voiceCleanupOf(item)[key]).length;
        const target = pendingHere?.[key];
        const mixed = target === undefined && count > 0 && count < items.length;
        const checked = target ?? count === items.length;
        return (
          <div className="cc-bg-fill-head" key={key}>
            <label>
              <input
                ref={(element) => { if (element) element.indeterminate = mixed; }}
                type="checkbox"
                checked={checked}
                disabled={!uploaded}
                // Not `disabled`: that would drop keyboard focus from the switch just pressed.
                aria-disabled={pending ? true : undefined}
                onClick={(event) => { if (pending) event.preventDefault(); }}
                onChange={() => { if (!pending) void control.onChange(items, { [key]: !checked }); }}
              />
              <span>
                <strong>{t(label)}</strong>
                <small role="status">
                  {target !== undefined ? t(target ? busy : 'Applying…')
                    : mixed ? t('On for {done} of {total} clips', { done: count, total: items.length })
                      : t(help)}
                </small>
              </span>
            </label>
            {target !== undefined && (
              <div>
                <button
                  type="button"
                  className="cc-bg-fill-apply"
                  onClick={(event) => {
                    // This button is about to go: hand the focus back to its switch.
                    event.currentTarget.closest('.cc-bg-fill-head')?.querySelector('input')?.focus();
                    control.onCancel();
                  }}
                >
                  {t('Cancel')}
                </button>
              </div>
            )}
          </div>
        );
      })}
      {notes.map((note) => <div className="cc-insp-muted" role="note" key={note}>{note}</div>)}
    </>
  );
}
