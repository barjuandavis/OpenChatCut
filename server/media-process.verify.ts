import assert from 'node:assert/strict';
import { ffmpegThreadArgs, ffmpegThreadCount, killAfterStart, pauseMediaProcessesForRestart, spawnMediaProcess, withWindowsHide } from './media-process.ts';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

const previous = process.env.OPENCHATCUT_FFMPEG_THREADS;
try {
  delete process.env.OPENCHATCUT_FFMPEG_THREADS;
  assert.equal(ffmpegThreadCount(8), 6);
  assert.deepEqual(ffmpegThreadArgs(4), ['-threads', '3']);
  process.env.OPENCHATCUT_FFMPEG_THREADS = '2';
  assert.equal(ffmpegThreadCount(16), 2);
  process.env.OPENCHATCUT_FFMPEG_THREADS = '99';
  assert.equal(ffmpegThreadCount(4), 4, 'override must not exceed available cores');
} finally {
  if (previous === undefined) delete process.env.OPENCHATCUT_FFMPEG_THREADS;
  else process.env.OPENCHATCUT_FFMPEG_THREADS = previous;
}

// Media children must never flash a console window in the packaged desktop
// app (GUI process, no console) on Windows.
assert.deepEqual(withWindowsHide(), { windowsHide: true });
assert.deepEqual(
  withWindowsHide({ stdio: ['ignore', 'pipe', 'pipe'] }),
  { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);

const child = spawnMediaProcess(process.execPath, ['-e', 'setTimeout(() => {}, 100)'], { stdio: 'ignore' });
assert.throws(() => pauseMediaProcessesForRestart(), /still running/);
await once(child, 'close');
const resume = pauseMediaProcessesForRestart();
assert.throws(() => spawnMediaProcess(process.execPath, ['--version'], { stdio: 'ignore' }), /is paused/);
resume();
await once(spawnMediaProcess(process.execPath, ['--version'], { stdio: 'ignore' }), 'close');
// On Windows spawn() blocks its calling thread for the whole CreateProcess + antivirus scan
// (13.9 s on the Electron main process), so nothing below may launch from this thread.
const realSpawn = childProcess.spawn;
childProcess.spawn = () => { throw new Error('media tools must not be launched on the calling thread'); };
syncBuiltinESMExports();
try {
  const run = (script: string, options = {}) => spawnMediaProcess(process.execPath, ['-e', script], options);

  // Everything printed arrives before 'close', in order, with the exit code; unread stderr is dropped.
  const talker = run("process.stderr.write('noise'); process.stdout.write('a'.repeat(300000) + 'END', () => process.exit(3))");
  let output = '';
  talker.stdout?.on('data', (chunk: Buffer) => { output += String(chunk); });
  assert.deepEqual(await once(talker, 'close'), [3, null]);
  assert.equal(output.length, 300_003);
  assert.ok(output.endsWith('END'));

  // `input` reaches stdin.
  const reader = run('process.stdin.pipe(process.stdout)', { input: Buffer.from('frame') });
  let echoed = '';
  reader.stdout?.on('data', (chunk: Buffer) => { echoed += String(chunk); });
  await once(reader, 'close');
  assert.equal(echoed, 'frame');

  // A missing binary keeps the error code callers map to HTTP statuses.
  const missing = spawnMediaProcess('openchatcut-no-such-binary', [], { stdio: 'ignore' });
  const [missingError] = await once(missing, 'error').catch((error: unknown) => [error]) as [NodeJS.ErrnoException];
  assert.equal(missingError.code, 'ENOENT');
  assert.match(missingError.message, /ENOENT/);

  // kill(), killAfterStart() and an AbortSignal all end the child.
  const killed = run('setInterval(() => {}, 1000)', { stdio: 'ignore' });
  assert.equal(killed.kill('SIGKILL'), true, 'a kill sent before the launch finished is not lost');
  assert.notEqual((await once(killed, 'close'))[0], 0);
  assert.equal(killed.kill(), false, 'a finished child cannot be killed');

  const overdue = run('setInterval(() => {}, 1000)', { stdio: 'ignore' });
  killAfterStart(overdue, 50);
  assert.notEqual((await once(overdue, 'close'))[0], 0);

  const controller = new AbortController();
  const aborted = run('setInterval(() => {}, 1000)', { stdio: 'ignore', signal: controller.signal });
  const closed = new Promise((resolve) => aborted.once('close', resolve));
  const failure = new Promise<Error>((resolve) => aborted.once('error', resolve));
  controller.abort();
  assert.equal((await failure).name, 'AbortError');
  await closed;
} finally {
  childProcess.spawn = realSpawn;
  syncBuiltinESMExports();
}
console.log('media process off-thread launch, thread limit, restart admission and windows-hide verification passed');
