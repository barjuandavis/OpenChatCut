import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  persistExportDirectory,
  resolvePersistedExportDestination,
  restoreOrCreateExportDirectory,
  restorePersistedExportDirectory,
  validDesktopExportFilename,
} from './export-directory-state.ts';

const root = await mkdtemp(join(tmpdir(), 'openchatcut-export-state-'));
try {
  const statePath = join(root, 'export-destination.json');
  const resolvedRoot = await realpath(root);
  const firstId = 'a'.repeat(32);
  const secondId = 'b'.repeat(32);
  await persistExportDirectory(statePath, root, firstId);
  assert.equal((await restorePersistedExportDirectory(statePath))?.directory, resolvedRoot);
  await persistExportDirectory(statePath, root, secondId);
  assert.equal(await resolvePersistedExportDestination(statePath, firstId), resolvedRoot);
  assert.equal(validDesktopExportFilename('video.mp4'), true);
  assert.equal(validDesktopExportFilename('../video.mp4'), false);
  await assert.rejects(persistExportDirectory(statePath, root, 'short'), /identity/);

  // First run: no saved folder → a real default folder is created, and its grant can be revealed later.
  const freshState = join(root, 'fresh', 'export-destination.json');
  const defaultDirectory = join(root, 'Videos', 'OpenChatCut');
  const created = await restoreOrCreateExportDirectory(freshState, defaultDirectory);
  assert.equal(created?.directory, await realpath(defaultDirectory));
  assert.equal(created?.keepCurrentDestinationId, undefined);
  await persistExportDirectory(freshState, created!.directory, firstId, created!.state);
  assert.equal(await resolvePersistedExportDestination(freshState, firstId), created!.directory);

  // A saved folder wins; while it is unavailable the default stands in without replacing the choice.
  const custom = join(root, 'external-drive');
  await mkdir(custom);
  await persistExportDirectory(freshState, custom, secondId);
  const resolvedCustom = await realpath(custom);
  assert.equal((await restoreOrCreateExportDirectory(freshState, defaultDirectory))?.directory, resolvedCustom);
  await rm(custom, { recursive: true });
  const fallback = await restoreOrCreateExportDirectory(freshState, defaultDirectory);
  assert.equal(fallback?.directory, created!.directory);
  const thirdId = 'c'.repeat(32);
  await persistExportDirectory(
    freshState, fallback!.directory, thirdId, fallback!.state, fallback!.keepCurrentDestinationId,
  );
  assert.equal(await resolvePersistedExportDestination(freshState, thirdId), created!.directory);
  await mkdir(custom);
  assert.equal((await restoreOrCreateExportDirectory(freshState, defaultDirectory))?.directory, resolvedCustom,
    'the chosen folder is used again once it is back');
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log('export-directory-state.verify: persistence and validation OK');
