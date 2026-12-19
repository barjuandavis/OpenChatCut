// Desktop native-ASR worker: whisper.cpp (ggml) via a persistent
// whisper-server (model loaded once) with whisper-cli spawn as fallback.
// Replaces the transformers.js ONNX pipeline on the desktop path; the
// browser path keeps transformers.js.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createServer } from 'node:net';
import type {
  DesktopAsrBackend,
  DesktopAsrChunk,
  DesktopAsrRequest,
  DesktopAsrResponse,
  DesktopModelLoadResponse,
  DesktopAsrPreloadRequest,
} from '../shared/desktop-inference.ts';
import {
  parseDesktopAsrPreloadRequest,
  parseDesktopAsrRequest,
} from '../shared/desktop-inference.ts';
import { ASR_INFERENCE_CONTRACT } from '../shared/asr-inference-contract.ts';
import { resolveGgmlPath } from '../shared/asr-ggml-cache.ts';
import { NativeAsrWorkerLifecycle } from './native-asr-worker-lifecycle.ts';
import { extractPcm } from './native-asr-pcm.ts';
import {
  nativeGgmlFileName,
  whisperLanguage,
  whisperBackend,
  withWhisperCpuRetry,
  whisperServerVadArgs,
  whisperTokensToChunks,
  whisperVadArgs,
  whisperWordsToChunks,
  writeWav,
  type WhisperJson,
} from './native-asr-utils.ts';

const SAMPLE_RATE = ASR_INFERENCE_CONTRACT.sampleRate;
const STDERR_LIMIT = 8_000;
const WHISPER_CLI_TIMEOUT_MS = 45 * 60 * 1000;

interface NativeWorkerData {
  readonly cacheDir: string;
  readonly ffmpegPath: string;
  readonly whisperCliPath: string;
  readonly platform: NodeJS.Platform;
  /** GGML Silero VAD for whisper.cpp; absent when the app ships without it. */
  readonly vadModelPath?: string;
}

const SERVER_READY_TIMEOUT_MS = 20_000;

interface LoadedEngine {
  readonly modelId: string;
  readonly revision: string;
  readonly ggmlPath: string;
  readonly backend: DesktopAsrBackend;
}

const port = process.parentPort;
if (!port) throw new Error('native ASR process requires a parent port');
let runtime: NativeWorkerData | null = null;
let loaded: LoadedEngine | null = null;
interface WhisperServer { child: ChildProcess; port: number; ggmlPath: string; backend: DesktopAsrBackend }
let whisperServer: WhisperServer | null = null;
/** Set once a whisper-cli build rejects `--vad`; later runs skip it instead of failing. */
let vadUnsupported = false;
const lifecycle = new NativeAsrWorkerLifecycle();

function initialize(value: unknown): void {
  if (typeof value !== 'object' || value === null) throw new Error('invalid native ASR configuration');
  const config = value as Partial<NativeWorkerData>;
  if (typeof config.ffmpegPath !== 'string' || config.ffmpegPath.length === 0
    || typeof config.cacheDir !== 'string' || config.cacheDir.length === 0
    || typeof config.whisperCliPath !== 'string' || config.whisperCliPath.length === 0
    || typeof config.platform !== 'string') {
    throw new Error('invalid native ASR configuration');
  }
  if (config.vadModelPath !== undefined && typeof config.vadModelPath !== 'string') {
    throw new Error('invalid native ASR configuration');
  }
  runtime = config as NativeWorkerData;
}

function requireRuntime(): NativeWorkerData {
  if (!runtime) throw new Error('native ASR process is not initialized');
  return runtime;
}

/**
 * whisper.cpp VAD arguments, or [] when the worker has no model file or an
 * earlier run proved the binary too old to parse them. Silero VAD removes
 * non-speech spans before decoding, so a tone, a bell or room noise yields no
 * segments instead of a hallucinated "(Bell)" / "Beeeeee…" caption cue.
 */
function vadArgs(): string[] {
  const vadModelPath = requireRuntime().vadModelPath;
  return whisperVadArgs(vadModelPath, vadModelInstalled(), vadUnsupported);
}

/** whisper-server needs the same gating plus `-nlp` (see whisperServerVadArgs). */
function serverVadArgs(): string[] {
  const vadModelPath = requireRuntime().vadModelPath;
  return whisperServerVadArgs(vadModelPath, vadModelInstalled(), vadUnsupported);
}

function vadModelInstalled(): boolean {
  const vadModelPath = requireRuntime().vadModelPath;
  return vadModelPath !== undefined && vadModelPath.length > 0 && existsSync(vadModelPath);
}

