import { FAL_MODELS } from '../../../shared/fal-models';
// Set the information architecture of the panel (first-level classification → second-level capability group → third-level provider page → fields) and pure display logic.
// Three columns: Left tree = Category → Capability; Middle column = Vendor list under this capability; Right column = Configuration page of the selected vendor.
// Agent LLM saves independent API URLs, API Keys and models for each vendor; the capability to generate classes can be additionally provided
// Default provider route. Layout/interaction is in SettingsDialog.tsx, vendor icons are in vendorIcons.tsx.
// Security invariant: the secret field only has a Boolean status, and the value will never be backfilled; the model/routing field is a non-secret configuration,
// The current value is echoed through the models channel of GET /api/keys (server-side NON_SECRET_NAMES whitelist).
import { t } from '../../i18n/locale';
import {
  isLocalLlmProvider,
  llmProviderConfigNames,
} from '../../../shared/llm-providers';
import type { CodexAgentStatus } from '../../../shared/codex-agent';
import type { CopilotAgentStatus } from '../../../shared/copilot-agent';
import type { ClaudeCodeAgentStatus } from '../../../shared/claude-code-agent';
import type { AntigravityAgentStatus } from '../../../shared/antigravity-agent';
import type { VendorId } from './vendorIcons';
import {
  directory,
  modelPicker,
  modelText,
  routeSelect,
  secret,
  text,
  type KeyStatusResponse,
  type SelectOption,
  type SettingsCategory,
  type SettingsField,
  type SettingsGroup,
  type SettingsVendorPage,
} from './settingsFields';
import {
  LOCAL_ASR_SETTINGS_ROUTE,
  ROUTE_NEEDS,
  TRANSCRIPTION_SETTINGS_GROUP,
  VOICE_SETTINGS_GROUP,
  localAsrPage,
} from './settingsMediaProviders';
import { AGENT_VENDOR_PAGES_WITH_VISION, PROXY_PAGE } from './settingsAgentProviders';
import { SOUND_SETTINGS_GROUP } from './settingsSchemaSound';
import { WEB_SEARCH_VENDORS } from './settingsSchemaWeb';

export type {
  FieldKind,
  KeyState,
  KeyStatusResponse,
  SelectOption,
  SettingsCategory,
  SettingsField,
  SettingsGroup,
  SettingsVendorPage,
} from './settingsFields';

const MINIMAX_NOTE = "One MiniMax key covers every capability (image / voice / video / music) — configure once.";
const minimaxPage = (cap: string, modelField: SettingsField, title = 'MiniMax', vendor: VendorId = 'minimax'): SettingsVendorPage => ({
  key: `${cap}/${vendor}`, vendor, title, note: MINIMAX_NOTE,
  fields: [
    secret('MINIMAX_API_KEY', 'API Key'),
    text('MINIMAX_BASE_URL', 'Base URL', "Default https://api.minimaxi.com"),
    modelField,
  ],
});

// BytePlus ModelArk serves image (Seedream) and video (Seedance) from the same Key/Base URL,
// separate from LLM_BYTEPLUS_* (Agent chat) — same sharing convention as MiniMax above.
const BYTEPLUS_NOTE = "One BytePlus ModelArk key covers image and video generation; it is separate from the BytePlus configuration under Agent Brain.";
const byteplusPage = (cap: string, modelField: SettingsField, title = 'BytePlus · ModelArk'): SettingsVendorPage => ({
  key: `${cap}/byteplus`, vendor: 'byteplus', title, note: BYTEPLUS_NOTE,
  fields: [
    secret('BYTEPLUS_API_KEY', 'API Key'),
    text('BYTEPLUS_BASE_URL', 'Base URL', "Default https://ark.ap-southeast.bytepluses.com/api/v3"),
    modelField,
  ],
});

const falPage = (cap: 'image' | 'video'): SettingsVendorPage => ({
  key: `${cap}/fal`, vendor: 'fal', title: 'Fal.ai',
  note: "Select Fal.ai as the default provider, then choose a model. An explicit model request in chat overrides this default.",
  fields: [
    secret('FAL_KEY', 'API Key'),
    {
      name: cap === 'image' ? 'FAL_IMAGE_MODEL' : 'FAL_VIDEO_MODEL',
      label: cap === 'image' ? "Image model" : "Video model", kind: 'select',
      options: [
        { value: '', label: "Ask every time (default)" },
        ...FAL_MODELS.filter((model) => model.kind === cap).map(({ id, label }) => ({ value: id, label })),
      ],
    },
  ],
});

