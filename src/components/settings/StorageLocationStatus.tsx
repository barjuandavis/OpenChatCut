import { useCallback, useEffect, useState } from 'react';
import type { KeyStatusResponse } from './settingsFields';
import { flushBeforeStorageRelocation } from '../../persist/storageRelocation';
import { theme } from '../../theme';
import { useT } from '../../i18n/locale';
import { storageErrorMessage } from './storageErrorMessage';

interface CacheBucket {
  files: number;
  bytes: number;
}

interface CacheSummary {
  normalizedUnused: CacheBucket;
  preview: CacheBucket;
  temp: CacheBucket;
  totalReclaimableBytes: number;
  totalReclaimableFiles: number;
}

interface CacheCleanResponse {
  result: { removedFiles: number; freedBytes: number };
  summary: CacheSummary;
}

function formatBytes(bytes: number): string {
  if (bytes >= 2 ** 30) return `${(bytes / 2 ** 30).toFixed(2)} GiB`;
  if (bytes >= 2 ** 20) return `${(bytes / 2 ** 20).toFixed(1)} MiB`;
  if (bytes >= 2 ** 10) return `${(bytes / 2 ** 10).toFixed(0)} KiB`;
  return `${bytes} B`;
}

export function StorageLocationStatus({
  status,
  refresh,
  removeSource = false,
  onRemoveSourceChange,
}: {
  status: KeyStatusResponse | null;
  refresh: () => Promise<void>;
  removeSource?: boolean;
  onRemoveSourceChange?: (checked: boolean) => void;
}) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cache, setCache] = useState<CacheSummary | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  const storage = status?.storage;

  const loadCache = useCallback(async () => {
    try {
      const response = await fetch('/api/keys/storage/cache');
      if (!response.ok) return;
      setCache(await response.json() as CacheSummary);
    } catch {
      // Cache inspection is best-effort.
    }
  }, []);

  useEffect(() => {
    if (!storage) return;
    void loadCache();
  }, [storage?.dataDir, storage?.mediaDir, loadCache]);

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

  const cleanCache = async () => {
    setCacheBusy(true); setError(null); setCacheNotice(null);
    try {
      const response = await fetch('/api/keys/storage/cache/clean', { method: 'POST' });
      if (!response.ok) throw new Error(t('Could not clean unused cache'));
      const data = await response.json() as CacheCleanResponse;
      setCache(data.summary);
      setCacheNotice(data.result.removedFiles > 0
        ? t('Freed {size} ({count} files removed)', {
            size: formatBytes(data.result.freedBytes),
            count: data.result.removedFiles,
          })
        : t('No unused cache files found'));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCacheBusy(false);
    }
  };

  return (
    <div style={{ fontSize: 12, lineHeight: 1.6, overflowWrap: 'anywhere' }}>
      <div>{t('Current project folder')}：{storage.dataDir}</div>
      <div>{t('Current media folder')}：{storage.mediaDir}</div>
      {storage.availableBytes !== null && (
        <div>{t('Free space on media drive')}：{(storage.availableBytes / 2 ** 30).toFixed(2)} GiB</div>
      )}

      {storage.desktop && onRemoveSourceChange && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={removeSource}
            onChange={(event) => onRemoveSourceChange(event.target.checked)}
          />
          <span>{t('Remove original files after verified migration')}</span>
        </label>
      )}

      {storage.pending && (
        <div role="status" style={{ marginTop: 10 }}>
          <div>{t('Pending project folder')}：{storage.pending.destination}</div>
          <div>{t('Pending media folder')}：{storage.pending.destinationMedia}</div>
          <p>
            {storage.pending.removeSource
              ? t('Relocation runs after exit, before the project store reopens. Copied original files will be removed after copy and commit verification (locked files are skipped safely).')
              : t('Relocation runs after exit, before the project store reopens. The original folder is retained; switching occurs only after verification.')}
          </p>
          {storage.pending.error && <p style={{ color: theme.danger }}>{storageErrorMessage(storage.pending.error)}</p>}
          {storage.desktop && storage.pending.state === 'queued' && (
            <button type="button" disabled={busy} onClick={() => { void restart(); }}>
              {t('Close project store and restart to migrate')}
            </button>
          )}
          <button type="button" disabled={busy || storage.pending.state === 'committing'} onClick={() => { void cancel(); }}>
            {t('Cancel relocation task')}
          </button>
        </div>
      )}

      {cache && (
        <div style={{ marginTop: 10, paddingTop: 8, borderTop: `1px solid ${theme.border}` }}>
          <div>
            {t('Unused cache')}：{formatBytes(cache.totalReclaimableBytes)} ({cache.totalReclaimableFiles}{' '}
            {t('files')})
          </div>
          <div style={{ fontSize: 11, color: theme.textDim }}>
            {t('Unused normalized audio')}: {formatBytes(cache.normalizedUnused.bytes)} ({cache.normalizedUnused.files})
            {' · '}
            {t('Preview cache')}: {formatBytes(cache.preview.bytes)} ({cache.preview.files})
            {' · '}
            {t('Temp files')}: {formatBytes(cache.temp.bytes)} ({cache.temp.files})
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
            <button
              type="button"
              disabled={cacheBusy || cache.totalReclaimableFiles === 0}
              onClick={() => { void cleanCache(); }}
            >
              {cacheBusy ? t('Cleaning…') : t('Clean unused cache')}
            </button>
            {cacheNotice && <span style={{ fontSize: 11, color: theme.textDim }}>{cacheNotice}</span>}
          </div>
        </div>
      )}

      {error && <p role="alert" style={{ color: theme.danger }}>{error}</p>}
    </div>
  );
}