function parseNativeTranscriptionRequest(value: unknown): DesktopAsrRequest {
  if (typeof value !== 'object' || value === null) throw new Error('invalid native ASR request');
  const sourcePath = Reflect.get(value, 'sourcePath');
  if (typeof sourcePath !== 'string' || !isAbsolute(sourcePath)) {
    throw new Error('invalid native ASR source');
  }
  const request = parseDesktopAsrRequest({ ...value, sourcePath: '/media/uploads/native-input' });
  return { ...request, sourcePath };
}

function runWhisperCli(
  ggmlPath: string,
  wavPath: string,
  language: string,
  gpuArgs: string[],
  signal?: AbortSignal,
  vad: readonly string[] = [],
): Promise<{ jsonPath: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const args = [
      '-m', ggmlPath,
      '-f', wavPath,
      '-t', '8',
      '-l', language,
      '-ml', '20',
      '-sow',
      '-ojf',
      '-nt',
      '-of', wavPath,
      ...vad,
      ...gpuArgs,
    ];
    const child: ChildProcess = spawn(requireRuntime().whisperCliPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error('whisper-cli timed out.'));
    }, WHISPER_CLI_TIMEOUT_MS);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error('native ASR request aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8'));
      if (stderr.length > STDERR_LIMIT) stderr = stderr.slice(0, 6000) + stderr.slice(-2000);
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (code !== 0) {
        reject(new Error(`whisper-cli failed (${code}): ${stderr.slice(-600)}`));
        return;
      }
      resolve({ jsonPath: `${wavPath}.json`, stderr });
    });
  });
}

/**
 * VAD-aware CLI run. A whisper-cli build that rejects `--vad` (a hand-supplied
 * OPENCHATCUT_WHISPER_CLI older than the VAD support) must not disable local
 * transcription: remember the rejection and transcribe without VAD instead.
 */
async function runWhisperCliDetectingSpeech(
  ggmlPath: string,
  wavPath: string,
  language: string,
  gpuArgs: string[],
  signal?: AbortSignal,
): Promise<{ jsonPath: string; stderr: string }> {
  const vad = vadArgs();
  try {
    return await runWhisperCli(ggmlPath, wavPath, language, gpuArgs, signal, vad);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (vad.length === 0 || !/unknown argument/i.test(message)) throw error;
    vadUnsupported = true;
    return await runWhisperCli(ggmlPath, wavPath, language, gpuArgs, signal, []);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address() as { port: number };
      srv.close(() => resolve(address.port));
    });
  });
}

function serverBinaryPath(): string {
  const cli = requireRuntime().whisperCliPath;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  return join(cli.slice(0, Math.max(cli.lastIndexOf('/'), cli.lastIndexOf('\\')) + 1), `whisper-server${suffix}`);
}

async function stopWhisperServer(): Promise<void> {
  if (whisperServer) {
    whisperServer.child.kill();
    whisperServer = null;
  }
}

async function ensureWhisperServer(ggmlPath: string): Promise<WhisperServer> {
  if (whisperServer && whisperServer.child.exitCode === null && !whisperServer.child.signalCode && !whisperServer.child.killed && whisperServer.ggmlPath === ggmlPath) {
    return whisperServer;
  }
  await stopWhisperServer();
  const bin = serverBinaryPath();
  if (!existsSync(bin)) throw new Error('whisper-server is unavailable; falling back to whisper-cli.');
  return withWhisperCpuRetry((args) => startWhisperServer(bin, ggmlPath, args));
}

async function startWhisperServer(bin: string, ggmlPath: string, args: string[]): Promise<WhisperServer> {
  const serverPort = await freePort();
  const child = spawn(bin, [
    '-m', ggmlPath,
    '--host', '127.0.0.1',
    '--port', String(serverPort),
    '-t', '8',
    ...serverVadArgs(),
    ...args,
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < STDERR_LIMIT) stderr += chunk.toString('utf8');
  });
  let failed = false;
  child.once('error', () => { failed = true; });
  const deadline = Date.now() + SERVER_READY_TIMEOUT_MS;
  while (!failed && child.exitCode === null && !child.signalCode && Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${serverPort}/health`);
      if (response.ok) {
        whisperServer = { child, port: serverPort, ggmlPath, backend: whisperBackend(stderr, args, requireRuntime().platform) };
        return whisperServer;
      }
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  child.kill();
  throw new Error('whisper-server failed to become ready.');
}

async function transcribeViaServer(
  ggmlPath: string,
  wavPath: string,
  language: string,
  signal?: AbortSignal,
): Promise<{ text: string; chunks: DesktopAsrChunk[]; backend: DesktopAsrBackend }> {
  const srv = await ensureWhisperServer(ggmlPath);
  const form = new FormData();
  form.append('file', new Blob([await readFile(wavPath)], { type: 'audio/wav' }), 'input.wav');
  form.append('response_format', 'verbose_json');
  if (language !== 'auto') form.append('language', language);
  const response = await fetch(`http://127.0.0.1:${srv.port}/inference`, {
    method: 'POST',
    body: form,
    signal,
  });
  if (!response.ok) throw new Error(`whisper-server inference failed (${response.status})`);
  const json = await response.json() as {
    segments?: readonly {
      text?: string;
      words?: readonly { word?: string; start?: number; end?: number; probability?: number; p?: number }[];
    }[];
  };
  const text = (json.segments ?? [])
    .map((segment) => (segment.text ?? '').trim())
    .filter(Boolean)
    .join('\n');
  const chunks = whisperWordsToChunks(json.segments?.flatMap((segment) => segment.words ?? []));
  return { text, chunks, backend: srv.backend };
}