// Basic web research provider (web_search / web_browser). Parallel is the keyless
// Search MCP compiled into the server; Firecrawl needs its API key. One select keeps
// the value in the WEB_SEARCH_PROVIDER keystore slot, so a future provider (e.g.
// Keenable) is one more option here and no wiring changes.
export const WEB_SEARCH_PROVIDER_FIELD: SettingsField = {
  name: 'WEB_SEARCH_PROVIDER',
  label: "Web search provider",
  kind: 'select',
  note: "Parallel searches the web with no key; Firecrawl needs its API key. When disabled, web_search / web_browser fail fast. Leaving it empty behaves like Firecrawl.",
  options: [
    { value: '', label: "Default (Firecrawl, key required)" },
    { value: 'firecrawl', label: "Firecrawl (key required)" },
    { value: 'parallel', label: "Parallel (no key needed)" },
    { value: 'keenable', label: "Keenable (no key needed)" },
    { value: 'disabled', label: "Disable web search" },
  ],
};

export const SETTINGS_CATEGORIES: readonly SettingsCategory[] = [
  {
    key: 'agent', title: "Agent Model", icon: 'sparkles',
    groups: [
      { key: 'llm', title: "Agent Brain",
        hint: "Core of chat and tool calls — chat is unavailable until configured.",
        vendors: AGENT_VENDOR_PAGES_WITH_VISION },
    ],
  },
  {
    key: 'proxy', title: "Network proxy", icon: 'plug',
    groups: [
      { key: 'proxy', title: "Network proxy", hint: "Configure the proxy URL used by the server to access overseas APIs.", vendors: [PROXY_PAGE] },
    ],
  },
  {
    key: 'generation', title: "AI Generation", icon: 'image',
    groups: [
      { key: 'image', title: "Image@@generate", hint: "submit_image · Text-to-image / image-to-image; any one vendor works.",
        route: routeSelect('PREFERRED_IMAGE_VENDOR', [
          { value: 'fal', label: 'Fal.ai' },
          { value: 'gpt-image-2', label: 'OpenAI gpt-image' },
          { value: 'nano-banana', label: 'Gemini Nano Banana' },
          { value: 'image-01', label: 'MiniMax' },
          { value: 'wavespeed', label: 'WaveSpeed' },
          { value: 'byteplus', label: 'BytePlus · Seedream' },
          { value: 'grok-imagine', label: 'xAI Grok Imagine' },
          { value: 'agnes-image', label: 'Agnes Image' },
        ]),
        vendors: [
          { key: 'image/openai', vendor: 'openai', title: 'OpenAI', fields: [
            secret('IMAGE_API_KEY', 'API Key（gpt-image）'),
            text('IMAGE_BASE_URL', 'Base URL', "Default https://api.openai.com"),
          ] },
          { key: 'image/gemini', vendor: 'gemini', title: 'Google Gemini', fields: [
            secret('GEMINI_API_KEY', 'API Key（Nano Banana）'),
            text('GEMINI_BASE_URL', 'Base URL', "Default https://generativelanguage.googleapis.com"),
            modelText('GEMINI_IMAGE_MODEL', "Image model", 'gemini-3.1-flash-image'),
          ] },
          falPage('image'),
          minimaxPage('image', modelPicker('MINIMAX_IMAGE_MODEL', "Image model", 'image-01', ['image-01', 'image-01-live'])),
          { key: 'image/wavespeed', vendor: 'wavespeed', title: 'WaveSpeed', fields: [
            secret('WAVESPEED_API_KEY', 'API Key'),
            text('WAVESPEED_BASE_URL', 'Base URL', "Default https://api.wavespeed.ai"),
            modelText('WAVESPEED_IMAGE_MODEL', "Image model", 'bytedance/seedream-v5.5'),
          ] },
          byteplusPage('image', modelText('BYTEPLUS_IMAGE_MODEL', "Image model", 'seedream-4-5-251128',
            "After testing, choose a returned model or enter a model ID manually.", true), 'BytePlus · Seedream'),
          { key: 'image/xai', vendor: 'xai', title: 'xAI · Grok Imagine',
            note: "Generates images with your xAI subscription session (SuperGrok / X Premium+, preferred) or LLM_XAI_API_KEY. Text-to-image: up to 4 images, 1K / 2K.",
            fields: [
              modelText('XAI_IMAGE_MODEL', "Image model", 'grok-imagine-image-2.0',
                "After testing, choose a returned model or enter a model ID manually.", true),
            ] },
          { key: 'image/agnes', vendor: 'agnes', title: 'Agnes AI',
            note: "Agnes Image 2.5 Flash: text-to-image and image-to-image. Size tiers 1K/2K/3K/4K, with many aspect ratios.",
            fields: [
              secret('AGNES_IMAGE_API_KEY', 'API Key'),
              text('AGNES_IMAGE_BASE_URL', 'Base URL', "Default https://apihub.agnes-ai.com/v1"),
              modelText('AGNES_IMAGE_MODEL', "Image model", 'agnes-image-2.5-flash'),
            ] },
        ] },
      VOICE_SETTINGS_GROUP,
      { key: 'video', title: "Video@@generate", hint: "submit_video · Text / image to video; any one vendor works.",
        route: routeSelect('PREFERRED_VIDEO_VENDOR', [
          { value: 'fal', label: 'Fal.ai' },
          { value: 'seedance2', label: 'Seedance' },
          { value: 'kling', label: "Kling@@short" },
          { value: 'hailuo', label: "MiniMax Hailuo" },
          { value: 'byteplus', label: 'BytePlus · Seedance' },
          { value: 'grok-imagine-video', label: 'xAI Grok Imagine' },
          { value: 'gemini-omni', label: 'Google · Gemini Omni' },
          { value: 'ofox', label: "OFox · Multi-model" },
          { value: 'agnes-video', label: 'Agnes Video' },
        ]),
        vendors: [
          falPage('video'),
          { key: 'video/seedance', vendor: 'seedance', title: "Seedance · Volcano", fields: [
            secret('SEEDANCE_API_KEY', 'API Key'),
            text('SEEDANCE_BASE_URL', 'Base URL', "Default https://ark.cn-beijing.volces.com/api/v3"),
            modelText('SEEDANCE_VIDEO_MODEL', "Video model", 'doubao-seedance-2-0-260128'),
          ] },
          { key: 'video/kling', vendor: 'kling', title: "Kling", fields: [
            secret('KLING_API_KEY', 'API Key'),
            text('KLING_BASE_URL', 'Base URL', "Default https://api-singapore.klingai.com"),
            modelText('KLING_VIDEO_MODEL', "Video model", 'kling-v3-omni'),
          ] },
          minimaxPage('video', modelPicker('MINIMAX_VIDEO_MODEL', "Video model", 'MiniMax-Hailuo-02',
            ['MiniMax-Hailuo-02', 'MiniMax-Hailuo-2.3', 'MiniMax-Hailuo-2.3-Fast', 'S2V-01']), "MiniMax Hailuo", 'hailuo'),
          byteplusPage('video', modelText('BYTEPLUS_VIDEO_MODEL', "Video model", 'seedance-1-5-pro-251215',
            "After testing, choose a returned model or enter a model ID manually.", true), 'BytePlus · Seedance'),
          { key: 'video/xai', vendor: 'xai', title: "xAI · Grok Imagine (Video)",
            note: "Generates videos with your xAI subscription session (SuperGrok / X Premium+, preferred) or LLM_XAI_API_KEY. Text-to-video: 1–15s, audio track included, 480p / 720p / 1080p.",
            fields: [
              modelText('XAI_VIDEO_MODEL', "Video model", 'grok-imagine-video-1.5',
                "After testing, choose a returned model or enter a model ID manually.", true),
            ] },
          { key: 'video/gemini-omni', vendor: 'gemini', title: 'Google · Gemini Omni Flash',
            note: "Uses GEMINI_API_KEY (same key as Nano Banana images). Text-to-video / image-to-video / first and last frame / up to 6 reference images; 16:9 and 9:16 only; 360p / 720p / 1080p / 4k; 3–15 seconds (3–10 with first and last frames, 10 when unset). Default model gemini-omni-1.2-flash.",
            fields: [
              secret('GEMINI_API_KEY', 'API Key'),
              text('GEMINI_BASE_URL', 'Base URL', "Default https://generativelanguage.googleapis.com"),
              modelText('GEMINI_OMNI_VIDEO_MODEL', "Video model", 'gemini-omni-1.2-flash',
                "Omni video model ID from Google AI Studio / the Gemini API."),
            ] },
          { key: 'video/ofox', vendor: 'ofox', title: "OFox · Multi-model Gateway",
            note: "Generates videos with LLM_OFOX_API_KEY (configure OFox under Agent providers). One key covers Seedance, Wan and other video models; supports text-to-video, first-frame / first-and-last-frame image-to-video, and up to 9 reference images; duration/resolution are validated per model by the API, 2–30 seconds.",
            fields: [
              modelText('OFOX_VIDEO_MODEL', "Video model", 'bytedance/seedance-2.0-fast',
                "After testing, choose a returned model or enter a model ID manually.", true),
            ] },
          { key: 'video/agnes', vendor: 'agnes', title: 'Agnes AI',
            note: "Agnes Video 2.5 Flash: text-to-video, first/last-frame control and image/audio references. Fixed 720p, 4–12 seconds.",
            fields: [
              secret('AGNES_VIDEO_API_KEY', 'API Key'),
              text('AGNES_VIDEO_BASE_URL', 'Base URL', "Default https://apihub.agnes-ai.com/v1"),
              modelText('AGNES_VIDEO_MODEL', "Video model", 'agnes-video-2.5-flash'),
            ] },
        ] },
      { key: 'music', title: "Music@@generate", hint: "submit_music · Text or finished cut to soundtrack; any one vendor works.",
        route: routeSelect('PREFERRED_MUSIC_VENDOR', [
          { value: 'mureka', label: 'Mureka' },
          { value: 'minimax', label: 'MiniMax' },
          { value: 'atlas', label: 'Atlas Cloud' },
          { value: 'sonilo', label: 'Sonilo' },
        ]),
        vendors: [
          { key: 'music/mureka', vendor: 'mureka', title: 'Mureka', fields: [
            secret('MUREKA_API_KEY', 'API Key'),
            text('MUREKA_BASE_URL', 'Base URL', "Default https://api.mureka.ai"),
            modelText('MUREKA_MUSIC_MODEL', "Music model", 'auto'),
          ] },
          minimaxPage('music', modelPicker('MINIMAX_MUSIC_MODEL', "Music model", 'music-2.6',
            ['music-3.0', 'music-2.6', 'music-3.0-free', 'music-2.6-free', 'music-cover', 'music-cover-free'])),
          { key: 'music/atlas', vendor: 'atlas', title: 'Atlas Cloud', fields: [
            secret('ATLASCLOUD_API_KEY', 'API Key'),
            text('ATLASCLOUD_API_BASE', 'Base URL', "Default https://api.atlascloud.ai/api/v1"),
            modelPicker('ATLASCLOUD_MUSIC_MODEL', "Music model", 'minimax/music-2.6', ['minimax/music-2.6']),
          ] },
          { key: 'music/sonilo', vendor: 'sonilo', title: 'Sonilo',
            note: "Generates from the finished cut: hand Sonilo the rendered video and the music follows its pacing (one optional style hint; works without one). Music is licensed, safe for commercial use (terms apply); each track comes with a license_id record. The same key also powers video-matched sound effects (submit_sound, royalty-free).",
            fields: [
              secret('SONILO_API_KEY', 'API Key'),
              text('SONILO_BASE_URL', 'Base URL', "Default https://api.sonilo.com"),
            ] },
        ] },
      SOUND_SETTINGS_GROUP,
    ],
  },
  {
    key: 'assets', title: "Assets · Transcription", icon: 'folder',
    groups: [
      { key: 'stock', title: "Stock Media", hint: "search_stock_media · Search commercially usable photos / videos.",
        vendors: [
          { key: 'stock/pexels', vendor: 'pexels', title: 'Pexels', fields: [secret('PEXELS_API_KEY', 'API Key')] },
          { key: 'stock/pixabay', vendor: 'pixabay', title: 'Pixabay', fields: [secret('PIXABAY_API_KEY', 'API Key')] },
          { key: 'stock/unsplash', vendor: 'unsplash', title: 'Unsplash', fields: [secret('UNSPLASH_ACCESS_KEY', 'Access Key')] },
          { key: 'stock/freesound', vendor: 'freesound', title: 'Freesound', fields: [secret('FREESOUND_API_KEY', 'API Key')] },
        ] },
      TRANSCRIPTION_SETTINGS_GROUP,
    ],
  },
  {
    key: 'cloud', title: "Storage", icon: 'cloud',
    groups: [
      { key: 'storage', title: "Default project location", hint: "The default location for new projects and generated media, plus optional R2 cloud backup.",
        vendors: [
          { key: 'storage/projects', vendor: 'localdisk', title: "Default project location",
            note: "New projects, version history, and app-generated media are stored here. In the desktop app, external files and folders stay in place and are referenced; browser sessions upload a managed copy. Changes take effect after restarting the app.",
            fields: [
              directory('OPENCHATCUT_DATA_DIR', "Default project location", "Default app data folder",
                "Choose a folder on desktop, save and review the relocation plan, then close the project store and restart to migrate. Clearing relocates back to the default folder."),
              directory('MEDIA_DIR', "Media storage folder", "Follow the default project location",
                "Uploaded copies, compatible videos and generated media are stored here. Referenced originals may still require compatible files. Clear to follow the project location."),
            ] },
          { key: 'storage/r2', vendor: 'r2', title: 'Cloudflare R2',
            note: "Without this, media stays on this machine. Once configured, uploads are also written to R2; missing local files are restored through the local service while source URLs stay unchanged. Changes apply immediately. Create a bucket and an Object Read & Write API token in R2 to get the four values below.",
            fields: [
              { name: 'R2_ENABLED', label: "Cloud sync", kind: 'toggle',
                note: "When off, new uploads stay local only (keys kept, files already in the cloud unaffected); re-enable to resume write-through." },
              secret('R2_ACCOUNT_ID', 'Account ID'),
              secret('R2_ACCESS_KEY_ID', 'Access Key ID'),
              secret('R2_SECRET_ACCESS_KEY', 'Secret Access Key'),
              secret('R2_BUCKET', "Bucket name"),
            ] },
        ] },
    ],
  },
  {
    key: 'tools', title: "Power Tools", icon: 'sliders',
    groups: [
      { key: 'sandbox', title: "Sandbox Execution", hint: "run_code · Run ffmpeg / node / python in a cloud sandbox.",
        vendors: [
          { key: 'sandbox/e2b', vendor: 'e2b', title: 'E2B',
            note: "An isolated Linux sandbox in the cloud — never touches local files. The Agent uses it for run_code: ffprobe to probe media duration / dimensions / codecs, ffmpeg to transcode / extract frames / process AV, and node / python skill scripts; results come back and local tools apply them to the timeline. Leaving it unset only affects these tools — editing and preview are unaffected.",
            fields: [
              secret('E2B_API_KEY', 'API Key'),
              text('E2B_TEMPLATE', "Template ID (optional)", undefined,
                "The default template has no ffmpeg; for transcode / frame-extraction tasks, build a template with ffmpeg and enter its ID."),
            ] },
        ] },
      { key: 'web', title: "Web Scraping", hint: "web_browser · web_search · Web search and page reads (Keenable needs no key).",
        route: WEB_SEARCH_PROVIDER_FIELD,
        vendors: WEB_SEARCH_VENDORS,
      },
      { key: 'publish', title: "Social Publishing", hint: "publish_to_social · Publish finished exports to TikTok, Instagram, YouTube and more.",
        vendors: [
          { key: 'publish/upload-post', vendor: 'uploadpost', title: 'Upload-Post',
            note: "One key publishes to TikTok, Instagram, YouTube, LinkedIn, Facebook, X, Threads, Pinterest and Bluesky. Create a profile in Upload-Post, connect your accounts to it, then enter the profile name below. The Agent always previews the platforms, title and video and waits for your confirmation before uploading; YouTube defaults to private.",
            fields: [
              secret('UPLOAD_POST_API_KEY', 'API Key'),
              text('UPLOAD_POST_PROFILE', 'Profile', undefined, "The Upload-Post profile name (created in the Upload-Post dashboard, with your social accounts connected)."),
              text('UPLOAD_POST_BASE_URL', 'Base URL', "Default https://api.upload-post.com",
                "Enter your own Upload-Post endpoint when self-hosting or going through a proxy."),
            ] },
        ] },
    ],
  },
  {
    key: 'interface', title: "Interface", icon: 'layoutPanel',
    groups: [
      { key: 'display', title: "Show", hint: "Interface scale and display settings.",
        vendors: [
          { key: 'display/scale', vendor: 'localasr', title: "Interface scale",
            note: "Adjust the entire editor scale (80%–150%). Desktop changes apply immediately after saving; Ctrl/Cmd + +/- adjusts quickly, and Ctrl/Cmd + 0 resets. In the browser, use the browser zoom controls.",
            fields: [
              { name: 'UI_SCALE', label: "Interface scale", kind: 'select', defaultLabel: '100%',
                options: [
                  { value: '0.8', label: '80%' },
                  { value: '0.9', label: '90%' },
                  { value: '1', label: '100%' },
                  { value: '1.1', label: '110%' },
                  { value: '1.25', label: '125%' },
                  { value: '1.5', label: '150%' },
                ] },
            ] },
        ] },
    ],
  },
  {
    key: 'local', title: "Local models", icon: 'database',
    groups: [
      { key: 'local', title: "Local models", hint: "Local transcription, beat/music analysis, and visual semantic search. Models are installed on demand and data stays on this machine.",
        vendors: [
          { key: LOCAL_ASR_SETTINGS_ROUTE, vendor: 'localasr', title: "Local transcription", icon: 'mic', kind: 'local-models', fields: localAsrPage.fields },
          { key: 'local/music/packs', vendor: 'localasr', title: "Beat and music analysis", icon: 'music', kind: 'local-models', fields: [] },
          { key: 'local/semantic/setup', vendor: 'localasr', title: "Visual semantic search", icon: 'search', kind: 'local-models', fields: [] },
        ] },
    ],
  },
];

