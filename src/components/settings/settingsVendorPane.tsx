// Provider configuration page, field rendering, and connection tests.
import { useState, type ReactNode } from 'react';
import { theme, themeAlpha } from '../../theme';
import { t, useT } from '../../i18n/locale';
import { VendorIcon } from './vendorIcons';
import { Icon } from '../icons';
import { CodexAccountCard } from './CodexAccountCard';
import type { CodexAgentModel } from '../../../shared/codex-agent';
import { copilotReasoningOptions } from './copilotReasoning';
import { ClaudeCodeVendorPane } from './ClaudeCodeVendorPane';
import { AntigravityVendorPane } from './AntigravityVendorPane';
import { FalModelNote } from './FalModelNote';
import { shouldRenderModelPicker } from './codexReasoning';
import { llmProviderConfigNames, normalizeLlmProvider } from '../../../shared/llm-providers';
import { MODEL_CAPABILITY_OVERRIDES_KEY } from '../../../shared/model-capabilities';
import { filterSelectableModels } from '../../../shared/model-retirements';
import { ModelInput, RetirementHint, TextInput } from './ModelInput';
import { CopilotVendorPane } from './CopilotVendorPane';
import { ModelCapabilityEditor } from './ModelCapabilityEditor';
import { XaiOauthVendorPane } from './XaiOauthVendorPane';
import { VisionModelPane } from './VisionModelPane';
import { LocalAsrPane } from './LocalAsrPane';
import { LocalModelPackPane } from './LocalModelPackPane';
import { SemanticModelPackPane } from './SemanticModelPackPane';
import { SettingsNoteAction } from './SettingsNoteAction.tsx';
import { StorageLocationStatus } from './StorageLocationStatus';
import type { FieldCtx } from './settingsFieldContext';
export type { FieldCtx } from './settingsFieldContext';
import {
  fieldPlaceholder, isModelField, modelValue, selectOptionLabel, selectOptions, vendorConfigured,
  type KeyStatusResponse, type SelectOption, type SettingsField, type SettingsVendorPage,
  type StagedValues as Values,
} from './settingsSchema';
import {
  browseBtn, clearBtn, fieldCardBox, fieldHead, fieldHint, input, ON, pageNote,
  pane, select, sourceTag, testBtn, testMsg, testRow, WARN,
} from './settingsVendorPane.styles';
export { ON, WARN } from './settingsVendorPane.styles';

const CAPABILITY_OVERRIDE_FIELD: SettingsField = {
  name: MODEL_CAPABILITY_OVERRIDES_KEY, label: "Model capabilities", kind: 'text', defaultLabel: '',
};

function capabilityOverridesValue(ctx: FieldCtx): string {
  return ctx.values[MODEL_CAPABILITY_OVERRIDES_KEY]
    ?? modelValue(ctx.status, MODEL_CAPABILITY_OVERRIDES_KEY);
}

function apiModelId(page: SettingsVendorPage, ctx: FieldCtx): string {
  const names = llmProviderConfigNames(page.vendor);
  const field = page.fields.find((candidate) => candidate.name === names.model);
  return (ctx.values[names.model] ?? modelValue(ctx.status, names.model)) || field?.defaultLabel || '';
}

// ──Provider configuration page ────────────────────────────────────────────────────────

