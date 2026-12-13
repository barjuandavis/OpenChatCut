import {
  LLM_PROVIDER_PRESETS,
  isLocalLlmProvider,
  llmProviderConfigNames,
} from '../../../shared/llm-providers';
import type { VendorId } from './vendorIcons';
import { secret, text, type SettingsVendorPage } from './settingsFields';

const llmPage = (preset: (typeof LLM_PROVIDER_PRESETS)[number]): SettingsVendorPage => {
  const names = llmProviderConfigNames(preset.id);
  return {
    key: `llm/${preset.id}`,
    vendor: preset.id as VendorId,
    title: preset.label,
    note: "Each provider keeps its own endpoint, key, and model. Test the connection, then choose from the models returned by that API.",
    fields: [
      {
        name: names.baseUrl,
        label: 'API URL',
        kind: 'text',
        defaultLabel: preset.baseUrl,
        note: "Enter the complete API prefix. You can use the official endpoint, your own gateway, or a compatible relay.",
      },
      secret(names.apiKey, isLocalLlmProvider(preset.id) ? "API Key (optional)" : 'API Key'),
      ...(preset.id === 'openai' ? [{
        name: 'LLM_OPENAI_API_MODE',
        label: "API format",
        kind: 'select' as const,
        defaultLabel: "Responses API (recommended)",
        note: "Choose the protocol your service actually supports. OpenAI uses the Responses API; compatible services use Chat Completions.",
        options: [{ value: 'chat', label: 'Chat Completions API' }],
      }] : []),
      {
        name: names.model,
        label: "Model",
        kind: 'text',
        defaultLabel: preset.defaultModel,
        discoverableModel: true,
        note: "After testing, choose a returned model or enter a model ID manually.",
        options: [{ value: preset.defaultModel, label: preset.defaultModel }],
      },
    ],
  };
};

const CODEX_PAGE: SettingsVendorPage = {
  key: 'llm/codex',
  vendor: 'openai',
  title: 'OpenAI · Codex',
  connection: 'codex',
  note: "Sign in with a ChatGPT subscription. The official Codex CLI manages credentials, renewal, and logout; OpenChatCut never reads or displays OAuth credentials.",
  fields: [
    {
      name: 'CODEX_MODEL', label: "Codex model", kind: 'text',
      defaultLabel: "Codex default model", discoverableModel: true,
      note: "After signing in, load the models available to this account or enter a model ID manually.",
    },
    {
      name: 'CODEX_REASONING_EFFORT', label: "Reasoning effort", kind: 'select',
      options: [{ value: '', label: "Model default" }],
      note: "Load models to see the effort levels supported by the current model. Leave this unset to use the model default.",
    },
  ],
};

const COPILOT_PAGE: SettingsVendorPage = {
  key: 'llm/copilot',
  vendor: 'copilot',
  title: 'GitHub Copilot',
  connection: 'copilot',
  note: "Use a GitHub Copilot subscription: the official Copilot CLI manages sign-in and credentials (run `copilot login` in a terminal). OpenChatCut drives the editing tools directly through the Copilot SDK and never reads or displays credentials. Session state is isolated in ~/.openchatcut/copilot and does not affect your own ~/.copilot.",
  fields: [
    {
      name: 'COPILOT_MODEL', label: "Copilot model", kind: 'text',
      defaultLabel: "Copilot default model", discoverableModel: true,
      note: "After signing in, load the models available to this subscription or enter a model ID manually. Only tool-calling models can be used for editing.",
    },
    {
      name: 'COPILOT_REASONING_EFFORT', label: "Reasoning effort", kind: 'select',
      options: [{ value: '', label: "Model default" }],
      note: "Load models to see the effort levels supported by the current model. Leave this unset to use the model default.",
    },
  ],
};