/** Temporary changes: field name in map = temporary storage; '' = clear explicitly (model fields will return to default).*/
export type StagedValues = Record<string, string>;

export function omitKey(obj: StagedValues, name: string): StagedValues {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => k !== name));
}

/** '' is explicitly cleared and sent as is; non-null values ​​are sent after trimming; pure blank input is regarded as unchanged (to prevent misclearing).*/
export function buildPatch(values: StagedValues): Record<string, string> {
  const patch: Record<string, string> = {};
  for (const [name, raw] of Object.entries(values)) {
    if (raw === '') patch[name] = '';
    else if (raw.trim() !== '') patch[name] = raw.trim();
  }
  return patch;
}

export function savedMessage(): string {
  return t('Saved · Tools take effect immediately; the Agent sees it from the next message');
}

/** Whether the field goes through the non-confidential models value channel (current value echo; temporary baseline = current value on the server; clear = return to default).*/
export function isModelField(field: SettingsField): boolean {
  return field.kind === 'select' || field.kind === 'toggle' || field.defaultLabel !== undefined;
}

/** Current model/routing value on the server ('' = not set = use default).*/
export function modelValue(status: KeyStatusResponse | null, name: string): string {
  return status?.models?.[name] ?? '';
}

/** provider page "Configured": Every secret field on the page is configured; */
export function vendorConfigured(
  status: KeyStatusResponse | null,
  page: SettingsVendorPage,
  codexStatus?: CodexAgentStatus | null,
  copilotStatus?: CopilotAgentStatus | null,
  claudeCodeStatus?: ClaudeCodeAgentStatus | null,
  antigravityStatus?: AntigravityAgentStatus | null,
): boolean {
  if (page.connection === 'codex') return Boolean(codexStatus?.installed && codexStatus.account?.type === 'chatgpt');
  if (page.connection === 'copilot') return Boolean(copilotStatus?.installed && copilotStatus.supported && copilotStatus.authenticated);
  if (page.connection === 'claude-code') return Boolean(claudeCodeStatus?.installed && claudeCodeStatus.account?.loggedIn);
  if (page.connection === 'antigravity') return Boolean(antigravityStatus?.installed && antigravityStatus.account?.loggedIn);
  if (page.connection === 'xai-oauth') return Boolean(status?.keys?.LLM_XAI_OAUTH_API_KEY?.configured);
  if (!status) return false;
  if (isLocalLlmProvider(page.vendor)) {
    const names = llmProviderConfigNames(page.vendor);
    return Boolean(status.models[names.model]?.trim());
  }
  const secrets = page.fields.filter((f) => f.kind === 'secret');
  if (secrets.length === 0) return page.fields.some((f) => Boolean(status.keys[f.name]?.configured));
  return secrets.every((f) => Boolean(status.keys[f.name]?.configured));
}
/** Determination of configured capability group: LLM and proxy are page-backed; others use server capability flags. */
export function groupConfigured(
  status: KeyStatusResponse | null,
  group: SettingsGroup,
  codexStatus?: CodexAgentStatus | null,
  copilotStatus?: CopilotAgentStatus | null,
  claudeCodeStatus?: ClaudeCodeAgentStatus | null,
  antigravityStatus?: AntigravityAgentStatus | null,
): boolean {
  if (group.key === 'llm' || group.key === 'proxy') {
    return group.vendors.some((page) =>
      vendorConfigured(status, page, codexStatus, copilotStatus, claudeCodeStatus, antigravityStatus));
  }
  return status ? Boolean(status.caps[group.key]) : false;
}

