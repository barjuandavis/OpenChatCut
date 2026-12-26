import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { OffThreadProcess, runCliOffThread } from './off-thread-process.ts';

const node = process.execPath;
const limits = { timeoutMs: 10_000, maxBuffer: 64 * 1024 };

// A process start must never run on this thread: on Windows it blocks for as long as the
// antivirus scans the executable.
const spawns = mock.method(childProcess, 'spawn');
const execs = mock.method(childProcess, 'execFile');
syncBuiltinESMExports();
try {
  assert.deepEqual(
    await runCliOffThread(node, ['-e', 'console.log(process.env.PROBE + "é"); console.error("warn")'], {
      ...limits, env: { ...process.env, PROBE: 'on' },
    }),
    { ok: true, stdout: 'oné\n', stderr: 'warn\n' },
  );
  const failed = await runCliOffThread(node, ['-e', 'console.log("{}"); process.exitCode = 3'], limits);
  assert.deepEqual([failed.ok, failed.stdout], [false, '{}\n'], 'a failing command keeps its output');
  assert.equal((await runCliOffThread('occ-no-such-command', [], limits)).ok, false, 'a missing command settles');
  assert.equal((await runCliOffThread(node, ['-e', 'setInterval(() => {}, 1000)'], { ...limits, timeoutMs: 200 })).ok,
    false, 'a hung command is given up');
  assert.equal((await runCliOffThread(node, ['-e', 'console.log("x".repeat(1000))'], { ...limits, maxBuffer: 10 })).ok,
    false, 'oversized output is refused');

  // Long-lived protocol child: written before it has started, large replies, then stdin EOF.
  const echo = new OffThreadProcess(node, ['-e', 'process.stdin.pipe(process.stdout)']);
  const sent = `${'line\n'.repeat(400_000)}end`;
  let received = '';
  echo.stdout.setEncoding('utf8').on('data', (chunk: string) => { received += chunk; });
  const closed = once(echo, 'close');
  echo.stdin.end(sent);
  await once(echo, 'spawn');
  assert.ok(echo.pid);
  assert.deepEqual(await closed, [0, null]);
  assert.equal(received === sent, true, 'stdio passes through complete and in order');

  const hung = new OffThreadProcess(node, ['-e', 'setInterval(() => {}, 1000)']);
  hung.kill();
  await once(hung, 'exit');
  assert.ok(hung.signalCode !== null || hung.exitCode !== null, 'a kill sent before the start still lands');

  const missing = new OffThreadProcess('occ-no-such-command', []);
  const missingClosed = once(missing, 'close', { signal: AbortSignal.timeout(10_000) }).catch((error: unknown) => error);
  const [error] = await once(missing, 'error').then((values) => values, (reason: unknown) => [reason]);
  assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
  await missingClosed;

  assert.equal(spawns.mock.callCount() + execs.mock.callCount(), 0, 'no process was started on the calling thread');
} finally {
  mock.restoreAll();
  syncBuiltinESMExports();
}

// Every probe that runs at startup goes through the worker.
for (const file of [
  'claude-code/installation.ts', 'claude-code/models.ts', 'codex/installation.ts', 'codex/app-server.ts',
  'antigravity/installation.ts', 'plugins/claude-code-agent.ts',
]) {
  assert.doesNotMatch(await readFile(new URL(file, import.meta.url), 'utf8'), /node:child_process/,
    `${file} must not start processes on the server thread`);
}

console.log('off-thread-process.verify: stdio, limits, kill and thread isolation passed');