export function VendorPane({ page, hint, ctx }: {
  page: SettingsVendorPage; hint: string; ctx: FieldCtx;
}) {
  const t = useT();
  if (page.connection === 'codex') return <CodexVendorPane page={page} hint={hint} ctx={ctx} />;
  if (page.connection === 'copilot') return (
    <CopilotVendorPane page={page} hint={hint} ctx={ctx} rawOverrides={capabilityOverridesValue(ctx)}
      onOverridesChange={(value) => ctx.onStage(CAPABILITY_OVERRIDE_FIELD, value)}>
      {page.fields.map((field) => <FieldRow key={field.name} field={field} ctx={ctx} />)}
    </CopilotVendorPane>
  );
  if (page.connection === 'claude-code') return (
    <ClaudeCodeVendorPane page={page} hint={hint} ctx={ctx} rawOverrides={capabilityOverridesValue(ctx)}
      onOverridesChange={(value) => ctx.onStage(CAPABILITY_OVERRIDE_FIELD, value)}>
      {page.fields.map((field) => <FieldRow key={field.name} field={field} ctx={ctx} />)}
    </ClaudeCodeVendorPane>
  );
  if (page.connection === 'antigravity') return (
    <AntigravityVendorPane page={page} hint={hint} ctx={ctx} rawOverrides={capabilityOverridesValue(ctx)}
      onOverridesChange={(value) => ctx.onStage(CAPABILITY_OVERRIDE_FIELD, value)}>
      {page.fields.map((field) => <FieldRow key={field.name} field={field} ctx={ctx} />)}
    </AntigravityVendorPane>
  );
  if (page.connection === 'xai-oauth') return <XaiOauthVendorPane page={page} hint={hint} ctx={ctx} />;
  if (page.key === 'llm/vision') return <VisionModelPane />;
  if (page.kind === 'local-models') return <LocalModelsPane page={page} fields={page.fields} ctx={ctx} />;
  const on = vendorConfigured(
    ctx.status, page, ctx.codex.status, ctx.copilot.status, ctx.claudeCode.status, ctx.antigravity.status,
  );
  return (
    <div style={pane}>
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <VendorIcon vendor={page.vendor} size={18} />
          <b style={{ fontSize: 13 }}>{t(page.title)}</b>
          <span style={{ fontSize: 11, color: on ? ON : theme.textDim }}>{on ? t('Configured') : t('Not configured')}</span>
        </div>
        <div style={{ fontSize: 11.5, color: theme.textDim, marginTop: 3, paddingLeft: 26 }}>{t(hint)}</div>
      </div>
      <section style={fieldCardBox}>
        {page.key === 'storage/projects' && (
          <StorageLocationStatus
            status={ctx.status}
            refresh={ctx.refreshStatus}
            removeSource={ctx.removeSourceOnRelocate}
            onRemoveSourceChange={ctx.onRemoveSourceOnRelocateChange}
          />
        )}
        {page.note && <div style={pageNote}>{t(page.note)}</div>}
        {page.noteAction && <SettingsNoteAction config={page.noteAction} onOpenPage={ctx.openPage} />}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7, marginTop: page.note ? 9 : 0 }}>
          {page.fields.map((f) => <FieldRow key={f.name} field={f} ctx={ctx} />)}
        </div>
        <FalModelNote page={page} status={ctx.status} values={ctx.values} />
        {page.key.startsWith('llm/') && (
          <ModelCapabilityEditor backend="api" provider={normalizeLlmProvider(page.vendor)}
            modelId={apiModelId(page, ctx)} rawOverrides={capabilityOverridesValue(ctx)}
            onChange={(value) => ctx.onStage(CAPABILITY_OVERRIDE_FIELD, value)} />
        )}
      </section>
      {page.key !== 'storage/projects' && <TestConnectionRow page={page} ctx={ctx} />}
    </div>
  );
}

