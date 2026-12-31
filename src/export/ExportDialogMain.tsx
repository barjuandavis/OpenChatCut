import type { ProjectDoc, TimelineState } from '../editor/types';
import { useT } from '../i18n/locale';
import { isTerminalExportJob } from './backgroundExportStore';
import { ExportDeliveryBar } from './ExportDeliveryBar';
import { ExportDestinationBar } from './ExportDestinationBar';
import { ExportFooter } from './ExportDialogFooter';
import { ExportTabContent } from './ExportDialogTabs';
import { EXPORT_TABS, type ExportDialogModel } from './useExportDialogModel';
import { canResaveExport, type ExportTab, type RenderEngine } from './useExportWorkflow';
import type { ExportEngineInfo } from './exportWorkflowTypes';

function RenderBadge({ tab, renderEngine, engine, reason }: {
  tab: ExportTab;
  renderEngine: RenderEngine;
  engine: ExportEngineInfo | null;
  reason: string | null;
}) {
  const t = useT();
  const label = tab !== 'video' ? t('Local render')
    : engine ? t(engine.label)
      : renderEngine === 'checking' ? t('Checking this device') : t('Adaptive local');
  const accelerated = tab !== 'video' || engine?.hardware;
  return <span className={`cc-export-local-badge${accelerated ? ' accelerated' : ''}`} title={reason ? t(reason) : undefined}><i />{label}</span>;
}

function ExportMainHeader({ model }: { model: ExportDialogModel }) {
  const t = useT();
  const activeTab = EXPORT_TABS.find((entry) => entry.key === model.tab) ?? EXPORT_TABS[0];
  return (
    <div className="cc-export-main-header">
      <div><h3>{t(activeTab.label)}</h3><p>{activeTab.summary}</p></div>
      <RenderBadge tab={model.tab} renderEngine={model.workflow.renderEngine}
        engine={model.workflow.engineInfo} reason={model.workflow.engineReason} />
    </div>
  );
}

function BackgroundExportJobs({ model }: { model: ExportDialogModel }) {
  const t = useT();
  const { jobs, selectedJobId, viewJob, cancelJob, dismissJob, clearFinishedJobs, starting } = model.workflow;
  if (jobs.length === 0) return null;
  return (
    <section className="cc-export-progress" aria-label={t('Background export tasks')}>
      <div className="cc-export-progress-head">
        <strong>{t('Background export')}</strong>
        <span>{jobs.length}</span>
        {jobs.some((job) => isTerminalExportJob(job) && !canResaveExport(job)) && (
          <button type="button" className="cc-export-job-clear" onClick={() => void clearFinishedJobs()} disabled={starting}>
            {t('Clear finished')}
          </button>
        )}
      </div>
      {jobs.map((job) => {
        const time = new Date(job.createdAt).toLocaleTimeString([], {
          hour: '2-digit', minute: '2-digit', second: '2-digit',
        });
        return (
          <div className="cc-export-progress-meta" key={job.id}>
            <button type="button" className="cc-export-job-pill" onClick={() => viewJob(job.id)}
              aria-pressed={selectedJobId === job.id}>
              {job.label} · {time} · {job.progress.phase} · {job.progress.percent}%
            </button>
            {isTerminalExportJob(job) ? (
              <button type="button" className="cc-export-job-dismiss" onClick={() => void dismissJob(job.id)}
                disabled={starting}
                aria-label={`${t('Dismiss')} ${job.label} ${time}`} title={t('Dismiss')}>×</button>
            ) : (
              <button type="button" onClick={() => cancelJob(job.id)}>{t('Cancel')}</button>
            )}
          </div>
        );
      })}
    </section>
  );
}

function StructuredExportFailure({ model }: { model: ExportDialogModel }) {
  const failure = model.workflow.failure;
  if (!failure) return model.workflow.error
    ? <p className="cc-export-error">{model.workflow.error}</p>
    : null;
  // The delivery bar explains how to recover; "not retryable" next to "Save again" would contradict it.
  if (model.workflow.canResave) return <p className="cc-export-error" role="alert">{failure.message}</p>;
  return (
    <div className="cc-export-error" role="alert">
      <strong>{failure.message}</strong>
      <div>{failure.stage} · {failure.code} · {failure.retryable ? 'retryable' : 'not retryable'}</div>
      <div>cleanup: {failure.cleanupStatus}</div>
      {failure.targetPath && <div>{failure.targetPath}</div>}
      {failure.mediaIssues?.length ? (
        <ul>
          {failure.mediaIssues.map((issue, index) => (
            <li key={`${issue.code}-${issue.itemId ?? issue.source ?? index}`}>
              {issue.itemId ? `${issue.itemId}: ` : ''}{issue.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function ExportDialogMain({ state, project, model }: { state: TimelineState; project: ProjectDoc; model: ExportDialogModel }) {
  const { workflow } = model;
  return (
    <main className="cc-export-main">
      <ExportMainHeader model={model} />
      <div className="cc-export-content" role="tabpanel" id={`cc-export-content-${model.tab}`}
        aria-labelledby={`cc-export-tab-${model.tab}`}>
        <ExportTabContent
          tab={model.tab} state={state} project={project} video={model.video} subtitles={model.subtitles}
          busy={!!workflow.busy}
          qualityMode={model.qualityMode} setQualityMode={model.setQualityMode}
          nleFormat={model.nleFormat} setNleFormat={model.setNleFormat} includeMg={model.includeMg}
          setIncludeMg={model.setIncludeMg} mgCount={model.mgItems.length} base={model.base}
        />
        <StructuredExportFailure model={model} />
      </div>
      <BackgroundExportJobs model={model} />
      {model.tab !== 'jianying' && <ExportDeliveryBar workflow={workflow} />}
      {model.tab !== 'jianying' && (
        <ExportDestinationBar busy={!!workflow.busy} choosing={workflow.choosingDestination}
          destination={workflow.destination} onChoose={workflow.chooseDestination} />
      )}
      <ExportFooter tab={model.tab} outputName={model.outputName} videoSummary={model.videoSummary}
        disabled={model.disabled} workflow={workflow} />
    </main>
  );
}
