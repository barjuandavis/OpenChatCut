import { openBrowserOffThread } from './open-browser.mjs';

const IDLE_TIMEOUT_MS = 30_000;

let sharedBrowser = null;
let openingPromise = null;
let activeLeases = 0;
let idleTimer = null;
let exitHookInstalled = false;

function isBrowserConnected(browser) {
  if (!browser) return false;
  if (typeof browser.connected === 'boolean') return browser.connected;
  if (typeof browser.isConnected === 'function') return browser.isConnected();
  return true;
}

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function detachBrowser(browser) {
  if (sharedBrowser === browser) {
    sharedBrowser = null;
    clearIdleTimer();
  }
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    clearIdleTimer();
    const browser = sharedBrowser;
    sharedBrowser = null;
    try {
      browser?.process?.()?.kill?.();
    } catch {
      // Best-effort synchronous cleanup on process exit.
    }
  });
}

function scheduleIdleClose() {
  clearIdleTimer();
  if (!sharedBrowser || activeLeases > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeLeases === 0 && sharedBrowser) {
      void disposeSharedStillBrowser();
    }
  }, IDLE_TIMEOUT_MS);
  idleTimer.unref?.();
}

export async function acquireSharedStillBrowser({
  browserExecutable,
  gl,
  openBrowserImpl = openBrowserOffThread,
}) {
  installExitHook();
  clearIdleTimer();
  if (sharedBrowser && !isBrowserConnected(sharedBrowser)) {
    detachBrowser(sharedBrowser);
  }
  if (!sharedBrowser) {
    if (!openingPromise) {
      openingPromise = Promise.resolve(
        openBrowserImpl('chrome', {
          browserExecutable,
          chromiumOptions: { gl },
        }),
      ).then((browser) => {
        sharedBrowser = browser;
        browser?.once?.('disconnected', () => detachBrowser(browser));
        return browser;
      }).finally(() => {
        openingPromise = null;
      });
    }
    await openingPromise;
  }
  activeLeases += 1;
  return sharedBrowser;
}

export function releaseSharedStillBrowser(browser, { discard = false } = {}) {
  if (activeLeases > 0) activeLeases -= 1;
  if (!browser) return;
  if (discard || !isBrowserConnected(browser)) {
    if (sharedBrowser === browser && activeLeases === 0) {
      void disposeSharedStillBrowser();
    } else if (!isBrowserConnected(browser)) {
      detachBrowser(browser);
    }
    return;
  }
  if (sharedBrowser === browser && activeLeases === 0) {
    scheduleIdleClose();
  }
}

export function abortSharedStillBrowserIfSoleLease(browser) {
  if (browser && sharedBrowser === browser && activeLeases <= 1) {
    void disposeSharedStillBrowser();
  }
}

export async function disposeSharedStillBrowser() {
  clearIdleTimer();
  const pending = openingPromise;
  const browser = sharedBrowser;
  sharedBrowser = null;
  if (browser) {
    await Promise.resolve(browser.close({ silent: true })).catch(() => undefined);
    return;
  }
  if (pending) {
    const opened = await pending.catch(() => null);
    if (opened) {
      if (sharedBrowser === opened) sharedBrowser = null;
      await Promise.resolve(opened.close({ silent: true })).catch(() => undefined);
    }
  }
}