function CodexVendorPane({ page, hint, ctx }: {
  page: SettingsVendorPage; hint: string; ctx: FieldCtx;
}) {
  const t = useT();
  const status = ctx.codex.status;
  const statusLabel = !status ? t('Status unknown')
    : !status.installed ? t('CLI not installed')
      : status.loginPending || ctx.codex.login ? t('Signing in')
        : status.account?.type === 'chatgpt' ? t('Signed in')
          : status.account ? t('API key mode')
            : status.error || ctx.codex.error ? t('Connection error') : t('Signed out');
  const on = vendorConfigured(ctx.status, page, status);
  const capabilityModelId = (ctx.values.CODEX_MODEL ?? modelValue(ctx.status, 'CODEX_MODEL'))
    || ctx.codex.models.find((model) => model.isDefault)?.id
    || '';
  return (
    <div style={pane}>
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <VendorIcon vendor={page.vendor} size={18} />
          <b style={{ fontSize: 13 }}>{t(page.title)}</b>
          <span style={{ fontSize: 11, color: on ? ON : theme.textDim }}>{statusLabel}</span>
        </div>
        <div style={{ fontSize: 11.5, color: theme.textDim, marginTop: 3, paddingLeft: 26 }}>{t(hint)}</div>
      </div>
      <CodexAccountCard controller={ctx.codex} />
      <section style={fieldCardBox}>
        {page.note && <div style={pageNote}>{t(page.note)}</div>}
        {page.noteAction && <SettingsNoteAction config={page.noteAction} onOpenPage={ctx.openPage} />}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7, marginTop: page.note ? 9 : 0 }}>
          {page.fields.map((field) => <FieldRow key={field.name} field={field} ctx={ctx} />)}
        </div>
        {capabilityModelId && (
          <ModelCapabilityEditor backend="codex" provider="openai"
            modelId={capabilityModelId}
            rawOverrides={capabilityOverridesValue(ctx)}
            onChange={(value) => ctx.onStage(CAPABILITY_OVERRIDE_FIELD, value)} />
        )}
      </section>
    </div>
  );
}

function LocalModelsPane({ page, fields, ctx }: {
  page: SettingsVendorPage; fields: readonly SettingsField[]; ctx: FieldCtx;
}) {
  const t = useT();
  const title = page.key === 'local/asr' ? "Local transcription" : page.key === 'local/music/packs' ? "Beat and music analysis" : "Visual semantic search";
  return (
    <div style={pane}>
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {page.icon ? <Icon name={page.icon} size={18} /> : <VendorIcon vendor={page.vendor} size={18} />}
          <b style={{ fontSize: 13 }}>{t(title)}</b>
        </div>
        <div style={{ fontSize: 11.5, color: theme.textDim, marginTop: 3, paddingLeft: 26 }}>
          {t('Local models install on demand. Indexing, transcription, and analysis all run on this device.')}
        </div>
      </div>
      {page.key === 'local/asr' && <LocalAsrPane fields={fields} ctx={ctx} />}
      {page.key === 'local/music/packs' && <LocalModelPackPane
        packIds={['rhythm-lite', 'music-semantics-lite']}
        title="Beat and music analysis models"
        description="Models are never installed automatically. Once installed, beat and music-semantic analysis runs locally." />}
      {page.key === 'local/semantic/setup' && <SemanticModelPackPane />}
    </div>
  );
}

// ── Test connection ───────────────────────────────────────────────────────

interface ProbeRequestResult { body: ProbeResponse; staged: boolean; }
interface ProbeResponse { ok: boolean; message: string; latencyMs?: number; models?: string[]; }
interface ProbeShown { page: string; ok: boolean; message: string; }

/** Unsaved temporary values in the fields on this page → detect overrides; the empty string represents the default value for this test. */
function stagedOverrides(page: SettingsVendorPage, values: Values): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const f of page.fields) {
    const v = values[f.name];
    if (v !== undefined) overrides[f.name] = v.trim();
  }
  return overrides;
}

async function requestProbe(page: SettingsVendorPage, ctx: FieldCtx, translate: typeof t): Promise<ProbeRequestResult> {
  const overrides = stagedOverrides(page, ctx.values);
  if (page.kind === 'settings' && page.fields[0]) {
    const field = page.fields[0];
    const effectiveValue = ctx.values[field.name] ?? modelValue(ctx.status, field.name);
    if (effectiveValue?.trim()) overrides[field.name] = effectiveValue.trim();
    else delete overrides[field.name];
  }
  const staged = Object.keys(ctx.values).some((name) => page.fields.some((field) => field.name === name));
  const res = await fetch('/api/keys/test', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ page: page.key, overrides }),
  });
  const body = await res.json().catch(() => null) as ProbeResponse | null;
  if (!body || typeof body.message !== 'string') throw new Error(translate('Test request failed ({n})', { n: res.status }));
  return { body, staged };
}

