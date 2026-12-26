import { localized } from './ui-locale.ts';
import type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  SpawnOptions,
  SpawnOptionsWithStdioTuple,
  SpawnOptionsWithoutStdio,
  StdioNull,
  StdioPipe,
} from 'node:child_process';
import { EventEmitter } from 'node:events';
import { availableParallelism } from 'node:os';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import { recordPerfSample, recordPerfSpan } from './perf-store.ts';

const activeMediaProcesses = new Set<ChildProcess>();
let mediaStartsPaused = false;
/** Refuse shutdown while a child could outlive Electron and keep writing media. */
export function pauseMediaProcessesForRestart(): () => void {
  if (activeMediaProcesses.size) throw new Error(localized({ en: 'Media processing is still running. Wait for transcoding or export to finish before migrating.', zh: '媒体处理仍在运行，请等待转码或导出完成后再迁移。' }));
  mediaStartsPaused = true;
  return () => { mediaStartsPaused = false; };
}

/** Cap ffmpeg worker threads so a single encode cannot saturate the whole
 * machine and starve the editor or other Node/Electron applications. */
export function ffmpegThreadCount(cores: number = availableParallelism()): number {
  const override = Number(process.env.OPENCHATCUT_FFMPEG_THREADS);
  if (Number.isFinite(override) && override >= 1) {
    return Math.max(1, Math.min(Math.floor(override), Math.max(1, cores)));
  }
  return Math.max(1, Math.ceil(cores * 0.75));
}

/** Codec-scoped thread option. Place it in each input or output option group
 * that should be capped; an option before `-i` does not limit output encoders. */
export function ffmpegThreadArgs(cores: number = availableParallelism()): string[] {
  return ['-threads', String(ffmpegThreadCount(cores))];
}

/** Merge spawn options with windowsHide: the packaged desktop app is a GUI
 * process with no console, so every unhidden ffmpeg/ffprobe child would pop
 * its own console window. */
export function withWindowsHide(options: MediaSpawnOptions = {}): MediaSpawnOptions {
  return { ...options, windowsHide: true };
}

/**
 * child_process.spawn() is only asynchronous once the process exists: on Windows CreateProcess
 * runs on the calling thread and waits for the antivirus scan of the executable. That is ~150 ms
 * for every ffmpeg/ffprobe launch and was 13.9 s for the first one of a session, all of it a
 * frozen Electron main process. So one worker thread launches every media tool and relays its
 * events. Inline source, because the packaged app is a single bundle with no worker entry point.
 * ponytail: launches queue behind each other and output is relayed without backpressure; add
 * workers or credits if a consumer ever reads slower than ffmpeg writes.
 */
