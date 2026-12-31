import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import { EXPORT_ACTION_LABELS, type ExportWorkflowModel } from './useExportDialogModel';
import type { ExportPhase, ExportProgress, ExportTab } from './useExportWorkflow';

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

const PHASE_LABELS: Record<ExportPhase, string> = {
  queued: 'Waiting to render',
  preparing: 'Preparing media',
  rendering: 'Rendering',
  finalizing: 'Finalizing file',
  verifying: 'Running quality checks',
  downloading: 'Downloading',
  completed: 'Export complete',
  failed: 'Export failed',
  cancelled: 'Cancelled',
};

function exportEta(progress: ExportProgress, elapsedMs: number): number | null {
  if (progress.phase !== 'rendering' || progress.percent < 3 || progress.percent >= 99) return null;
  return elapsedMs * (100 - progress.percent) / progress.percent;
}

function ExportProgressView({ progress, clock }: { progress: ExportProgress; clock: number }) {
  const t = useT();
  const label = t(PHASE_LABELS[progress.phase]);
  const elapsedMs = (progress.finishedAt ?? clock) - progress.startedAt;
  const etaMs = exportEta(progress, elapsedMs);
  return (
    <div className={`cc-export-progress ${progress.phase}`} role="progressbar" aria-label={label}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}>
      <div className="cc-export-progress-head">
        <strong>{label}</strong><span>{progress.percent}%</span>
      </div>
      <div className="cc-export-progress-track" aria-hidden="true">
        <i style={{ transform: `scaleX(${progress.percent / 100})` }} />
      </div>
      <div className="cc-export-progress-meta">
        {progress.processedFrames !== undefined && progress.totalFrames !== undefined && (
          <span>{t('Rendered {done}/{total} frames', { done: progress.processedFrames, total: progress.totalFrames })}</span>
        )}
        {progress.detail && <span>{progress.detail}</span>}
        <span>{t('Elapsed {time}', { time: formatDuration(elapsedMs) })}</span>
        {etaMs !== null && etaMs < 24 * 60 * 60_000 && (
          <span>{t('About {time} remaining', { time: formatDuration(etaMs) })}</span>
        )}
        {progress.outputSize !== undefined && <span>{t('File size {size}', { size: formatBytes(progress.outputSize) })}</span>}
      </div>
    </div>
  );
}

interface ExportFooterProps {
  tab: ExportTab;
  outputName: string;
  videoSummary: string;
  disabled: boolean;
  workflow: ExportWorkflowModel;
}

export function ExportFooter({ tab, outputName, videoSummary, disabled, workflow }: ExportFooterProps) {
  const t = useT();
  const { busy, cancelExport, canResave, clock, outdated, progress, renderEngine, resave, run, starting } = workflow;
  const saveAgain = canResave && !outdated;
  const done = progress?.phase === 'completed' && !outdated;
  const cancellablePhase = progress?.phase === 'queued'
    || progress?.phase === 'preparing'
    || progress?.phase === 'rendering';
  const cancellable = !!busy && cancellablePhase
    && (renderEngine === 'checking' || renderEngine === 'browser' || renderEngine === 'server');
  return (
    <footer className={`cc-export-footer${progress ? ' has-progress' : ''}`}>
      {progress && <ExportProgressView progress={progress} clock={clock} />}
      <div className="cc-export-output">
        <span>{progress?.phase === 'completed' ? t('Created') : tab === 'video' ? t('Output settings') : t('Output@@upcoming')}</span>
        <strong>{tab === 'video' ? videoSummary : outputName}</strong>
        {tab === 'video' && <small title={outputName}>{outputName}</small>}
      </div>
      {cancellable && (
        <button type="button" className="cc-export-cancel" onClick={cancelExport}>{t('Cancel')}</button>
      )}
      {tab !== 'jianying' && (
        <button type="button" className="cc-export-cta" onClick={() => void (saveAgain ? resave() : run())}
          disabled={starting || (saveAgain ? !!busy : disabled)}>
          {!busy && <Icon name={done ? 'check' : 'download'} size={17} />}
          {busy ? `${progress?.percent ?? 0}%` : done ? t('Done')
            : saveAgain ? t('Save again')
            : progress?.phase === 'failed' && !outdated ? t('Retry') : t(EXPORT_ACTION_LABELS[tab])}
        </button>
      )}
    </footer>
  );
}