async function transcribeWithEngine(
  request: DesktopAsrRequest,
  engine: LoadedEngine,
  signal?: AbortSignal,
): Promise<DesktopAsrResponse> {
  const samples = await extractPcm(requireRuntime().ffmpegPath, request.sourcePath, SAMPLE_RATE);
  const dir = await mkdtemp(join(tmpdir(), 'occ-asr-'));
  const wavPath = join(dir, 'input.wav');
  try {
    await writeWav(samples, wavPath);
    const language = whisperLanguage(request.language);
    try {
      const result = await transcribeViaServer(engine.ggmlPath, wavPath, language, signal);
      return { requestId: request.requestId, ...result };
    } catch (error) {
      if (signal?.aborted) throw error;
      return await withWhisperCpuRetry(async (args) => {
        const { jsonPath, stderr } = await runWhisperCliDetectingSpeech(engine.ggmlPath, wavPath, language, args, signal);
        const json = JSON.parse(await readFile(jsonPath, 'utf8')) as WhisperJson;
        return {
          requestId: request.requestId,
          backend: whisperBackend(stderr, args, requireRuntime().platform),
          ...whisperTokensToChunks(json.transcription),
        };
      }, signal);
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function ggmlPathFor(modelId: string): string | null {
  const fileName = nativeGgmlFileName(modelId);
  if (!fileName) return null;
  const path = resolveGgmlPath(requireRuntime().cacheDir, fileName);
  return existsSync(path) ? path : null;
}

async function ensureEngine(request: DesktopAsrRequest | DesktopAsrPreloadRequest): Promise<LoadedEngine> {
  if (loaded?.modelId === request.modelId && loaded.revision === request.revision) return loaded;
  loaded = null;
  const cliPath = requireRuntime().whisperCliPath;
  if (!existsSync(cliPath)) {
    throw new Error('whisper-cli is unavailable; reinstall the desktop app or run npm run sync:whisper-cli.');
  }
  const ggmlPath = ggmlPathFor(request.modelId);
  if (!ggmlPath) {
    throw new Error(`Desktop ASR requires the GGML model for ${request.modelId}; download the model first.`);
  }
  const preferred: DesktopAsrBackend = requireRuntime().platform === 'darwin' ? 'native-metal' : 'native-cpu';
  loaded = { modelId: request.modelId, revision: request.revision, ggmlPath, backend: preferred };
  return loaded;
}

async function preload(request: DesktopAsrPreloadRequest): Promise<DesktopModelLoadResponse> {
  const engine = await ensureEngine(request);
  // Warm the persistent server so the first transcription does not pay the
  // cold model-load cost; failure is non-fatal (transcribe falls back to
  // whisper-cli spawn).
  const server = await ensureWhisperServer(engine.ggmlPath).catch(() => undefined);
  return {
    requestId: request.requestId,
    backend: server?.backend ?? engine.backend,
    result: { type: 'loaded' },
  };
}

async function handle(value: unknown): Promise<void> {
  const load = typeof value === 'object' && value !== null && Reflect.get(value, 'action') === 'load';
  const request = load ? parseDesktopAsrPreloadRequest(value) : parseNativeTranscriptionRequest(value);
  try {
    const response = load
      ? await preload(request as DesktopAsrPreloadRequest)
      : await transcribeWithEngine(
        request as DesktopAsrRequest,
        await ensureEngine(request as DesktopAsrRequest),
      );
    port.postMessage({ type: 'result', response });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : String(error);
    port.postMessage({ type: 'error', requestId: request.requestId, name, message });
  }
}

port.on('message', (event) => {
  if (lifecycle.isTerminal()) return;
  const value = event.data;
  if (typeof value === 'object' && value !== null && Reflect.get(value, 'type') === 'initialize') {
    initialize(Reflect.get(value, 'config'));
    return;
  }
  lifecycle.enqueue(() => handle(value));
});

process.once('exit', () => {
  whisperServer?.child.kill();
});
