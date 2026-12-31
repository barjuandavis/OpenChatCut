import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import type { ExportWorkflowModel } from './useExportDialogModel';

/** Where the viewed export ended up, or how to save it when it did not reach the user's disk. */
export function ExportDeliveryBar({ workflow }: { workflow: ExportWorkflowModel }) {
  const t = useT();
  const { canResave, delivery, jobs, outdated, progress, resave, revealSaved, run, selectedJobId, starting } = workflow;
  const completed = progress?.phase === 'completed';
  const saved = completed ? delivery?.saved : null;
  const unconfirmed = completed && !!delivery?.retained;
  if (!saved && !unconfirmed && !canResave) return null;
  const hint = saved ? null
    : outdated ? t('The timeline or settings changed since this render. Save this version, or export the current one.')
      : unconfirmed ? t('Cancelled the download? Save it again without re-rendering.')
        : t('Save it again, or choose another location below. No re-rendering needed.');
  const name = saved?.savedPath ?? jobs.find((job) => job.id === selectedJobId)?.label;
  const canReveal = !!saved?.destinationId && !!window.openChatCutDesktop?.revealExport;
  return (
    <div className="cc-export-destination" role="status">
      <span className="cc-export-destination-icon"><Icon name={saved ? 'check' : 'download'} size={16} /></span>
      <span className="cc-export-destination-copy">
        <small>{saved ? t('Saved to') : unconfirmed ? t('Sent to browser downloads') : t('Rendered but not saved')}</small>
        <strong title={name}>{name}</strong>
        {hint && <i title={hint}>{hint}</i>}
      </span>
      {canReveal && <button type="button" onClick={() => void revealSaved()}>{t('Show in Folder')}</button>}
      {(unconfirmed || outdated) && (
        <button type="button" onClick={() => void resave()} disabled={starting}>{t('Save again')}</button>
      )}
      {canResave && !outdated && (
        <button type="button" onClick={() => void run()} disabled={starting}>{t('Render again')}</button>
      )}
    </div>
  );
}
