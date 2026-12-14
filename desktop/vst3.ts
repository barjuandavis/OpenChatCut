import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const maxBytes = 128 * 1024 * 1024;
const PEDALBOARD_SPEC = 'pedalboard==0.9.26';
type Effect = {
  id: string;
  name: string;
  parameters: Array<{ key: string; label: string; value: number }>;
};

function defaultVst3Dir(): string {
  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (!localAppData) throw new Error('LOCALAPPDATA environment variable is not set');
  return join(localAppData, 'OpenChatCut', 'vst3');
}

function defaultVst3Python(): string {
  return join(defaultVst3Dir(), 'Scripts', 'python.exe');
}

function execFilePromise(file: string, args: string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

let provisionPromise: Promise<void> | null = null;

async function ensureDefaultVst3Venv(): Promise<void> {
  if (provisionPromise) {
    await provisionPromise;
    return;
  }
  const python = defaultVst3Python();
  if (existsSync(python)) return;
  const hostDir = defaultVst3Dir();
  provisionPromise = (async () => {
    try {
      await execFilePromise('py', ['-3.13', '-m', 'venv', hostDir], 60_000);
    } catch {
      await execFilePromise('python', ['-m', 'venv', hostDir], 60_000);
    }
    try {
      await execFilePromise(python, ['-m', 'pip', 'install', '--disable-pip-version-check', PEDALBOARD_SPEC], 180_000);
    } catch (error) {
      await rm(hostDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  })().finally(() => {
    provisionPromise = null;
  });
  await provisionPromise;
}

function formatVst3Failure(error: { code?: string | number | null; killed?: boolean }, stderr: Buffer | string | undefined, python: string): string {
  if (error.killed) return 'VST3 helper timed out or exceeded its limit';
  if (error.code === 'ENOENT') {
    return `VST3 Python environment not found (${python}). Install Python 3.13 and run: py -3.13 -m venv "%LOCALAPPDATA%\\OpenChatCut\\vst3" && "%LOCALAPPDATA%\\OpenChatCut\\vst3\\Scripts\\python.exe" -m pip install ${PEDALBOARD_SPEC}`;
  }
  const text = (Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '')).trim();
  if (/ModuleNotFoundError: No module named '(?:pedalboard|numpy)'/i.test(text)) {
    return `Pedalboard is missing from the VST3 Python environment (${python}). Run: "${python}" -m pip install ${PEDALBOARD_SPEC}`;
  }
  const lastLine = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1);
  return lastLine
    ? `VST3 helper failed: ${lastLine}`
    : 'VST3 helper failed. Check the Python and Pedalboard installation and plug-in compatibility.';
}

export function createVst3Host(script: string, interpreter?: string) {
  async function run(request: object, wav?: Uint8Array): Promise<Buffer> {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('VST3 requires Windows x64');
    if (!interpreter) {
      try {
        await ensureDefaultVst3Venv();
      } catch {
        // Fall through to execFile so the user sees the actionable ENOENT/setup message.
      }
    }
    const python = interpreter ?? defaultVst3Python();
    return new Promise((resolve, reject) => {
      const child = execFile(python, ['-I', script], {
        encoding: 'buffer', windowsHide: true, timeout: wav ? 120_000 : 15_000,
        maxBuffer: wav ? maxBytes : 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else reject(new Error(formatVst3Failure(error, stderr, python)));
      });
      // A missing interpreter or a crashed plug-in may close stdin before the write completes.
      child.stdin?.on('error', () => {});
      child.stdin?.write(JSON.stringify(request) + '\n');
      child.stdin?.end(wav);
    });
  }

  return createVst3Session(run);
}

export function createVst3Session(run: (request: { action: string; id?: string; parameters?: Record<string, number> }, wav?: Uint8Array) => Promise<Buffer>) {
  const busy = new Set<'scan' | 'render'>();
  let known = new Map<string, Set<string>>();

  async function exclusive<T>(kind: 'scan' | 'render', work: () => Promise<T>) {
    if (busy.has(kind)) throw new Error('VST3 host is busy');
    busy.add(kind);
    try {
      return await work();
    } finally {
      busy.delete(kind);
    }
  }

  return {
    list: () => exclusive('scan', async () => {
      const ids: string[] = JSON.parse((await run({ action: 'list' })).toString());
      const effects: Effect[] = [];
      const next = new Map<string, Set<string>>();
      let failures = 0;
      for (const id of ids) {
        try {
          const data = await run({ action: 'inspect', id });
          if (!data.length) continue;
          const effect: Effect = JSON.parse(data.toString());
          next.set(id, new Set(effect.parameters.map((p) => p.key)));
          effects.push(effect);
        } catch {
          // Skip individual incompatible, unlicensed or crashing plug-ins.
          failures++;
        }
      }
      if (failures && failures === ids.length) throw new Error('VST3 inspection failed for every plug-in');
      known = next;
      return effects;
    }),
    processEffect: (id: string, wav: Uint8Array, parameters: Record<string, number>) => exclusive('render', async () => {
      const keys = known.get(id);
      if (!keys) throw new Error('Scan for VST3 effects before processing');
      if (!(wav instanceof Uint8Array) || wav.length < 44 || wav.length > maxBytes ||
          Buffer.from(wav.subarray(0, 4)).toString() !== 'RIFF' ||
          Buffer.from(wav.subarray(8, 12)).toString() !== 'WAVE') {
        throw new Error('Expected a PCM16 WAV up to 128 MiB');
      }
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
          Object.entries(parameters).some(([key, value]) =>
            !keys.has(key) || !Number.isFinite(value) || value < 0 || value > 1)) {
        throw new Error('Invalid VST3 parameters');
      }
      const result = await run({ action: 'render', id, parameters }, wav);
      if (result.length < 44 || result.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('VST3 returned invalid audio');
      }
      return new Uint8Array(result.buffer, result.byteOffset, result.length);
    }),
  };
}
