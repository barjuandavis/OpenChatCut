import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Menu, nativeImage, Tray } from 'electron';

export interface DesktopTrayOptions {
  iconCandidates: readonly string[];
  origin: string;
  onShow: () => void;
  onQuit: () => void;
}

export interface DesktopTrayHandle {
  destroy(): void;
}

function loadTrayIcon(candidates: readonly string[]) {
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    const image = nativeImage.createFromPath(candidate);
    if (!image.isEmpty()) return image.resize({ width: 16, height: 16 });
  }
  return nativeImage.createEmpty();
}

export function trayIconCandidates(distDir: string, resourcesPath?: string): string[] {
  return [
    join(distDir, 'openchatcut-icon.png'),
    ...(resourcesPath ? [join(resourcesPath, 'dist', 'openchatcut-icon.png')] : []),
  ];
}

export function installDesktopTray(options: DesktopTrayOptions): DesktopTrayHandle {
  const tray = new Tray(loadTrayIcon(options.iconCandidates));
  tray.setToolTip(`OpenChatCut (${options.origin})`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show OpenChatCut', click: () => options.onShow() },
    { type: 'separator' },
    { label: 'Quit OpenChatCut', click: () => options.onQuit() },
  ]));
  tray.on('click', () => options.onShow());
  tray.on('double-click', () => options.onShow());
  return {
    destroy() {
      if (!tray.isDestroyed()) tray.destroy();
    },
  };
}
