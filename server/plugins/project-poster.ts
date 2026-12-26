// POST /api/project-poster { projectId }
// Server-side Dashboard thumbnail generator: reads project:<projectId> directly
// from the store, extracts a 640px JPEG via a single fast ffmpeg call for local
// video/image items, and falls back to pooled Remotion renderTimelineStills for
// text/solid/motion-graphic/unreadable items.
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { Plugin } from 'vite';
import { revisionOfInSlices } from '../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { derivativeQueue } from '../derivative-queue.ts';
import { isSafeUploadName, resolveUploadFile } from '../media-dir.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { ffmpegThreadArgs, killAfterStart, spawnMediaProcess } from '../media-process.ts';
import {
  projectStoreHttpAuthorized,
  projectStoreReadAuthorized,
} from '../project-store-http-auth.ts';
import { bindRequestAbort, readJsonBody, sendError } from './export-http.ts';
import { renderTimelineStillsWithGrid } from './export-render-routes.ts';
import { getStoredEntry } from './project-store.ts';

const FFMPEG_POSTER_TIMEOUT_MS = 5_000;
const PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,160}$/;

export interface PosterItemLike {
  kind?: string;
  src?: string;
  startFrame: number;
  durationInFrames: number;
  srcInFrame?: number;
  playbackRate?: number;
}

export interface PosterTimelineLike {
  id?: string;
  fps?: number;
  items?: PosterItemLike[];
}

export interface PosterTarget {
  timeline: PosterTimelineLike;
  posterItem: PosterItemLike;
  posterFrame: number;
}

export interface ProjectPosterDeps {
  getEntry?: (key: string) => Promise<{ found: boolean; value?: unknown }>;
  resolveUpload?: (name: string) => string | null;
  fileExists?: (path: string) => boolean;
  extractFfmpegPoster?: (filePath: string, seekSec: number | null, signal?: AbortSignal) => Promise<string | null>;
  renderRemotionPoster?: (
    doc: unknown,
    timeline: PosterTimelineLike,
    frame: number,
    signal?: AbortSignal,
  ) => Promise<string | null>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export function uploadNameFromPosterSrc(src: unknown): string | null {
  if (typeof src !== 'string' || !src.trim()) return null;
  let clean: string;
  try {
    clean = decodeURIComponent((src.split('?')[0] ?? '').trim());
  } catch {
    return null;
  }
  const match = clean.match(/^\/media\/uploads\/([^/]+)$/);
  if (!match) return null;
  return isSafeUploadName(match[1]) ? match[1] : null;
}

export function computeVideoPosterTimestampSec(
  item: Pick<PosterItemLike, 'durationInFrames' | 'srcInFrame' | 'playbackRate'>,
  fps: number,
): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const srcInFrame = typeof item.srcInFrame === 'number' && Number.isFinite(item.srcInFrame) ? item.srcInFrame : 0;
  const playbackRate = typeof item.playbackRate === 'number'
    && Number.isFinite(item.playbackRate)
    && item.playbackRate > 0
    ? item.playbackRate
    : 1;
  const midOffset = Math.floor(Math.max(0, item.durationInFrames) / 2);
  return Math.max(0, (srcInFrame + midOffset * playbackRate) / safeFps);
}

export function selectPosterTarget(doc: unknown): PosterTarget | null {
  if (!doc || typeof doc !== 'object') return null;
  const record = doc as {
    activeTimelineId?: unknown;
    timelines?: unknown;
    items?: unknown;
  };
  let timeline: PosterTimelineLike | undefined;
  if (Array.isArray(record.timelines) && record.timelines.length > 0) {
    const list = record.timelines as PosterTimelineLike[];
    timeline = list.find((entry) => entry && entry.id === record.activeTimelineId) ?? list[0];
  } else if (Array.isArray(record.items)) {
    timeline = record as PosterTimelineLike;
  }
  if (!timeline || !Array.isArray(timeline.items) || timeline.items.length === 0) return null;
  const posterItem = timeline.items
    .filter((item) => item && typeof item === 'object' && item.kind !== 'audio'
      && typeof item.startFrame === 'number' && typeof item.durationInFrames === 'number')
    .sort((left, right) => right.durationInFrames - left.durationInFrames)[0];
  if (!posterItem) return null;
  const posterFrame = Math.max(0, posterItem.startFrame + Math.floor(posterItem.durationInFrames / 2));
  return { timeline, posterItem, posterFrame };
}

export function extractPosterViaFfmpeg(
  filePath: string,
  seekSec: number | null,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const args: string[] = ['-v', 'error', ...ffmpegThreadArgs()];
    if (seekSec !== null && Number.isFinite(seekSec) && seekSec > 0) {
      args.push('-ss', seekSec.toFixed(3));
    }
    args.push(
      '-i', filePath,
      '-frames:v', '1',
      '-vf', 'scale=640:-2',
      '-q:v', '6',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1',
    );
    const child = spawnMediaProcess(ffmpegBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      cb();
    };

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(() => reject(signal?.reason ?? new Error('aborted')));
    };

    killAfterStart(child, FFMPEG_POSTER_TIMEOUT_MS);

    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    child.stderr?.resume();
    child.on('error', () => finish(() => resolve(null)));
    child.on('close', (code) => {
      finish(() => {
        if (code !== 0) {
          resolve(null);
          return;
        }
        const buf = Buffer.concat(chunks);
        // Verify JPEG SOI header (0xFF 0xD8) so empty or corrupted output falls back cleanly.
        if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
          resolve(null);
          return;
        }
        resolve(`data:image/jpeg;base64,${buf.toString('base64')}`);
      });
    });
  });
}

