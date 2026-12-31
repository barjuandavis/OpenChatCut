// `get_performance_profile`: read-only MCP view of the session profiler. Reads the
// saved session files, so it needs neither an editor nor a running recorder.
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { extractPerfWindow, formatPerfSummaryMarkdown } from '../../shared/perf-profiler.ts';
import { TOOL_ARTIFACT_THRESHOLD } from '../../src/agent/runtime-ledger.ts';
import {
  getPerfRecorder, getPerfSessionSummary, getPerfSessionWindow, listPerfSessions, MAX_SESSION_FILES,
} from '../perf-store.ts';
import { ExternalEditorCallError } from './broker.ts';

const ACTIONS = ['list_sessions', 'summary', 'window', 'markdown'];
/** projectMcpReply refuses anything above the threshold; leave room for `truncated`. */
const MAX_REPLY_CHARS = TOOL_ARTIFACT_THRESHOLD - 500;

export const PERFORMANCE_PROFILE_TOOL: Tool = {
  name: 'get_performance_profile',
  description: 'Diagnose why OpenChatCut is slow, laggy or stuttering, from its always-on session profiler. Read-only; works with no project bound and no editor open. action=summary (default): time hotspots, stalls, user lag marks, video exports (route, encoder, duration, size) and resource peaks, including host CPU and RAM during server exports (not sampled for browser exports). action=window: chronological events around aroundTs or a mark. action=markdown: the summary as a report. action=list_sessions: recorded sessions, newest first. truncated=true means the least significant entries were dropped to fit; for a window, retry with a smaller windowSec.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS, default: 'summary' },
      sessionId: { type: 'string', description: 'Session id from list_sessions. Default: the running session, else the most recent one on disk.' },
      aroundTs: { type: 'number', description: 'window: centre, epoch ms. Wins over markIndex. With neither, centres on the last user mark, else on the end of the session.' },
      markIndex: { type: 'number', description: 'window: centre on this 0-based user mark (marks[].index in the summary).' },
      windowSec: { type: 'number', description: 'window: seconds before and after the centre, 1-120. Default 15.' },
      limit: { type: 'number', description: `list_sessions: maximum sessions, 1-${MAX_SESSION_FILES}. Default 10.` },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const rejected = (message: string) => new ExternalEditorCallError('rejected', message);

function numberArg(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw rejected(`${name} must be a number.`);
  return value;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Build with ever fewer entries until the reply fits. */
function fitReply<T extends object>(entries: number, build: (max: number) => T): T & { truncated: boolean } {
  let max = entries;
  let reply = build(max);
  while (max > 0 && JSON.stringify(reply).length > MAX_REPLY_CHARS) {
    max = Math.floor(max * 0.8);
    reply = build(max);
  }
  return { ...reply, truncated: max < entries };
}

export async function getPerformanceProfile(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = args.action ?? 'summary';
  if (typeof action !== 'string' || !ACTIONS.includes(action)) throw rejected(`action must be one of ${ACTIONS.join(', ')}.`);
  if (action === 'list_sessions') {
    const limit = clamp(Math.floor(numberArg(args, 'limit') ?? 10), 1, MAX_SESSION_FILES);
    const sessions = await listPerfSessions(undefined, limit);
    return fitReply(sessions.length, (max) => ({
      currentSessionId: getPerfRecorder()?.sessionId ?? null,
      sessions: sessions.slice(0, max),
    }));
  }
  const { sessionId } = args;
  if (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') throw rejected('sessionId must be a string.');
  if (action === 'window') {
    const window = await getPerfSessionWindow({
      sessionId,
      aroundTs: numberArg(args, 'aroundTs'),
      markIndex: numberArg(args, 'markIndex'),
      windowSec: clamp(numberArg(args, 'windowSec') ?? 15, 1, 120),
    });
    if (!window) throw rejected('Performance session or mark not found. Call action=list_sessions for session ids and mark counts.');
    const { events, centerTs, windowSec } = window;
    return fitReply(events.length, (max) => ({ ...window, events: extractPerfWindow(events, centerTs, windowSec, max) }));
  }
  const summary = await getPerfSessionSummary(sessionId);
  if (!summary) throw rejected('Performance session not found. Call action=list_sessions for session ids.');
  const { hotspots, exports, stalls, marks, milestones, projectIds } = summary;
  const longest = Math.max(...[hotspots, exports, stalls.worst, marks, milestones, projectIds].map((list) => list.length));
  const trimmed = (max: number) => ({
    ...summary,
    hotspots: hotspots.slice(0, max),
    stalls: { ...stalls, worst: stalls.worst.slice(0, max) },
    exports: exports.slice(Math.max(0, exports.length - max)),
    marks: marks.slice(Math.max(0, marks.length - max)),
    milestones: milestones.slice(0, max),
    projectIds: projectIds.slice(0, max),
  });
  // Measured as sent: escaping can make the report longer than the summary it shows.
  return action === 'markdown'
    ? fitReply(longest, (max) => ({ sessionId: summary.sessionId, markdown: formatPerfSummaryMarkdown(trimmed(max)) }))
    : { ...fitReply(longest, trimmed) };
}
