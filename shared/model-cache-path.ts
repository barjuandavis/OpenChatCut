import { join } from 'node:path';

export function modelCachePath(home: string, rootDir?: string): string {
  return join(rootDir || join(home, '.openchatcut'), 'asr-models');
}