async function defaultRenderRemotionPoster(
  doc: unknown,
  timeline: PosterTimelineLike,
  frame: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const payload = await renderTimelineStillsWithGrid({
    state: timeline,
    project: doc,
    timelineId: timeline.id,
    frames: [frame],
    grid: false,
    signal,
  });
  const base64 = payload.frames[0]?.base64;
  return base64 ? `data:image/jpeg;base64,${base64}` : null;
}

/**
 * Identical posters requested at once share one job, and the shared derivative queue bounds how
 * many run beside imports. The work is cancelled only when its last requester leaves.
 */
async function sharedPoster(
  key: string,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<string | null>,
): Promise<string | null> {
  signal.throwIfAborted();
  const lease = derivativeQueue.acquire(`project-poster:${key}`, work, 'urgent');
  signal.addEventListener('abort', lease.release, { once: true });
  try {
    return await lease.promise;
  } finally {
    signal.removeEventListener('abort', lease.release);
    lease.release();
  }
}

export async function handleProjectPosterRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ProjectPosterDeps = {},
): Promise<void> {
  if (req.method !== 'POST') {
    sendError(res, 405, 'method not allowed — use POST');
    return;
  }
  if (!projectStoreReadAuthorized(req) && !projectStoreHttpAuthorized(req)) {
    sendJson(res, 403, { error: 'invalid project store session' });
    return;
  }
  const requestAbort = bindRequestAbort(req, res);
  const { signal } = requestAbort.controller;
  try {
    let body: { projectId?: unknown } | null;
    try {
      body = (await readJsonBody(req)) as { projectId?: unknown } | null;
    } catch {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return;
    }
    signal.throwIfAborted();
    const projectId = body?.projectId;
    if (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId)) {
      sendJson(res, 400, { error: 'invalid projectId' });
      return;
    }

    const getEntry = deps.getEntry ?? getStoredEntry;
    const stored = await getEntry(`project:${projectId}`);
    signal.throwIfAborted();
    if (!stored.found || !stored.value) {
      sendJson(res, 404, { error: 'project not found' });
      return;
    }

    const target = selectPosterTarget(stored.value);
    if (!target) {
      sendJson(res, 200, { dataUrl: null, renderedBy: 'none' });
      return;
    }

    const { timeline, posterItem, posterFrame } = target;
    const isMediaFastCandidate = posterItem.kind === 'video' || posterItem.kind === 'image';
    if (isMediaFastCandidate) {
      const uploadName = uploadNameFromPosterSrc(posterItem.src);
      const resolveUpload = deps.resolveUpload ?? resolveUploadFile;
      const fileExists = deps.fileExists ?? existsSync;
      const filePath = uploadName ? resolveUpload(uploadName) : null;
      if (filePath && fileExists(filePath)) {
        const seekSec = posterItem.kind === 'video'
          ? computeVideoPosterTimestampSec(posterItem, timeline.fps ?? 30)
          : null;
        const extractFfmpeg = deps.extractFfmpegPoster ?? extractPosterViaFfmpeg;
        const dataUrl = await sharedPoster(
          `${filePath}:${seekSec}`,
          signal,
          (jobSignal) => extractFfmpeg(filePath, seekSec, jobSignal),
        );
        signal.throwIfAborted();
        if (dataUrl) {
          sendJson(res, 200, { dataUrl, renderedBy: 'ffmpeg' });
          return;
        }
      }
    }

    const renderFallback = deps.renderRemotionPoster ?? defaultRenderRemotionPoster;
    // Keyed by content, not project id: a request made after an edit must not join the older render.
    const revision = await revisionOfInSlices(stored.value as ProjectDoc, nextTick);
    signal.throwIfAborted();
    const dataUrl = await sharedPoster(
      `${projectId}:${revision}`,
      signal,
      (jobSignal) => renderFallback(stored.value, timeline, posterFrame, jobSignal),
    );
    signal.throwIfAborted();
    sendJson(res, 200, { dataUrl, renderedBy: 'remotion' });
  } catch (error) {
    if (signal.aborted || res.destroyed || res.writableEnded) return;
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, 500, { error: message });
  } finally {
    requestAbort.dispose();
  }
}

export function projectPosterPlugin(deps: ProjectPosterDeps = {}): Plugin {
  return {
    name: 'openchatcut-project-poster',
    configureServer(server) {
      server.middlewares.use('/api/project-poster', async (req, res) => {
        await handleProjectPosterRequest(req, res, deps);
      });
    },
  };
}
