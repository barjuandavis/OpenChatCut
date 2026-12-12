import { useState } from 'react';
import type { KeyStatusResponse } from './settingsFields';
import { flushBeforeStorageRelocation } from '../../persist/storageRelocation';
import { theme } from '../../theme';
import { useT } from '../../i18n/locale';
import { storageErrorMessage } from './storageErrorMessage';

export function StorageLocationStatus({ status, refresh }: { status: KeyStatusResponse | null; refresh: () => Promise<void> }) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const storage = status?.storage;
  if (!storage) return null;
  const restart = async () => {
    setBusy(true); setError(null);
    try {
      if (!window.openChatCutDesktop) throw new Error('STORAGE_DESKTOP_REQUIRED');
      await flushBeforeStorageRelocation();
      await window.openChatCutDesktop.windowAction('restart-storage');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message.includes('STORAGE_RESTART_CANCELLED')
        ? t('Exit was cancelled. Save your work and retry; stopped folder watches need to be started again.')
        : message.includes('STORAGE_RESTART_BUSY') ? t('A storage relocation restart is already in progress. Please wait.')
          : message.includes('STORAGE_RESTART_NOT_QUEUED') ? t('No storage relocation is queued.')
            : message.includes('STORAGE_DESKTOP_REQUIRED') ? t('Restart the desktop app to relocate storage.')
              : t('Could not safely restart for relocation. Ensure projects and chats are saved and media processing and publishing have finished, then retry.'));
    }
    finally { setBusy(false); }
  };
  const cancel = async () => {
    setBusy(true); setError(null);
    try {
      const response = await fetch('/api/keys/storage/cancel', { method: 'POST' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(storageErrorMessage(body.error || t('Could not cancel relocation')));
      }
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <div style={{ fontSize: 12, lineHeight: 1.6, overflowWrap: 'anywhere' }}>
    <div>{t('Current project folder')}：{storage.dataDir}</div>
    <div>{t('Current media folder')}：{storage.mediaDir}</div>
    {storage.availableBytes !== null && <div>{t('Free space on media drive')}：{(storage.availableBytes / 2 ** 30).toFixed(2)} GiB</div>}
    {storage.pending && <div role="status" style={{ marginTop: 10 }}>
      <div>{t('Pending project folder')}：{storage.pending.destination}</div>
      <div>{t('Pending media folder')}：{storage.pending.destinationMedia}</div>
      <p>{t('Relocation runs after exit, before the project store reopens. The original folder is retained; switching occurs only after verification.')}</p>
      {storage.pending.error && <p style={{ color: theme.danger }}>{storageErrorMessage(storage.pending.error)}</p>}
      {storage.desktop && storage.pending.state === 'queued' && <button type="button" disabled={busy} onClick={() => { void restart(); }}>{t('Close project store and restart to migrate')}</button>}
      <button type="button" disabled={busy || storage.pending.state === 'committing'} onClick={() => { void cancel(); }}>{t('Cancel relocation task')}</button>
    </div>}
    {error && <p role="alert" style={{ color: theme.danger }}>{error}</p>}
  </div>;
}
