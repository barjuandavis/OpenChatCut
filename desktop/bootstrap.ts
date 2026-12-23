// Electron main-process entry. It exists only so that a failure while loading
// the application bundle stays visible.
//
// esbuild hoists every external import to the top of the bundle it emits, so a
// single unresolvable dependency — a damaged app.asar, a module quarantined out
// of app.asar.unpacked — aborts module evaluation before any of our code runs.
// The process then exits into a console a double-click never has: no window, no
// dialog, nothing to report. That is issue #140's first failure
// (`Cannot find package 'jieba-wasm'`), and neither boot()'s catch nor the
// packaged asset preflight can reach it, because both live inside the bundle
// that failed to load. Keeping the application in a second bundle that this one
// imports dynamically turns that abort into a catchable rejection.
//
// Anything that must run before Electron initializes V8 or emits 'ready' also
// belongs here: the dynamic import below settles asynchronously, so module-scope
// work inside the application bundle no longer happens before the first tick.
import { app, dialog } from 'electron';
import { RUNTIME_ASSET_ADVICE } from './runtime-preflight.ts';
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { requestProfileScopedSingleInstanceLock, resolvePackagedSiblingDataDir } from './runtime-profile.ts';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

// Remotion renders export frames inside this process (main + headless tabs).
// Raise the V8 heap ceiling so large/4K exports don't die with "out of memory"
// (issue #40). Must run before app 'ready'; js-flags apply to every V8 instance.
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=6144');

function hasLegacyPackagedData(home: string, legacyUserData: string): boolean {
  const legacyRoot = join(home, '.openchatcut');
  if (existsSync(join(legacyRoot, 'project-store-v1.sqlite3'))
    || existsSync(join(legacyRoot, 'project-store-v1'))
    || existsSync(join(legacyRoot, 'project-store-v1.json'))) {
    return true;
  }
  const legacyUploads = join(legacyUserData, 'public', 'media', 'uploads');
  try {
    return existsSync(legacyUploads) && readdirSync(legacyUploads).length > 0;
  } catch {
    return false;
  }
}

