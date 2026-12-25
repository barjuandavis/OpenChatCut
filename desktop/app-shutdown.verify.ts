// Runnable check: `npx tsx desktop/app-shutdown.verify.ts`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mock } from 'node:test';
import type { BrowserWindow } from 'electron';
import { armExitWatchdog, installPromptClose } from './app-shutdown.ts';

/** Electron's close contract: 'close', then beforeunload, whose veto drops the close. */
class FakeWindow extends EventEmitter {
  webContents = new EventEmitter();
  visible = true;
  destroyed = false;
  unsaved = false;
  close(): void {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    this.emit('close', event);
    if (event.defaultPrevented) return;
    if (this.unsaved) this.webContents.emit('will-prevent-unload', { defaultPrevented: false });
    else this.destroy();
  }
  destroy(): void { this.destroyed = true; }
  isDestroyed(): boolean { return this.destroyed; }
  isVisible(): boolean { return this.visible; }
  hide(): void { this.visible = false; }
  show(): void { this.visible = true; }
}

interface Setup { restarting?: boolean; discard?: boolean; platform?: NodeJS.Platform; tray?: boolean }

async function verifyClose(): Promise<void> {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1 });
  let prompts = 0;
  const open = (setup: Setup = {}): FakeWindow => {
    prompts = 0;
    const win = new FakeWindow();
    if (setup.tray) win.on('close', (event: { preventDefault(): void }) => event.preventDefault());
    installPromptClose(win as unknown as BrowserWindow, {
      platform: setup.platform ?? 'win32',
      isRestarting: () => setup.restarting ?? false,
      confirmDiscard: async () => { prompts += 1; return setup.discard ?? false; },
    });
    return win;
  };
  const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  const advance = (ms: number) => { for (let at = 0; at < ms; at += 250) mock.timers.tick(250); };

  const saving = open();
  saving.unsaved = true;
  saving.close();
  assert.equal(saving.visible, false, 'a closed window disappears at once, even while it saves');
  advance(3_000);
  assert.equal(saving.destroyed, false, 'a pending save must not be cut off');
  saving.unsaved = false;
  advance(250);
  assert.equal(saving.destroyed, true, 'one click closes the window as soon as the save lands');

  for (const discard of [false, true]) {
    const failing = open({ discard });
    failing.unsaved = true;
    failing.close();
    advance(9_000);
    assert.equal(prompts, 0);
    advance(1_500);
    await settle();
    assert.equal(prompts, 1, 'a save that never lands is the user\'s decision');
    assert.equal(failing.visible, true);
    assert.equal(failing.destroyed, discard, 'unsaved edits are dropped only on request');
    advance(20_000);
    await settle();
    assert.equal(prompts, 1, 'keeping the window ends the close attempt');
  }

  const reopened = open();
  reopened.unsaved = true;
  reopened.close();
  reopened.show();
  reopened.unsaved = false;
  advance(20_000);
  assert.equal(reopened.destroyed, false, 'a window the user brought back stays open');

  const reloading = open();
  reloading.webContents.emit('will-prevent-unload', { defaultPrevented: false });
  advance(20_000);
  assert.deepEqual([reloading.visible, reloading.destroyed, prompts], [true, false, 0], 'a vetoed reload is not a close');

  for (const setup of [{ restarting: true }, { platform: 'darwin' }, { tray: true }] satisfies Setup[]) {
    const untouched = open(setup);
    untouched.unsaved = true;
    untouched.close();
    advance(20_000);
    assert.deepEqual([untouched.visible, untouched.destroyed, prompts], [true, false, 0], JSON.stringify(setup));
  }
  mock.timers.reset();
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function verifyWatchdog(mode: 'wedged' | 'clean'): Promise<void> {
  const victim = spawn(process.execPath, [...process.execArgv, process.argv[1], 'victim', mode], {
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  const rescue = setTimeout(() => victim.kill('SIGKILL'), 15_000);
  const exited = once(victim, 'exit');
  const [line] = await once(victim.stdout, 'data');
  const armedAt = Date.now();
  const [code] = await exited;
  clearTimeout(rescue);
  if (mode === 'clean') assert.equal(code, 0, 'a clean exit is left alone');
  else {
    assert.notEqual(code, 0);
    assert.ok(Date.now() - armedAt < 10_000, 'a wedged process is killed after the grace period');
  }
  const helper = Number(String(line));
  for (let i = 0; i < 50 && alive(helper); i += 1) await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.equal(alive(helper), false, `the watchdog leaves with the app (${mode})`);
}

if (process.argv[2] === 'victim') {
  const helper = armExitWatchdog(500);
  process.stdout.write(`${helper.pid}\n`, () => {
    if (process.argv[3] === 'wedged') for (;;);
    process.exit(0);
  });
} else {
  await verifyClose();
  await Promise.all([verifyWatchdog('wedged'), verifyWatchdog('clean')]);
  console.log('app-shutdown.verify: prompt close, pending saves, discard prompt and exit watchdog passed');
}
