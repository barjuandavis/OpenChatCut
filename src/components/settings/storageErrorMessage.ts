import { t } from '../../i18n/locale';

/** Native diagnostics stay in logs; storage APIs expose stable codes. */
export function storageErrorMessage(code: string): string {
  switch (code) {
    case 'STORAGE_POINTER_INVALID':
    case 'STORAGE_POINTER_UNREADABLE': return t('The project location record is unreadable or invalid. Keep the original folder and check data-dir.json.');
    case 'STORAGE_RELOCATION_INVALID': return t('The relocation path or task is invalid. Choose an absolute path again.');
    case 'STORAGE_RELOCATION_UNAVAILABLE': return t('Relocation is unavailable in this runtime. Retry in the desktop app without an environment-pinned storage path.');
    case 'STORAGE_RELOCATION_LOW_SPACE': return t('Not enough space on the destination drive. Free space or choose another folder.');
    case 'STORAGE_RELOCATION_CONFLICT': return t('The relocation folders conflict. Choose an empty folder and avoid overlapping paths or symbolic links.');
    case 'STORAGE_RELOCATION_BUSY': return t('The project store or relocation task is busy. Finish the current operation and retry.');
    case 'STORAGE_RELOCATION_RECOVERY_REQUIRED': return t('Directory-switch recovery is incomplete. Keep the original folder and relocation records, then check recovery before retrying.');
    case 'STORAGE_RELOCATION_FAILED': return t('Storage relocation failed; the original folder is retained. Check the destination folder and application logs.');
    default: return code;
  }
}
