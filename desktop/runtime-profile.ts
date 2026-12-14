import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import type { RuntimeProfile } from '../server/runtime-profile.ts';

function canWriteDirectory(path: string): boolean {
  const probe = join(path, randomUUID());
  try {
    mkdirSync(path, { recursive: true });
    writeFileSync(probe, '1', { flag: 'wx' });
    unlinkSync(probe);
    return true;
  } catch { return false; }
}

function isUnderAppData(target: string, roots: Array<string | undefined>): boolean {
  if (target.toLowerCase().split(win32.sep).includes('appdata')) return true;
  for (const root of roots) {
    if (!root) continue;
    const rel = win32.relative(root, target);
    if (!win32.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + win32.sep)) return true;
  }
  return false;
}

export function resolvePackagedSiblingDataDir({
  isPackaged, platform, execPath, appDataDir, localAppDataDir, homeDir, canWriteDir = canWriteDirectory,
}: {
  isPackaged: boolean; platform: string; execPath: string;
  appDataDir?: string; localAppDataDir?: string; homeDir: string;
  canWriteDir?: (path: string) => boolean;
}): string | null {
  if (!isPackaged || platform !== 'win32') return null;
  const dir = win32.dirname(win32.normalize(execPath));
  const parent = win32.dirname(dir);
  // Avoid placing shared data directly at a drive root (e.g. D:\OpenChatCut-data)
  // where unrelated installs could collide or permissions may be restricted.
  if (parent === dir || win32.dirname(parent) === parent) return null;
  const appDataRoots = [appDataDir, localAppDataDir, win32.join(homeDir, 'AppData')];
  if (isUnderAppData(dir, appDataRoots) || isUnderAppData(parent, appDataRoots)) return null;
  const candidate = win32.join(parent, 'OpenChatCut-data');
  return canWriteDir(candidate) ? candidate : null;
}

interface ProfileScopedDesktopApp {
  readonly isPackaged: boolean;
  setPath(name: 'userData', path: string): void;
  requestSingleInstanceLock(): boolean;
}

export function resolveDesktopUserDataOverride(
  profile: RuntimeProfile,
  packaged: boolean,
): string | null {
  if (packaged || profile.mode !== 'isolated-dev') return null;
  return join(profile.rootDir, 'electron-user-data');
}

export function requestProfileScopedSingleInstanceLock(
  application: ProfileScopedDesktopApp,
  profile: RuntimeProfile,
): boolean {
  const userDataPath = resolveDesktopUserDataOverride(profile, application.isPackaged);
  if (userDataPath) application.setPath('userData', userDataPath);
  return application.requestSingleInstanceLock();
}
