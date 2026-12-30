import {
  EXTERNAL_SESSION_TOOLS,
  externalDraftSchemas,
  type ExternalRegisteredTool,
} from '../../src/agent/external-tool-shape.js';
import { isExternalServerDirectTool } from '../../src/agent/external-tool-policy.js';
import { AGENT_RUNTIME_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/agent-runtime-tools.js';
import { AGENT_PATH_IMPORT_SCHEMAS } from '../../src/agent/tools/agent-path-import-tools.js';
import { LOCAL_TEXT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/local-text-tools.js';
import { CORE_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/core-tools.js';
import { CAPTIONS_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/captions-tools.js';
import { EDIT_ASSET_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/edit-asset-tools.js';
import { EDIT_ITEM_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/edit-item-tools.js';
import { EFFECT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/effect-tools.js';
import { FRAMES_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/frames-tool.js';
import { LAYOUT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/layout-tools.js';
import { LIBRARY_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/library-tools.js';
import { MARKERS_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/markers-tools.js';
import { MG_CODE_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/mg-code-tools.js';
import { GRAPHIC_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/graphic-tools.js';
import { READ_PROJECT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/read-project-tools.js';
import { REFRAME_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/reframe-tools.js';
import { SCRIPT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/script-tools.js';
import { TIMELINE_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/timeline-tools.js';
import { TRACKING_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/tracking-tools.js';
import { TRACK_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/track-tools.js';
import { TRANSCRIPT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/transcript-tools.js';
import { WATERMARK_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/watermark-tools.js';
import { TIMELINE_IMPORT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/timeline-import-tools.js';
import { EXPORT_VIDEO_TOOL_SCHEMA } from '../../src/agent/tools/schemas/external-export-tools.js';
import { LOUDNESS_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/loudness-tools.js';
import { SILENCE_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/silence-tools.js';
import { SPEECH_QA_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/speech-qa-tools.js';
import { FONT_TOOL_SCHEMAS } from '../../src/agent/tools/schemas/font-tools.js';
import { GET_SAFE_ZONE_TOOL_SCHEMA } from '../../src/agent/tools/schemas/safe-zone-tools.js';

const OFFLINE_TOOL_DESCRIPTIONS: Record<string, string> = {
  begin_edit_session: 'Start an offline server draft. approvalMode must be auto; open the editor URL for manual approval.',
  review_edit_session: 'Atomically commit the complete offline draft and return terminal status applied, or write nothing.',
  edit_captions: 'Edit built-in caption template, style, layout, text, source, and language data. preset_* actions require the browser editor.',
};

const OFFLINE_SESSION_TOOL_NAMES = new Set([
  'list_edit_sessions',
  'recover_edit_session',
  'begin_edit_session',
  'get_edit_session',
  'review_edit_session',
  'discard_edit_session',
]);

const OFFLINE_SCHEMA_GROUPS = [
  AGENT_RUNTIME_TOOL_SCHEMAS,
  AGENT_PATH_IMPORT_SCHEMAS,
  LOCAL_TEXT_TOOL_SCHEMAS,
  CORE_TOOL_SCHEMAS,
  MG_CODE_TOOL_SCHEMAS,
  GRAPHIC_TOOL_SCHEMAS,
  EDIT_ASSET_TOOL_SCHEMAS,
  EDIT_ITEM_TOOL_SCHEMAS,
  EFFECT_TOOL_SCHEMAS,
  FRAMES_TOOL_SCHEMAS,
  LAYOUT_TOOL_SCHEMAS,
  REFRAME_TOOL_SCHEMAS,
  TRACKING_TOOL_SCHEMAS,
  LIBRARY_TOOL_SCHEMAS,
  TIMELINE_TOOL_SCHEMAS,
  TRACK_TOOL_SCHEMAS,
  SCRIPT_TOOL_SCHEMAS,
  CAPTIONS_TOOL_SCHEMAS,
  WATERMARK_TOOL_SCHEMAS,
  MARKERS_TOOL_SCHEMAS,
  READ_PROJECT_TOOL_SCHEMAS,
  TRANSCRIPT_TOOL_SCHEMAS,
  TIMELINE_IMPORT_TOOL_SCHEMAS,
  LOUDNESS_TOOL_SCHEMAS,
  SILENCE_TOOL_SCHEMAS,
  SPEECH_QA_TOOL_SCHEMAS,
  FONT_TOOL_SCHEMAS,
  [GET_SAFE_ZONE_TOOL_SCHEMA],
  // Server-rendered export: headless sessions have no editor tab to run the
  // browser submit_render_job/track_export pair, so the export runs here.
  [EXPORT_VIDEO_TOOL_SCHEMA],
] as const;

function serverDirectSchemas(): ExternalRegisteredTool[] {
  const byName = new Map(
    OFFLINE_SCHEMA_GROUPS
      .flat()
      .filter((tool) => isExternalServerDirectTool(tool.name))
      .map((tool) => [tool.name, tool]),
  );
  return externalDraftSchemas([...byName.values()]);
}

/** Lifecycle controls plus the reviewed, dependency-closed pure-data editor subset. */
export function offlineExternalToolSchemas(): ExternalRegisteredTool[] {
  const sessionTools = EXTERNAL_SESSION_TOOLS.filter((tool) => OFFLINE_SESSION_TOOL_NAMES.has(tool.name));
  return [...sessionTools, ...serverDirectSchemas()].map((tool) => (
    OFFLINE_TOOL_DESCRIPTIONS[tool.name]
      ? { ...tool, description: OFFLINE_TOOL_DESCRIPTIONS[tool.name] }
      : tool
  ));
}