export function TestConnectionRow({ page, ctx }: { page: SettingsVendorPage; ctx: FieldCtx }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProbeShown | null>(null);
  const shown = result && result.page === page.key ? result : null;

  const test = async (): Promise<void> => {
    setBusy(true); setResult(null);
    try {
      const { body, staged } = await requestProbe(page, ctx, t);
      const suffix = staged && body.ok ? t(' (tested with current input — remember to save)') : '';
      setResult({ page: page.key, ok: body.ok, message: t(body.message) + suffix });
      const modelField = page.fields.find((field) => field.discoverableModel);
      if (body.ok && modelField && Array.isArray(body.models)) {
        ctx.onModelsDiscovered(modelField.name, body.models);
      }
    } catch (err) {
      setResult({ page: page.key, ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const discoversModels = page.fields.some((field) => field.discoverableModel);
  const isProxy = page.key === 'agent/proxy';
  return (
    <div style={testRow}>
      <button type="button" onClick={() => { void test(); }} disabled={busy}
        style={{ ...testBtn, opacity: busy ? 0.6 : 1, cursor: busy ? 'default' : 'pointer' }}>
        {busy ? t('Testing…') : discoversModels ? t('Test & load models') : isProxy ? t('Test proxy connection') : t('Test connection')}
      </button>
      {shown && (
        <span style={{ ...testMsg, color: shown.ok ? ON : WARN }} title={shown.message}>
          {shown.ok ? '✓ ' : '✗ '}{shown.message}
        </span>
      )}
      {!shown && !busy && (
        <span style={{ ...testMsg, color: theme.textDim }}>
          {discoversModels
            ? t('Verifies the endpoint and key, then loads the models available from that API')
            : isProxy ? t('Uses the current proxy address to reach an external connectivity endpoint') : t('Sends one minimal request to verify the key and endpoint')}
        </span>
      )}
    </div>
  );
}

// ──Field rendering ────────────────────────────────────────────────────────

function selectedCodexModel(ctx: FieldCtx): CodexAgentModel | undefined {
  const selectedId = ctx.values.CODEX_MODEL ?? modelValue(ctx.status, 'CODEX_MODEL');
  return ctx.codex.models.find((model) => model.id === selectedId)
    ?? (selectedId ? undefined : ctx.codex.models.find((model) => model.isDefault));
}

function codexReasoningOptions(
  ctx: FieldCtx,
  formatDefault: (effort?: string) => string,
): readonly SelectOption[] {
  const model = selectedCodexModel(ctx);
  return [
    { value: '', label: formatDefault(model?.defaultReasoningEffort ?? undefined) },
    ...(model?.supportedReasoningEfforts.map((option) => ({
      value: option.reasoningEffort,
      label: option.reasoningEffort,
    })) ?? []),
  ];
}

function antigravityReasoningOptions(
  ctx: FieldCtx,
  formatDefault: (effort?: string) => string,
): readonly SelectOption[] {
  const selectedId = ctx.values.ANTIGRAVITY_MODEL ?? modelValue(ctx.status, 'ANTIGRAVITY_MODEL');
  const model = ctx.antigravity.models.find((item) => item.id === selectedId)
    ?? (selectedId ? undefined : ctx.antigravity.models.find((item) => item.isDefault));
  return [
    { value: '', label: formatDefault(model?.defaultReasoningEffort) },
    ...(model?.reasoningEfforts?.map((effort) => ({ value: effort, label: effort })) ?? []),
  ];
}

export function FieldRow({ field, ctx }: { field: SettingsField; ctx: FieldCtx }) {
  const t = useT();
  const { status, reveal, onStage, onToggleClear } = ctx;
  // value: undefined = no temporary changes; '' = temporary cache clear / return to default; the rest = temporary new values.
  const value = ctx.values[field.name];
  const st = status?.keys[field.name];
  const configured = Boolean(st?.configured);
  const stagedClear = value === '' && field.kind !== 'toggle';
  // Model / routing field echoes the current value of the server; secret / base url will never be backfilled.
  const shown = value ?? (isModelField(field) ? modelValue(status, field.name) : '');
  // Select uses the "default" option to clear; toggle's off/on itself is set/clear.
  const clearable = configured && field.kind !== 'select' && field.kind !== 'toggle';
  const discovered = field.name === 'CODEX_MODEL'
    ? ctx.codex.models.map((model) => model.id)
    : field.name === 'COPILOT_MODEL'
      ? ctx.copilot.models.filter((model) => model.supportsTools).map((model) => model.id)
      : field.name === 'CLAUDE_CODE_MODEL'
        ? ctx.claudeCode.models.map((model) => model.id)
        : field.name === 'ANTIGRAVITY_MODEL'
          ? ctx.antigravity.models.map((model) => model.id)
          : field.discoverableModel ? ctx.modelOptions[field.name] ?? [] : [];
  // Pickers offer only models that still work; a saved value survives filtering
  // and is warned about below instead of being silently dropped.
  const models = filterSelectableModels(discovered, { keep: shown });
  const options = field.name === 'CODEX_REASONING_EFFORT'
    ? codexReasoningOptions(ctx, (effort) => effort
      ? t('Model default ({name})', { name: effort })
      : t('Model default'))
    : field.name === 'COPILOT_REASONING_EFFORT'
      ? copilotReasoningOptions(ctx, t('Model default'))
      : field.name === 'ANTIGRAVITY_REASONING_EFFORT'
        ? antigravityReasoningOptions(ctx, (effort) => effort ? `Model Default (${effort})` : 'Model Default')
        : undefined;
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
      <span style={fieldHead}>
        <span style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 }}>
          {t(field.label)}
          {configured && <span style={sourceTag}>{st?.source === 'env' ? '.env.local' : t('This session')}</span>}
        </span>
        {clearable && (
          <button type="button" onClick={(e) => { e.preventDefault(); onToggleClear(field); }}
            style={{ ...clearBtn, color: stagedClear ? WARN : theme.textDim }}>
            {stagedClear ? t('Undo clear') : t('Clear@@remove')}
          </button>
        )}
      </span>
      {field.kind === 'toggle'
        ? <ToggleSwitch field={field} shown={shown} onStage={onStage} />
        : shouldRenderModelPicker(field, models.length)
          ? <ModelInput field={field} shown={shown} models={models} reveal={reveal}
              loading={(field.name === 'CODEX_MODEL' && ctx.codex.modelBusy)
                || (field.name === 'COPILOT_MODEL' && ctx.copilot.modelBusy)
                || (field.name === 'CLAUDE_CODE_MODEL' && ctx.claudeCode.modelBusy)
                || (field.name === 'ANTIGRAVITY_MODEL' && ctx.antigravity.modelBusy)}
              configured={configured} stagedClear={stagedClear} onStage={onStage} />
          : field.kind === 'select'
          ? <SelectInput field={field} status={status} shown={shown} options={options} onStage={onStage} />
          : field.kind === 'directory'
            ? <DirectoryInput field={field} shown={shown} stagedClear={stagedClear} onStage={onStage} />
            : <TextInput field={field} shown={shown} reveal={reveal} configured={configured}
                stagedClear={stagedClear} onStage={onStage} />}
      {field.note && <span style={{ fontSize: 10.5, color: theme.textDim }}>{t(field.note)}</span>}
      {isModelField(field) && <RetirementHint model={shown} />}
    </label>
  );
}

/** Switch field:''/Anything other than '0' = enabled (default), '0' = disabled. On = temporary storage ''(clear key to return to default),
 * Off = Temporary storage '0' - The semantics are naturally consistent with the "'' explicit clear" of buildPatch, and it will take effect immediately after saving. */
function ToggleSwitch({ field, shown, onStage }: {
  field: SettingsField; shown: string;
  onStage: (field: SettingsField, raw: string) => void;
}) {
  const t = useT();
  const on = shown !== '0';
  return (
    <Switch on={on} onToggle={() => onStage(field, on ? '0' : '')}>{on ? t('Enabled') : t('Disabled')}</Switch>
  );
}

export function Switch({ on, onToggle, children }: { on: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button
      type="button" role="switch" aria-checked={on}
      onClick={(e) => { e.preventDefault(); onToggle(); }}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 8, alignSelf: 'flex-start',
        font: 'inherit', fontSize: 11.5, color: on ? ON : theme.textDim,
        background: 'none', border: 'none', padding: '2px 0', cursor: 'pointer',
      }}
    >
      <span aria-hidden style={{
        width: 30, height: 17, borderRadius: 999, position: 'relative', flexShrink: 0,
        background: on ? ON : theme.border, transition: 'background .18s ease',
      }}>
        <span style={{
          position: 'absolute', top: 2, left: on ? 15 : 2, width: 13, height: 13,
          borderRadius: '50%', background: theme.textStrong, transition: 'left .18s ease',
          boxShadow: `0 1px 3px ${themeAlpha.shadow(0.4)}`,
        }} />
      </span>
      {children}
    </button>
  );
}