/** Classification logo: Number of configured capabilities/Total number of capabilities (capability level count).*/
export function categoryGroupStats(
  status: KeyStatusResponse | null,
  category: SettingsCategory,
  codexStatus?: CodexAgentStatus | null,
  copilotStatus?: CopilotAgentStatus | null,
  claudeCodeStatus?: ClaudeCodeAgentStatus | null,
  antigravityStatus?: AntigravityAgentStatus | null,
): { done: number; total: number } {
  return {
    done: category.groups.filter((group) =>
      groupConfigured(status, group, codexStatus, copilotStatus, claudeCodeStatus, antigravityStatus)).length,
    total: category.groups.length,
  };
}

/** Select key → ability group in the left tree (the group key is globally unique); if not found, fall back to the first group.*/
export function findGroup(key: string): SettingsGroup {
  return SETTINGS_CATEGORIES.flatMap((c) => c.groups).find((g) => g.key === key)
    ?? SETTINGS_CATEGORIES[0].groups[0];
}

/** Complete options for select rendering: insert "default (xxx)" before model select; routing select comes with "ask every time".*/
export function selectOptions(field: SettingsField): readonly SelectOption[] {
  const base = field.options ?? [];
  if (field.defaultLabel === undefined) return base;
  return [{ value: '', label: t('Default ({name})', { name: t(field.defaultLabel) }) }, ...base];
}

