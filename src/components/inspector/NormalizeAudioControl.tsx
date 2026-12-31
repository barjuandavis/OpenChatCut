import { summarizeNormalizeAudioSelection } from '../../audio/normalizeAudioQueue';
import type { TimelineItem } from '../../editor/types';
import { useT } from '../../i18n/locale';
import type { InspectorPanelProps } from './InspectorTypes';

export function NormalizeAudioControl({ items, control }: {
  items: readonly TimelineItem[];
  control: NonNullable<InspectorPanelProps['normalizeAudio']>;
}) {
  const t = useT();
  const summary = summarizeNormalizeAudioSelection(items);
  const processed = control.completed + control.failed + control.skipped;
  const currentIndex = control.total > 0 ? Math.min(control.total, processed + 1) : 0;
  const subtitle = control.busy
    ? control.total > 1
      ? control.cancelling
        ? t('Cancelling… ({done}/{total})', { done: control.completed, total: control.total })
        : t('Normalizing {current} of {total}…', { current: currentIndex, total: control.total })
      : control.cancelling
        ? t('Cancelling…')
        : t('Processing audio…')
    : summary.mixed
      ? t('{done} of {total} clips normalized', { done: summary.normalizedCount, total: summary.total })
      : items.some((item) => item.normalizeAudioPending)
        ? t('Not applied to the latest edit yet. Turn it off and on to retry.')
        : t('Compress and set peak to −1 dBFS before volume');
  return (
    <>
      <div className="cc-bg-fill-head">
        <label>
          <input
            ref={(element) => { if (element) element.indeterminate = summary.mixed; }}
            type="checkbox"
            checked={summary.allNormalized}
            disabled={summary.total === 0 || control.busy}
            onChange={() => {
              void control.onToggle(summary.eligible, summary.nextEnabled);
            }}
          />
          <span>
            <strong>{t('Normalize audio')}</strong>
            <small role="status">{subtitle}</small>
          </span>
        </label>
        {control.busy && (
          <div>
            <button
              type="button"
              className="cc-bg-fill-apply"
              disabled={control.cancelling}
              onClick={control.onCancel}
            >
              {t('Cancel')}
            </button>
          </div>
        )}
      </div>
      {control.error && <div className="cc-insp-muted" role="alert">{control.error}</div>}
    </>
  );
}
