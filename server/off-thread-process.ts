import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { Worker } from 'node:worker_threads';

/**
 * `spawn` for the agent CLIs, run on a worker thread. Node's `spawn` and `execFile` return
 * at once but still start the process synchronously, and on Windows `CreateProcess` waits for
 * the antivirus scan: 1-6 s for the 330-410 MB agent CLIs. On the Electron main thread that
 * froze the window and every request to the embedded server.
 */

// Inline, so the Vite server and the bundled desktop main process need no extra entry point.
const WORKER_SOURCE = `
const { spawn } = require('node:child_process');
const { parentPort, workerData } = require('node:worker_threads');
const child = spawn(workerData.command, workerData.args, { ...workerData.options, stdio: 'pipe' });
const post = (message) => parentPort.postMessage(message);
post({ type: 'spawn', pid: child.pid });
child.stdin.on('error', () => {});
child.stdout.on('data', (chunk) => post({ type: 'stdout', chunk }));
child.stderr.on('data', (chunk) => post({ type: 'stderr', chunk }));
child.on('error', (error) => {
  post({ type: 'error', error, code: error.code, syscall: error.syscall });
  if (child.pid === undefined) parentPort.close();
});
child.on('exit', (code, signal) => post({ type: 'exit', code, signal }));
child.on('close', () => parentPort.close());
parentPort.on('message', (message) => {
  if (message.type === 'stdin') child.stdin.write(message.chunk);
  else if (message.type === 'end') child.stdin.end();
  else child.kill(message.signal);
});
`;

export interface OffThreadSpawnOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments?: boolean;
}

type WorkerMessage =
  | { readonly type: 'spawn'; readonly pid: number | undefined }
  | { readonly type: 'stdout' | 'stderr'; readonly chunk: Uint8Array }
  | { readonly type: 'error'; readonly error: Error; readonly code?: string; readonly syscall?: string }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: NodeJS.Signals | null };

/** The parts of a piped `ChildProcess` the agent CLIs use. `pid` is unset until the process has started. */
export class OffThreadProcess extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  // ponytail: output has no backpressure; add acks if a CLI ever streams more than the reader keeps up with.
  readonly stdout = new Readable({ read() {} });
  readonly stderr = new Readable({ read() {} });
  readonly stdin: Writable;
  private readonly worker: Worker;

  constructor(command: string, args: readonly string[], options: OffThreadSpawnOptions = {}) {
    super();
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      // Without this the worker would inherit loaders such as tsx.
      execArgv: [],
      workerData: { command, args: [...args], options: { ...options, env: options.env && { ...options.env }, windowsHide: true } },
    });
    this.worker = worker;
    this.stdin = new Writable({
      write(chunk: Buffer, _encoding, done) { worker.postMessage({ type: 'stdin', chunk }); done(); },
      final(done) { worker.postMessage({ type: 'end' }); done(); },
    });
    worker.on('message', (message: WorkerMessage) => this.receive(message));
    worker.on('error', (error) => this.emit('error', error));
    // The worker's last messages are delivered before its exit event.
    worker.on('exit', () => {
      this.stdout.push(null);
      this.stderr.push(null);
      this.stdin.destroy();
      this.emit('close', this.exitCode, this.signalCode);
    });
  }

  /** A signal sent while the process is still starting is delivered once it has. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed = true;
    this.worker.postMessage({ type: 'kill', signal });
    return true;
  }

  private receive(message: WorkerMessage): void {
    if (message.type === 'spawn') {
      this.pid = message.pid;
      if (message.pid !== undefined) this.emit('spawn');
    } else if (message.type === 'error') {
      this.emit('error', Object.assign(message.error, { code: message.code, syscall: message.syscall }));
    } else if (message.type === 'exit') {
      this.exitCode = message.code;
      this.signalCode = message.signal;
      this.emit('exit', message.code, message.signal);
    } else this[message.type].push(Buffer.from(message.chunk));
  }
}

export interface CliResult {
  /** Exited with code 0 within the limits. */
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** `execFile` for a short CLI probe. Never rejects. */
export function runCliOffThread(
  command: string,
  args: readonly string[],
  options: OffThreadSpawnOptions & { readonly timeoutMs: number; readonly maxBuffer: number },
): Promise<CliResult> {
  const { timeoutMs, maxBuffer, ...spawnOptions } = options;
  const { promise, resolve } = Promise.withResolvers<CliResult>();
  const child = new OffThreadProcess(command, args, spawnOptions);
  const output = { stdout: '', stderr: '' };
  let failed = false;
  let timer: NodeJS.Timeout | undefined;
  const settle = (): void => {
    clearTimeout(timer);
    resolve({ ok: !failed && child.exitCode === 0, ...output });
  };
  const abandon = (): void => {
    failed = true;
    child.kill();
    settle();
  };
  // As with `execFile`, a slow process start does not use up the command's own time.
  child.on('spawn', () => { timer = setTimeout(abandon, timeoutMs); });
  for (const name of ['stdout', 'stderr'] as const) {
    child[name].setEncoding('utf8').on('data', (chunk: string) => {
      if (output[name].length + chunk.length > maxBuffer) abandon();
      else output[name] += chunk;
    });
  }
  child.on('error', () => { failed = true; });
  child.on('close', settle);
  return promise;
}