const LAUNCHER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const { constants, setPriority } = require('node:os');
const children = new Map();
parentPort.on('message', ({ id, command, args, options, input, kill }) => {
  if (kill) { children.get(id)?.kill(kill); return; }
  const post = (event, ...values) => parentPort.postMessage({ id, event, values });
  // Structured clone keeps an Error's message but drops code, path and syscall.
  const fail = (error) => post('error', error, { ...error });
  let child;
  try {
    child = spawn(command, args, options);
  } catch (error) {
    fail(error);
    post('close', null, null);
    return;
  }
  children.set(id, child);
  child.on('error', fail);
  child.on('spawn', () => post('spawn'));
  child.on('close', (code, signal) => { children.delete(id); post('close', code, signal); });
  child.stdout?.on('data', (chunk) => post('stdout', chunk));
  child.stderr?.on('data', (chunk) => post('stderr', chunk));
  child.stdin?.on('error', () => {});
  child.stdin?.end(input);
  // Best-effort: the child still runs at normal priority.
  try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
});
`;

interface LauncherMessage {
  id: number;
  event: 'spawn' | 'stdout' | 'stderr' | 'error' | 'close';
  values: unknown[];
}

const relays = new Map<number, (message: Omit<LauncherMessage, 'id'>) => void>();
let launcher: Worker | null = null;
let nextLaunchId = 0;

function mediaLauncher(): Worker {
  if (launcher) return launcher;
  const worker = new Worker(LAUNCHER_SOURCE, { eval: true, env: SHARE_ENV, execArgv: [] });
  launcher = worker;
  worker.on('message', ({ id, ...message }: LauncherMessage) => relays.get(id)?.(message));
  worker.on('error', (error) => console.error('[media-process] launcher failed:', error));
  worker.once('exit', () => {
    launcher = null;
    for (const relay of [...relays.values()]) {
      relay({ event: 'error', values: [new Error('media process launcher stopped')] });
      relay({ event: 'close', values: [null, null] });
    }
  });
  worker.unref();
  return worker;
}

/** The parts of ChildProcess media callers use: stdout, stderr, kill(), 'spawn', 'error', 'close'. */
function launchOffThread(command: string, args: string[], options: MediaSpawnOptions): ChildProcess {
  const { signal, input, ...spawnOptions } = options;
  const worker = mediaLauncher();
  const id = nextLaunchId++;
  const piped = (fd: 1 | 2) => {
    const mode = Array.isArray(options.stdio) ? options.stdio[fd] : options.stdio;
    return mode === undefined || mode === null || mode === 'pipe' ? new Readable({ read() {} }) : null;
  };
  const child = Object.assign(new EventEmitter(), {
    stdout: piped(1),
    stderr: piped(2),
    kill: (reason: NodeJS.Signals = 'SIGTERM') => {
      if (!relays.has(id)) return false;
      worker.postMessage({ id, kill: reason });
      return true;
    },
  });
  const onAbort = () => {
    child.kill();
    child.emit('error', Object.assign(
      new Error('The operation was aborted', { cause: signal?.reason }),
      { name: 'AbortError', code: 'ABORT_ERR' },
    ));
  };
  relays.set(id, ({ event, values }) => {
    if (event === 'stdout' || event === 'stderr') {
      const chunk = values[0] as Uint8Array;
      child[event]?.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    } else if (event === 'error') {
      child.emit('error', Object.assign(values[0] as Error, values[1]));
    } else if (event === 'close') {
      relays.delete(id);
      if (relays.size === 0) worker.unref();
      signal?.removeEventListener('abort', onAbort);
      // As in Node: 'close' follows the last output, and output nobody reads is discarded.
      const drained = [child.stdout, child.stderr].filter((stream) => stream !== null).map((stream) => {
        stream.push(null);
        stream.resume();
        return finished(stream).catch(() => undefined);
      });
      void Promise.all(drained).then(() => child.emit('close', ...values));
    } else {
      child.emit(event, ...values);
    }
  });
  worker.ref();
  worker.postMessage({ id, command, args, options: spawnOptions, input });
  if (signal?.aborted) process.nextTick(onAbort);
  else signal?.addEventListener('abort', onAbort, { once: true });
  return child as unknown as ChildProcess;
}

/** `input` is written to the child's stdin, which has no stream of its own here. */
export type MediaSpawnOptions = SpawnOptions & { input?: Uint8Array };

/**
 * Spawn a media tool (ffmpeg/ffprobe) at below-normal OS priority so import,
 * normalization, preview derivatives and export never compete with the user's
 * foreground applications for CPU time. Best-effort on every platform. Never blocks the
 * calling thread (see LAUNCHER_SOURCE), so pid and stdin are not available on the result.
 */
export function spawnMediaProcess(
  command: string,
  args: string[],
  options?: SpawnOptionsWithoutStdio,
): ChildProcessWithoutNullStreams;
export function spawnMediaProcess(
  command: string,
  args: string[],
  options: SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>,
): ChildProcessWithoutNullStreams;
export function spawnMediaProcess(
  command: string,
  args: string[],
  options: SpawnOptionsWithStdioTuple<StdioNull, StdioNull, StdioPipe>,
): ChildProcessWithoutNullStreams;
export function spawnMediaProcess(
  command: string,
  args: string[],
  options: MediaSpawnOptions,
): ChildProcess;
export function spawnMediaProcess(
  command: string,
  args: string[],
  options: MediaSpawnOptions = {},
): ChildProcess {
  if (mediaStartsPaused) throw new Error(localized({ en: 'New media processing is paused while restarting for storage migration.', zh: '存储迁移重启中，已暂停新的媒体处理。' }));
  const started = performance.now();
  const child = launchOffThread(command, args, withWindowsHide(options));
  activeMediaProcesses.add(child);
  recordPerfSample({ layer: 'server', activeFfmpeg: activeMediaProcesses.size });
  child.once('close', (exitCode, signal) => {
    activeMediaProcesses.delete(child);
    recordPerfSpan({
      layer: 'server', cat: 'process', op: basename(command).replace(/\.exe$/i, ''),
      durMs: performance.now() - started, ok: exitCode === 0,
      meta: { exitCode, signal, stillActive: activeMediaProcesses.size },
    });
  });
  child.once('error', () => activeMediaProcesses.delete(child));
  return child;
}

/** SIGKILL a media child that outlives `ms`. The clock starts once the process exists: a first
 *  launch can wait longer for the antivirus scan than a whole probe is allowed to run. */
export function killAfterStart(child: ChildProcess, ms: number): void {
  let timer: NodeJS.Timeout | undefined;
  const stop = () => clearTimeout(timer);
  child.once('spawn', () => { timer = setTimeout(() => child.kill('SIGKILL'), ms); });
  child.once('error', stop);
  child.once('close', stop);
}
