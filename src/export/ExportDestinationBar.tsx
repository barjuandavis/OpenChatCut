import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import type { ExportDestination } from './exportDestination';

interface ExportDestinationBarProps {
  busy: boolean;
  choosing: boolean;
  destination: ExportDestination;
  onChoose: () => Promise<void>;
}

export function ExportDestinationBar({
  busy,
  choosing,
  destination,
  onChoose,
}: ExportDestinationBarProps) {
  const t = useT();
  const downloads = destination.type === 'downloads';
  // Desktop always saves to a real folder; "downloads" there only means none is available yet.
  const label = !downloads ? destination.label
    : window.openChatCutDesktop ? t('No folder selected') : t('Browser downloads');
  const file = destination.type === 'browser-file' || destination.type === 'desktop-file';
  return (
    <div className="cc-export-destination">
      <span className="cc-export-destination-icon"><Icon name="folder" size={16} /></span>
      <span className="cc-export-destination-copy">
        <small>{t('Save to')}</small>
        <strong title={label}>{label}</strong>
        {!file && !(downloads && window.openChatCutDesktop) && (
          <i>{downloads ? t('The browser controls the download location') : t('Files are written directly to the selected folder')}</i>
        )}
      </span>
      <button type="button" onClick={() => void onChoose()} disabled={busy || choosing}>
        {choosing ? t('Choosing…') : downloads ? t('Choose…') : t('Change…')}
      </button>
    </div>
  );
}