function DirectoryInput({ field, shown, stagedClear, onStage }: {
  field: SettingsField; shown: string; stagedClear: boolean;
  onStage: (field: SettingsField, raw: string) => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = window.openChatCutDesktop?.selectDirectory;
  const pick = async (): Promise<void> => {
    if (!picker) return;
    setBusy(true); setError(null);
    try {
      const selected = await picker(shown || undefined);
      if (selected) onStage(field, selected);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('Could not open the folder picker'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'stretch', gap: 7 }}>
        <input type="text" autoComplete="off" spellCheck={false} value={shown}
          onChange={(e) => onStage(field, e.target.value)}
          placeholder={fieldPlaceholder(field, false, stagedClear)}
          style={{ ...(stagedClear ? { ...input, border: `0.5px solid ${WARN}` } : input), minWidth: 0 }} />
        <button type="button" onClick={(e) => { e.preventDefault(); void pick(); }}
          disabled={!picker || busy} title={!picker ? t('Folder picker is available in the desktop app only') : t('Choose media storage directory')}
          style={{ ...browseBtn, opacity: !picker || busy ? 0.55 : 1 }}>
          {busy ? t('Choosing…@@short') : t('Choose Folder')}
        </button>
      </div>
      {!picker && <span style={fieldHint}>{t('The folder picker is available in the desktop app only. Enter an absolute path manually in the browser.')}</span>}
      {error && <span style={{ ...fieldHint, color: WARN }}>{error}</span>}
    </>
  );
}

function SelectInput({ field, status, shown, options, onStage }: {
  field: SettingsField; status: KeyStatusResponse | null; shown: string;
  options?: readonly SelectOption[];
  onStage: (field: SettingsField, raw: string) => void;
}) {
  const opts = options ?? selectOptions(field);
  const unknown = shown !== '' && !opts.some((o) => o.value === shown);  // Manually changing the value of.env.local is also displayed faithfully
  return (
    <select value={shown} onChange={(e) => onStage(field, e.target.value)} style={select}>
      {unknown && <option value={shown}>{shown}</option>}
      {opts.map((o) => (
        <option key={o.value} value={o.value}>{selectOptionLabel(status, field, o)}</option>
      ))}
    </select>
  );
}
