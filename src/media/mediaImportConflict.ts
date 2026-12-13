import { t } from '../i18n/locale';

/** Compare user-visible filenames, not paths, before a pool import. */
export function normalizeMediaName(name: string): string {
  return name.normalize('NFKC').trim().toLocaleLowerCase();
}

export function findMediaNameConflict<T extends { id: string; name: string }>(
  assets: ReadonlyArray<T>,
  incomingName: string,
): T | undefined {
  const normalized = normalizeMediaName(incomingName);
  return assets.find((asset) => normalizeMediaName(asset.name) === normalized);
}

/** User chose “取消上传” in the shared same-name import prompt. */
export class MediaImportCancelledError extends Error {
  constructor() {
    super(t('Cancelled uploading a same-name asset'));
    this.name = 'MediaImportCancelledError';
  }
}

export function isMediaImportCancelled(error: unknown): error is MediaImportCancelledError {
  return error instanceof MediaImportCancelledError;
}

/** Translate compatibility failures without exposing server paths or probe diagnostics. */
export function mediaCompatibilityErrorMessage(error: unknown, translate: typeof t = t): string | null {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const lowSpace = message.match(/need approximately (\d+) additional bytes \(including safety headroom\), (\d+) bytes available/i);
  if (/Not enough destination space for media compatibility processing/i.test(message) && lowSpace) {
    return translate('Not enough destination space for compatibility processing: approximately {requiredBytes} additional bytes are needed (including safety headroom); {availableBytes} bytes are available. Free space or choose another media directory and retry.', {
      requiredBytes: lowSpace[1]!, availableBytes: lowSpace[2]!,
    });
  }
  if (/video compatibility check failed/i.test(message)) {
    return translate('The video compatibility check failed. Check the source file and media tools, then retry.');
  }
  if (message === 'unable to continue directory watch') {
    return translate('Folder monitoring cannot continue. Check the source folder and retry.');
  }
  return null;
}

/** Convert internal/server import failures into localized, user-facing status text. */
export function mediaImportErrorMessage(error: unknown): string {
  if (isMediaImportCancelled(error)) return t('Cancelled uploading a same-name asset');
  const message = error instanceof Error ? error.message : String(error ?? '');
  const compatibilityMessage = mediaCompatibilityErrorMessage(error);
  if (compatibilityMessage) return compatibilityMessage;
  const partFailure = message.match(/part\s+(\d+)\s+failed\s*\((\d+)\)/i);
  if (partFailure) return t('Uploading part {part} failed ({status})', { part: partFailure[1]!, status: partFailure[2]! });
  if (/upload session not found or expired/i.test(message)) return t('Upload session expired; re-import');
  if (/server returned no media path/i.test(message)) return t('Server did not return a media save path; retry');
  if (/failed to fetch|networkerror|network request failed|load failed/i.test(message)) {
    return t('Network connection failed; check your network and retry');
  }
  const compatibilityDetail = message.match(/^视频兼容性处理失败：(.+)$/u)?.[1]?.trim();
  if ((compatibilityDetail && !/[\u3400-\u9fff]/u.test(compatibilityDetail))
    || /video compatibility (?:check|processing) failed|media normalization failed|\bffmpeg\b|\bffprobe\b|timed out after/i.test(message)) {
    return t('Video compatibility processing failed; retry');
  }
  const httpFailure = message.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpFailure) return t('Media request failed ({status})', { status: httpFailure[1]! });
  if (/[\u3400-\u9fff]/u.test(message)) return message;
  return t('Failed to import media; retry');
}
