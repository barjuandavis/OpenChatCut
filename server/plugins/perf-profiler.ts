import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { Plugin } from 'vite';
import { formatPerfSummaryMarkdown, normalizePerfRoute } from '../../shared/perf-profiler.ts';
import { trustedEditorRequest } from '../editor-auth.ts';
import { scrubInternalPaths } from '../error-scrub.ts';
import {
  exportPerfChromeTrace,
  getPerfRecorder,
  getPerfSessionSummary,
  getPerfSessionWindow,
  ingestPerfEvents,
  listPerfSessions,
  perfProfileDir,
  perfProfilerEnabled,
  perfSessionPath,
  recordPerfSpan,
  recordPerfStall,
  resolvePerfSessionId,
  startPerfRecorder,
  stopPerfRecorder,
} from '../perf-store.ts';

const API = '/api/perf';
const MAX_BODY_BYTES = 512 * 1024;
const MIN_HTTP_MS = 10;
/** Long polls wait on purpose; timing them would bury every real hotspot. */
const LONG_POLL = /^\/api\/external-agent\/(?:poll|cancellation)(?:\?|$)/;

class BodyTooLargeError extends Error {}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Refuse before reading: leaving the loop below early would drop the connection unanswered.
  if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
    req.resume();
    throw new BodyTooLargeError('request body too large');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new BodyTooLargeError('request body too large');
    chunks.push(chunk as Buffer);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('body must be a JSON object');
  return parsed as Record<string, unknown>;
}

function numberParam(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name);
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return value;
}

async function sendExport(res: ServerResponse, params: URLSearchParams): Promise<void> {
  const format = params.get('format') ?? 'perfetto';
  const sessionId = await resolvePerfSessionId(params.get('sessionId'));
  // The summary doubles as the existence check for every format.
  const summary = sessionId ? await getPerfSessionSummary(sessionId) : null;
  if (!sessionId || !summary) return sendJson(res, 404, { error: 'session not found' });
  const attach = (extension: string, type: string) => {
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="openchatcut-perf-${sessionId}.${extension}"`);
  };
  if (format === 'markdown') {
    attach('md', 'text/markdown; charset=utf-8');
    res.end(formatPerfSummaryMarkdown(summary));
  } else if (format === 'ndjson') {
    attach('ndjson', 'application/x-ndjson');
    await pipeline(createReadStream((await perfSessionPath(sessionId))!), res);
  } else if (format === 'perfetto') {
    attach('trace.json', 'application/json');
    res.end(JSON.stringify(await exportPerfChromeTrace(sessionId)));
  } else {
    sendJson(res, 400, { error: 'format must be perfetto, ndjson or markdown' });
  }
}

async function handlePerfRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost');
  const route = `${req.method} ${pathname}`;
  if (route === 'POST /ingest') {
    const { events } = await readJson(req);
    if (!Array.isArray(events)) return sendJson(res, 400, { error: 'events must be an array' });
    return sendJson(res, 200, { ok: true, accepted: ingestPerfEvents(events) });
  }
  if (route === 'POST /mark') {
    const { note, meta } = await readJson(req);
    const mark = recordPerfStall({
      layer: 'renderer',
      kind: 'user_mark',
      note: typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : undefined,
      meta: meta && typeof meta === 'object' && !Array.isArray(meta) ? meta as never : undefined,
    });
    if (!mark) return sendJson(res, 409, { ok: false, error: 'the profiler is disabled' });
    await getPerfRecorder()?.flush();
    return sendJson(res, 200, { ok: true, mark });
  }
  if (route === 'GET /sessions') {
    return sendJson(res, 200, {
      currentSessionId: getPerfRecorder()?.sessionId ?? null,
      enabled: perfProfilerEnabled(),
      profileDir: perfProfileDir(),
      sessions: await listPerfSessions(),
    });
  }
  const sessionId = searchParams.get('sessionId');
  if (route === 'GET /summary') {
    const summary = await getPerfSessionSummary(sessionId);
    return summary ? sendJson(res, 200, summary) : sendJson(res, 404, { error: 'session not found' });
  }
  if (route === 'GET /window') {
    const window = await getPerfSessionWindow({
      sessionId,
      aroundTs: numberParam(searchParams, 'aroundTs'),
      markIndex: numberParam(searchParams, 'markIndex'),
      windowSec: numberParam(searchParams, 'windowSec'),
    });
    return window ? sendJson(res, 200, window) : sendJson(res, 404, { error: 'session or mark not found' });
  }
  if (route === 'GET /export') return sendExport(res, searchParams);
  sendJson(res, 404, { error: 'unknown profiler endpoint' });
}

/** Record how long the server took to answer. The duration ends when the headers go out:
 *  after that a media stream runs at the pace of the player, not of the server. */
function timeHttpRequest(req: IncomingMessage, res: ServerResponse): void {
  const url = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? '/';
  if (!getPerfRecorder() || url.startsWith(`${API}/`) || LONG_POLL.test(url)) return;
  const started = performance.now();
  let answeredMs: number | undefined;
  const writeHead = res.writeHead;
  res.writeHead = function timedWriteHead(this: ServerResponse, ...args: unknown[]) {
    answeredMs ??= performance.now() - started;
    return Reflect.apply(writeHead, this, args) as ServerResponse;
  } as typeof res.writeHead;
  res.once('close', () => {
    const durMs = answeredMs ?? performance.now() - started;
    const failed = answeredMs !== undefined && res.statusCode >= 400;
    if (durMs < MIN_HTTP_MS && !failed) return;
    recordPerfSpan({
      layer: 'server',
      cat: 'http',
      op: `${req.method} ${normalizePerfRoute(url)}`,
      t: Date.now() - Math.round(performance.now() - started),
      durMs,
      ok: !failed,
      meta: answeredMs === undefined ? { aborted: true } : { status: res.statusCode },
    });
  });
}

/** Register right behind the request-shape gate: its middleware times everything mounted after it. */
export function perfProfilerPlugin(): Plugin {
  return {
    name: 'openchatcut-perf-profiler',
    configureServer(server) {
      startPerfRecorder();
      server.httpServer?.once('close', stopPerfRecorder);
      server.middlewares.use((req, res, next) => {
        timeHttpRequest(req, res);
        next();
      });
      server.middlewares.use(API, (req: IncomingMessage, res: ServerResponse) => {
        if (!trustedEditorRequest(req, req.method !== 'GET')) {
          sendJson(res, 403, { error: 'untrusted editor request' });
          return;
        }
        handlePerfRequest(req, res).catch((error: unknown) => {
          if (res.headersSent) { res.destroy(); return; }
          const message = scrubInternalPaths(error instanceof Error ? error.message : String(error));
          sendJson(res, error instanceof BodyTooLargeError ? 413 : 400, { error: message });
        });
      });
    },
  };
}
