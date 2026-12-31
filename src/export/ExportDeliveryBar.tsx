import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import type { ExportWorkflowModel } from './useExportDialogModel';

/** Where the viewed export ended up, or how to save it when it did not reach the user's disk. */
export function ExportDeliveryBar({ workflow }: { workflow: ExportWorkflowModel }) {
  const t = useT();
  const { canResave, delivery, jobs, progress, resave, revealSaved, run, selectedJobId } = workflow;
  const completed = progress?.phase === 'completed';
  const saved = completed ? delivery?.saved : null;
  const unconfirmed = completed && !!delivery?.retained;
  if (!saved && !unconfirmed && !canResave) return null;
  const name = saved?.savedPath ?? jobs.find((job) => job.id === selectedJobId)?.label;
  const canReveal = !!saved?.destinationId && !!window.openChatCutDesktop?.revealExport;
  return (
    <div className="cc-export-destination" role="status">
      <span className="cc-export-destination-icon"><Icon name={saved ? 'check' : 'download'} size={16} /></span>
      <span className="cc-export-destination-copy">
        <small>{saved ? t('Saved to') : unconfirmed ? t('Sent to browser downloads') : t('Rendered but not saved')}</small>
        <strong title={name}>{name}</strong>
        {unconfirmed && <i>{t('Cancelled the download? Save it again without re-rendering.')}</i>}
        {canResave && <i>{t('Save it again, or choose another location below. No re-rendering needed.')}</i>}
      </span>
      {canReveal && <button type="button" onClick={() => void revealSaved()}>{t('Show in Folder')}</button>}
      {unconfirmed && <button type="button" onClick={() => void resave()}>{t('Save again')}</button>}
      {canResave && <button type="button" onClick={() => void run()}>{t('Render again')}</button>}
    </div>
  );
}