const CLAUDE_CODE_PAGE: SettingsVendorPage = {
  key: 'llm/claude-code',
  vendor: 'anthropic',
  title: 'Anthropic Claude (Agent SDK)',
  connection: 'claude-code',
  note: 'Powered by the official Claude Agent SDK (@anthropic-ai/claude-agent-sdk). '
    + 'Authentication stays local via claude auth login; OpenChatCut never reads, stores, or displays your credentials or OAuth tokens.',
  fields: [
    {
      name: 'CLAUDE_CODE_MODEL', label: 'Claude model', kind: 'text',
      defaultLabel: 'Claude default model', discoverableModel: true,
      note: 'After signing in, choose from models discovered by the Claude Agent SDK or enter a model alias manually (e.g. sonnet, opus, haiku).',
    },
  ],
};

const ANTIGRAVITY_PAGE: SettingsVendorPage = {
  key: 'llm/antigravity',
  vendor: 'antigravity',
  title: 'Google · Antigravity',
  connection: 'antigravity',
  note: 'Sign in with your Google account via the official Antigravity CLI (agy acp --login). '
    + 'OpenChatCut never collects, stores, or displays OAuth credentials.',
  fields: [
    {
      name: 'ANTIGRAVITY_MODEL',
      label: 'Antigravity model',
      kind: 'text',
      defaultLabel: 'Antigravity model',
      discoverableModel: true,
      note: 'Select a discovered model after signing in, or enter a model ID manually.',
    },
    {
      name: 'ANTIGRAVITY_REASONING_EFFORT',
      label: 'Reasoning effort',
      kind: 'select',
      options: [{ value: '', label: 'Model default' }],
      note: 'Shows supported levels for the selected model; leave blank to use the model default.',
    },
  ],
};

const XAI_OAUTH_PAGE: SettingsVendorPage = {
  key: 'llm/xai-oauth', vendor: 'xai-oauth', title: "xAI · Grok (Subscription sign-in)",
  connection: 'xai-oauth',
  note: "Sign in with your SuperGrok or X Premium+ subscription: the official Grok CLI owns login and credentials (run grok login in a terminal); OpenChatCut imports the session and refreshes it automatically, and never reads or displays OAuth credentials.",
  fields: [{
    name: 'LLM_XAI_OAUTH_MODEL', label: "Model", kind: 'text', defaultLabel: 'grok-4.6',
    discoverableModel: true,
    note: "After testing, choose a returned model or enter a model ID manually.",
    options: [{ value: 'grok-4.6', label: 'grok-4.6' }],
  }],
};

// Sponsored placement: OFox sits right after OpenAI · Codex in Agent 大脑,
// independent of its position in LLM_PROVIDER_PRESETS.
const OFOX_PRESET = LLM_PROVIDER_PRESETS.find((preset) => preset.id === 'ofox');
const AGENT_VENDOR_PAGES: readonly SettingsVendorPage[] = [
  CLAUDE_CODE_PAGE,
  ANTIGRAVITY_PAGE,
  ...LLM_PROVIDER_PRESETS.flatMap((preset) => {
    if (preset.id === 'xai-oauth') return [XAI_OAUTH_PAGE];
    if (preset.id === 'ofox') return [];
    const page = llmPage(preset);
    if (preset.id !== 'openai') return [page];
    return OFOX_PRESET
      ? [page, CODEX_PAGE, llmPage(OFOX_PRESET), COPILOT_PAGE]
      : [page, CODEX_PAGE, COPILOT_PAGE];
  }),
];

const VISION_PAGE: SettingsVendorPage = {
  key: 'llm/vision', vendor: 'vision', title: "Vision understanding", fields: [],
};

export const PROXY_PAGE: SettingsVendorPage = {
  key: 'agent/proxy', vendor: 'proxy', title: "Network proxy", kind: 'settings',
  note: "If your network cannot reach overseas model APIs (Gemini / OpenAI / Anthropic / Mistral, etc.), enter a local proxy URL here, such as http://127.0.0.1:7890. Leave empty to use system environment variables (HTTPS_PROXY / HTTP_PROXY). Applies to Agent models, AI generation, model downloads, and R2 cloud sync.",
  fields: [text('PROXY_URL', "Proxy URL", "Example: http://127.0.0.1:7890")],
};

export const AGENT_VENDOR_PAGES_WITH_VISION: readonly SettingsVendorPage[] = [
  ...AGENT_VENDOR_PAGES,
  VISION_PAGE,
];
