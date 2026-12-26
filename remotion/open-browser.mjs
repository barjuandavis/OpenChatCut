import { openBrowser } from '@remotion/renderer';
import { once } from 'node:events';
import { spawnMediaProcess } from '../server/media-process.ts';

/**
 * Remotion's openBrowser() without the Windows launch stall. Starting the ~200 MB headless shell
 * blocks the calling thread (0.5 s warm, 3 s and more when the antivirus scans it first), and
 * Remotion launches it on ours, the Electron main process. While another instance of the same
 * executable is alive that launch takes ~10 ms, so a throwaway one is started off-thread first.
 */
export async function openBrowserOffThread(browser, options) {
  const executable = options.browserExecutable;
  if (process.platform !== 'win32' || !executable) return openBrowser(browser, options);
  let warm;
  try {
    warm = spawnMediaProcess(executable, ['--headless', '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
    await once(warm, 'spawn');
  } catch {
    // Only the head start is lost; openBrowser() reports a browser that cannot run.
  }
  try {
    return await openBrowser(browser, options);
  } finally {
    warm?.kill('SIGKILL');
  }
}
