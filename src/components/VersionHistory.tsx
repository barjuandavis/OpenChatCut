import { useEffect, useRef, useState } from 'react';
import { theme, themeAlpha } from '../theme';
import { Icon } from './icons';
import type { ProjectDoc } from '../editor/types';
import { deleteVersion, getVersion, listVersionSummaries, saveVersion, type VersionSummary } from '../persist/versionStore';
import { t, useT } from '../i18n/locale';

interface VersionHistoryProps {
  projectId: string;
  currentDoc: ProjectDoc;
  onRestore: (doc: ProjectDoc) => void;
  onClose: () => void;
}

/** "Just / N minutes ago / N hours ago / N days ago". */
function relTime(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return t('Just now');
  if (min < 60) return t('{n} min ago', { n: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t('{n} hr ago', { n: hr });
  return t('{n} d ago', { n: Math.floor(hr / 24) });
}

/** Version history - named project snapshot + one-click rollback to restore reused atomic applyDoc. */
export function VersionHistory({ projectId, currentDoc, onRestore, onClose }: VersionHistoryProps) {
  const t = useT();
  const [versions, setVersions] = useState<VersionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingName, setSavingName] = useState<string | null>(null); // null = input box hidden
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const openProject = useRef<string | null>(null); // null once closed

  const refresh = () => {
    listVersionSummaries(projectId).then((list) => { setVersions(list); setLoading(false); });
  };

  useEffect(() => {
    let cancelled = false;
    openProject.current = projectId;
    listVersionSummaries(projectId).then((list) => { if (!cancelled) { setVersions(list); setLoading(false); } });
    return () => { cancelled = true; openProject.current = null; };
  }, [projectId]);

  const handleSave = async () => {
    const name = (savingName ?? '').trim();
    if (!name || restoringId !== null) return;
    setRestoreFailed(false);
    await saveVersion(projectId, name, currentDoc);
    setSavingName(null);
    refresh();
  };

  const handleDelete = async (id: string) => {
    if (restoringId !== null) return;
    setRestoreFailed(false);
    await deleteVersion(projectId, id);
    refresh();
  };

  const handleRestore = async (id: string) => {
    setRestoringId(id);
    setRestoreFailed(false);
    try {
      const version = await getVersion(projectId, id);
      if (openProject.current !== projectId) return; // closed while loading: leave the project alone
      if (!version) throw new Error('version is missing or unreadable');
      onRestore(version.doc);
      onClose();
    } catch (error) {
      console.warn('[versions] restore failed:', error);
      if (openProject.current === projectId) setRestoreFailed(true);
    } finally {
      if (openProject.current === projectId) setRestoringId(null);
    }
  };

  return (
    <div onClick={onClose} style={backdrop}>
      <div onClick={(e) => e.stopPropagation()} style={card}>
        {/* header */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
          <span style={{ color: theme.accent, lineHeight: 0 }}><Icon name="history" size={17} /></span>
          <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{t('Version History')}</span>
          <button onClick={onClose} title={t('Close')} style={iconBtn}><Icon name="x" size={15} /></button>
        </div>

        {/* list */}
        <div style={{ padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, minHeight: 120 }}>
          {loading ? (
            <div style={emptyState}>{t('Loading…')}</div>
          ) : versions.length === 0 ? (
            <div style={emptyState}>{t('No versions saved yet')}</div>
          ) : (
            versions.map((v) => (
              <div key={v.id} style={row}>
                <span style={{ color: theme.textDim, lineHeight: 0 }}><Icon name="clock" size={14} /></span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{v.name}</div>
                  <div style={{ fontSize: 11, color: theme.textDim }}>{relTime(v.createdAt)}</div>
                </div>
                <button onClick={() => handleRestore(v.id)} disabled={restoringId !== null} aria-busy={restoringId === v.id}
                  style={restoringId === null ? ghostBtn : restoringId === v.id ? { ...ghostBtn, cursor: 'progress' } : { ...ghostBtn, ...busyBtn }}>
                  {restoringId === v.id ? t('Restoring…') : t('Restore')}
                </button>
                <button onClick={() => handleDelete(v.id)} disabled={restoringId !== null} title={t('Delete this version')}
                  style={restoringId === null ? iconBtn : { ...iconBtn, ...busyBtn }}><Icon name="x" size={13} /></button>
              </div>
            ))
          )}
        </div>

        {/* footer */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '12px 16px', borderTop: `0.5px solid ${theme.border}` }}>
          {restoreFailed && (
            <div role="alert" style={{ fontSize: 12.5, color: theme.danger }}>
              {t('This version could not be restored. Your project was not changed.')}
            </div>
          )}
          {savingName !== null ? (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input autoFocus value={savingName} placeholder={t('Version name')} disabled={restoringId !== null}
                onChange={(e) => setSavingName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleSave(); if (e.key === 'Escape') setSavingName(null); }}
                style={textInput} />
              <button onClick={handleSave} disabled={restoringId !== null}
                style={restoringId === null ? primaryBtn : { ...primaryBtn, ...busyBtn }}>{t('OK')}</button>
              <button onClick={() => setSavingName(null)} disabled={restoringId !== null}
                style={restoringId === null ? ghostBtn : { ...ghostBtn, ...busyBtn }}>{t('Cancel')}</button>
            </div>
          ) : (
            <button onClick={() => setSavingName('')} disabled={restoringId !== null}
              style={restoringId === null ? primaryBtn : { ...primaryBtn, ...busyBtn }}>{t('Save Current Version')}</button>
          )}
        </div>
      </div>
    </div>
  );
}

const backdrop: React.CSSProperties = {
  position: 'fixed', inset: 0, background: themeAlpha.shadow(0.55), zIndex: 60,
  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
};
const card: React.CSSProperties = {
  width: 420, maxWidth: '100%', maxHeight: '80vh', display: 'flex', flexDirection: 'column',
    background: theme.panel, color: theme.text, border: `0.5px solid ${theme.border}`, borderRadius: 6,
  boxShadow: `0 20px 60px ${themeAlpha.shadow(0.5)}`,
};
const row: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 9, background: theme.panelAlt,
    border: `0.5px solid ${theme.border}`, borderRadius: 4, padding: '7px 10px',
};
const emptyState: React.CSSProperties = { padding: '24px 0', textAlign: 'center', fontSize: 12.5, color: theme.textDim };
const iconBtn: React.CSSProperties = { background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer', padding: 3, lineHeight: 0 };
const ghostBtn: React.CSSProperties = {
  background: 'none', border: `0.5px solid ${theme.border}`, color: theme.text,
    borderRadius: 4, padding: '5px 12px', fontSize: 12.5, cursor: 'pointer', whiteSpace: 'nowrap',
};
const busyBtn: React.CSSProperties = { opacity: 0.5, cursor: 'default' };
const primaryBtn: React.CSSProperties = {
  background: theme.accent, border: 'none', color: theme.onAccent, borderRadius: 4,
  padding: '7px 16px', fontSize: 13, fontWeight: 600, cursor: 'pointer',
};
const textInput: React.CSSProperties = {
  flex: 1, background: theme.bg, color: theme.text, border: `0.5px solid ${theme.borderLight}`,
  borderRadius: 6, padding: '7px 9px', fontSize: 13, outline: 'none', boxSizing: 'border-box',
};
