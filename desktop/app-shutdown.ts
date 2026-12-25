// What happens between the user closing the window and the process being gone (Windows).
// Open sockets, utility processes and child processes do not delay Electron's exit there;
// a vetoed beforeunload and unfinished libuv thread-pool work do.
import { spawn, type ChildProcess } from 'node:child_process';
import type { BrowserWindow } from 'electron';

/** How long a closed, hidden window may keep saving before the user has to decide. */
const SAVE_WAIT_MS = 10_000;
const RETRY_MS = 250;
const EXIT_GRACE_MS = 5_000;

interface PromptCloseOptions {
  /** The storage restart owns its own close attempt, including what a veto means. */
  isRestarting: () => boolean;
  /** Still unsaved after SAVE_WAIT_MS: true closes anyway and loses those edits. */
  confirmDiscard: () => Promise<boolean>;
  /** Called when the user cancels the close (re-opens the window or keeps editing). */
  onCancel?: () => void;
  platform?: NodeJS.Platform;
}

/**
 * Hide the window as soon as it is closed. The renderer vetoes the unload while a project
 * save is pending, and Electron then silently drops the close; ask again until it is saved.
 * Install after any 'close' listener that may cancel the close.
 */
export function installPromptClose(win: BrowserWindow, options: PromptCloseOptions): void {
  if ((options.platform ?? process.platform) !== 'win32') return;
  let deadline = 0; // 0: no close in progress, so a veto belongs to a reload.
  win.on('close', (event) => {
    if (event.defaultPrevented || options.isRestarting()) return;
    deadline ||= Date.now() + SAVE_WAIT_MS;
    win.hide();
  });
  win.webContents.on('will-prevent-unload', () => {
    if (!deadline) return;
    if (Date.now() < deadline) {
      setTimeout(() => {
        if (win.isDestroyed()) return;
        // Launching the app again shows the window: the user wants it back.
        if (win.isVisible()) {
          deadline = 0;
          options.onCancel?.();
        } else {
          win.close();
        }
      }, RETRY_MS);
      return;
    }
    deadline = 0;
    win.show();
    void options.confirmDiscard().then((discard) => {
      if (discard) {
        if (!win.isDestroyed()) win.destroy();
      } else {
        options.onCancel?.();
      }
    });
  });
}

// Polling the PID, instead of killing it blindly later, keeps a reused PID safe.
const WATCHDOG = `
const [pid, graceMs] = process.argv.slice(-2).map(Number);
const deadline = Date.now() + graceMs;
setInterval(() => {
  try { process.kill(pid, Date.now() < deadline ? 0 : 'SIGKILL'); } catch { process.exit(); }
}, 100);
`;

/**
 * Call when everything worth saving is on disk. Teardown joins the libuv thread pool, so one
 * unfinished file copy keeps an invisible process alive, and by then no timer of ours can
 * fire. The watchdog has to be another process: this executable, running as plain Node.
 */
export function armExitWatchdog(graceMs = EXIT_GRACE_MS): ChildProcess {
  const child = spawn(process.execPath, ['-e', WATCHDOG, String(process.pid), String(graceMs)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.once('error', () => { /* Best effort: the normal exit still happens. */ });
  child.unref();
  return child;
}