// Routing requirements live beside the provider groups so settings and capability
// expansion share one focused provider-data surface.

/** Routing drop-down option copy: Add the "(not configured)" suffix when the provider has not configured it, and it is still optional (there is a fallback inquiry guardrail on the Agent side).
 * Non-routing select (model drop-down) returns unchanged.*/
export function selectOptionLabel(
  status: KeyStatusResponse | null, field: SettingsField, opt: SelectOption,
): string {
  if (!field.name.startsWith('PREFERRED_') || opt.value === '') return t(opt.label);
  const needs = ROUTE_NEEDS[opt.value];
  const has = (n: string): boolean => Boolean(status?.keys[n]?.configured);
  const ok = Boolean(needs?.some((group) => group.every(has)));
  return ok ? t(opt.label) : t('{name} (not configured)', { name: t(opt.label) });
}

/** Input box placeholder: secret / Ordinary text never backfills, only describes the status; model text describes the default value.*/
export function fieldPlaceholder(field: SettingsField, configured: boolean, stagedClear: boolean): string {
  if (isModelField(field)) {
    if (stagedClear) return t('Restore default · Takes effect after save');
    return field.defaultLabel ? t('Default {name}', { name: t(field.defaultLabel) }) : t('Default');
  }
  if (stagedClear) return t('Will be cleared · Takes effect after save');
  if (configured) return field.placeholder ? t('Customized · Leave empty to keep') : t('Configured · Leave empty to keep');
  return field.placeholder ? t(field.placeholder) : t('Not configured · Paste to enable');
}