async function start(): Promise<void> {
  const originalUserData = app.getPath('userData');
  const home = homedir();
  if (!process.env.OPENCHATCUT_DEV_PROFILE_ID?.trim() && !process.env.OPENCHATCUT_DATA_DIR?.trim()) {
    const legacyInstallData = app.isPackaged && process.platform === 'win32'
      ? join(dirname(process.execPath), 'data')
      : null;
    const legacyInstallHasStore = Boolean(
      legacyInstallData && existsSync(join(legacyInstallData, 'project-store-v1.sqlite3')),
    );
    const sibling = resolvePackagedSiblingDataDir({
      isPackaged: app.isPackaged, platform: process.platform, execPath: process.execPath,
      appDataDir: app.getPath('appData'), localAppDataDir: process.env.LOCALAPPDATA, homeDir: home,
    });
    const siblingHasStore = Boolean(sibling && existsSync(join(sibling, 'project-store-v1.sqlite3')));
    if (legacyInstallData && legacyInstallHasStore) {
      // Preserve an existing install-local data/ store so upgrades do not hide user projects.
      process.env.OPENCHATCUT_DEFAULT_DATA_DIR = legacyInstallData;
    } else if (sibling && (siblingHasStore || !hasLegacyPackagedData(home, originalUserData))) {
      process.env.OPENCHATCUT_DEFAULT_DATA_DIR = sibling;
    }
  }
  // Do this before app-main imports runtime-profile.ts and opens any database.
  // Isolated development and explicitly pinned roots never consume a user's task.
  if (process.env.CC_SMOKE !== '1' && !process.env.OPENCHATCUT_DEV_PROFILE_ID?.trim() && !process.env.OPENCHATCUT_DATA_DIR?.trim()) {
    const { readPendingRelocation, runPendingStorageRelocation } = await import('../server/storage-relocation.ts');
    const pending = await readPendingRelocation(home);
    if (pending && pending.state !== 'failed') {
      // Match the exiting parent's userData path before requesting the single-instance
      // lock so Chromium locks the exact same mutex/socket while the parent shuts down.
      const sourceUserData = join(pending.source, 'electron-user-data');
      if (app.isPackaged && existsSync(sourceUserData)) {
        app.setPath('userData', sourceUserData);
        app.setPath('sessionData', sourceUserData);
      }
      // A relaunched child can start before its parent releases the instance lock.
      for (let attempt = 0; !app.hasSingleInstanceLock() && attempt < 20; attempt++) {
        if (app.requestSingleInstanceLock()) break;
        await delay(100);
      }
      if (!app.hasSingleInstanceLock()) { app.quit(); return; }
      try {
        const scopedConfig = join(sourceUserData, '.env.local');
        const legacyConfig = join(app.isPackaged ? originalUserData : process.cwd(), '.env.local');
        await runPendingStorageRelocation(existsSync(scopedConfig) ? scopedConfig : legacyConfig, home);
      } catch (error) {
        const unresolvedCommit = (await readPendingRelocation(home))?.state === 'committing';
        dialog.showErrorBox('工程迁移未完成 / Storage relocation incomplete', [
          error instanceof Error ? error.message : String(error), '',
          unresolvedCommit
            ? '目录切换尚未恢复，已停止启动以保护数据。 / Directory recovery is incomplete. Startup stopped to protect your data.'
            : '将继续使用原工程目录，请检查存储设置。 / Continuing with the original storage. Check Storage settings.',
        ].join('\n'));
        if (unresolvedCommit) { app.exit(1); return; }
      }
    }
  }
  if (app.isPackaged) {
    const { resolveRuntimeProfile } = await import('../server/runtime-profile.ts');
    const { rootDir } = resolveRuntimeProfile();
    // Redirect Electron userData & temp into the active storage root whenever a
    // dedicated storage root (sibling OpenChatCut-data/ or configured pointer) is active,
    // keeping legacy upgrades on their existing userData until migrated.
    const usingDedicatedRoot = Boolean(
      process.env.OPENCHATCUT_DATA_DIR?.trim()
      || process.env.OPENCHATCUT_DEFAULT_DATA_DIR?.trim()
      || rootDir !== join(home, '.openchatcut'),
    );
    if (usingDedicatedRoot) {
      const userData = join(rootDir, 'electron-user-data');
      const temp = join(rootDir, 'temp');
      mkdirSync(userData, { recursive: true });
      mkdirSync(temp, { recursive: true });
      const config = join(userData, '.env.local');
      const legacy = join(originalUserData, '.env.local');
      if (!existsSync(config) && existsSync(legacy)) copyFileSync(legacy, config, constants.COPYFILE_EXCL);
      app.setPath('userData', userData);
      app.setPath('sessionData', userData);
      app.setPath('temp', temp);
      process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;
    }
  }
  if (process.env.CC_SMOKE !== '1' && !app.hasSingleInstanceLock()) {
    const { resolveRuntimeProfile } = await import('../server/runtime-profile.ts');
    if (!requestProfileScopedSingleInstanceLock(app, resolveRuntimeProfile())) {
      app.quit();
      return;
    }
  }
  // Relative and marked external on purpose: desktop:build:main emits
  // app-main.mjs as its own bundle beside this file, so that bundle's imports
  // resolve here, inside this try.
  await import('./app-main.mjs');
}

try { await start(); } catch (error) {
  const detail = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error('[desktop] failed to load the application bundle:', detail);
  if (process.env.CC_SMOKE !== '1') {
    try {
      dialog.showErrorBox('OpenChatCut 启动失败 / failed to start', [
        '无法加载程序主体 / could not load the application bundle:',
        '',
        error instanceof Error ? error.message : String(error),
        '',
        RUNTIME_ASSET_ADVICE,
      ].join('\n'));
    } catch {
      // A dialog is best effort; the exit below still has to happen.
    }
  }
  app.exit(1);
}
