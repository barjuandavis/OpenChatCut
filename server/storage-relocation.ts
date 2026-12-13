import { localized } from './ui-locale.ts';
// Runs before the desktop application bundle (and its cached runtime profile) loads.
// Only a completed, verified copy may change the authoritative directory pointer.
import { randomUUID, createHash } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { copyFile, link, lstat, mkdir, readFile, readdir, realpath, rename, rmdir, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { readDataDirPointerRecord, writeDataDirPointer, StorageError, storageErrorCode } from './data-dir.ts';
import { mergeEnvText } from './env-text.ts';

const DATABASE = 'project-store-v1.sqlite3';
const ENTRIES = [DATABASE, `${DATABASE}.receipt.json`, 'project-store-v1', 'project-store-v1.json',
  'project-store-auth-v1', 'deleted-projects-v1.json', 'generation-operations-v1.json', 'upload-post-publishes.json',
  // xAI subscription session: after the pointer switches, this file is read from the
  // new data dir, so leaving it behind signs the provider out.
  'xai-oauth-session.json', 'asr-models', join('electron-user-data', '.env.local'),
  join('electron-user-data', 'export-destination.json')];
const RESERVE_BYTES = 256 * 1024 * 1024;
export interface StorageRelocation {
  version: 1;
  id: string;
  source: string;
  destination: string;
  sourceMedia: string;
  sourceMediaRoots?: string[];
  destinationMedia: string;
  dataDir: string | null;
  previousDataDir: string | null;
  removeSource?: boolean;
  mediaSetting?: string;
  state: 'queued' | 'committing' | 'failed';
  previousMediaLines?: string[];
  error?: string;
}
export interface RelocationPreview {
  source: string; destination: string; sourceMedia: string; destinationMedia: string;
  bytes: number; files: number; availableBytes: number; requiredBytes: number;
}
type CopyEntry = { source: string; destination: string; bytes: number; database: boolean };
const pendingPath = (home: string) => join(home, '.openchatcut', 'pending-relocation.json');
const pathKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const same = (a: string, b: string) => pathKey(a) === pathKey(b);
const contains = (parent: string, child: string) => {
  // macOS can use either case-sensitive or case-insensitive APFS. Conservatively
  // reject ambiguous overlap there, but never treat distinct roots as an unmoved
  // directory in same(), which would skip copying on a case-sensitive volume.
  const key = (path: string) => process.platform === 'darwin' ? pathKey(path).toLowerCase() : pathKey(path);
  const rel = relative(key(parent), key(child));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};
async function entryStat(path: string) {
  try { return await lstat(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
async function canonical(path: string): Promise<string> {
  try { return await realpath(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonical(parent), relative(parent, path));
  }
}
async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flush: true });
  await rename(temporary, path);
}
export async function readPendingRelocation(home = homedir()): Promise<StorageRelocation | null> {
  let data: unknown;
  try { data = JSON.parse(await readFile(pendingPath(home), 'utf8')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new StorageError('STORAGE_RELOCATION_INVALID', localized({ en: 'Could not read the pending migration. Keep the original directory and check the migration record.', zh: '无法读取待迁移任务，请保留原目录并检查迁移记录。' }));
  }
  const v = data as StorageRelocation;
  if (!v || v.version !== 1 || !/^[\da-f-]{36}$/.test(v.id) || !['queued', 'committing', 'failed'].includes(v.state)
    || ![v.source, v.destination, v.sourceMedia, v.destinationMedia].every(p => typeof p === 'string' && isAbsolute(p))
    || ![v.dataDir, v.previousDataDir].every(p => p === null || (typeof p === 'string' && isAbsolute(p)))
    || (v.removeSource !== undefined && typeof v.removeSource !== 'boolean')
    || (v.mediaSetting !== undefined && typeof v.mediaSetting !== 'string')
    || (v.sourceMediaRoots !== undefined && (!Array.isArray(v.sourceMediaRoots)
      || !v.sourceMediaRoots.every(p => typeof p === 'string' && isAbsolute(p))))
    || (v.previousMediaLines !== undefined && (!Array.isArray(v.previousMediaLines)
      || !v.previousMediaLines.every(line => typeof line === 'string' && /^\s*MEDIA_DIR\s*=[^\r\n]*$/.test(line))))) throw new StorageError('STORAGE_RELOCATION_INVALID', localized({ en: 'Invalid pending migration format.', zh: '待迁移任务格式无效。' }));
  return v;
}
async function filesIn(source: string, destination: string, entries: CopyEntry[], database = false): Promise<void> {
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: `Check this symbolic link in the migration directory: ${source}`, zh: `迁移目录含符号链接，请先检查：${source}` }));
  if (info.isDirectory()) {
    for (const item of await readdir(source, { withFileTypes: true })) {
      // Never follow links into the original media library or unrelated directories.
      if (item.isSymbolicLink()) throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: `Check this symbolic link in the migration directory: ${join(source, item.name)}`, zh: `迁移目录含符号链接，请先检查：${join(source, item.name)}` }));
      if (item.name === '.model-pack-staging' || item.name === '.multipart' || item.name.endsWith('.sync')) continue;
      await filesIn(join(source, item.name), join(destination, item.name), entries);
    }
  } else if (info.isFile()) {
    const walBytes = database ? await stat(`${source}-wal`).then(value => value.size).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return 0; throw error;
    }) : 0;
    entries.push({ source, destination, bytes: info.size + walBytes, database });
  }
}
async function copyEntries(plan: StorageRelocation): Promise<CopyEntry[]> {
  const source = await canonical(plan.source), destination = await canonical(plan.destination);
  const sourceMedia = await canonical(plan.sourceMedia), destinationMedia = await canonical(plan.destinationMedia);
  const mediaRoots = [...new Map((await Promise.all([sourceMedia, ...(plan.sourceMediaRoots ?? [])].map(canonical)))
    .map(root => [pathKey(root), root])).values()];
  const pairs = [[source, destination], ...mediaRoots.map(root => [root, destinationMedia])];
  for (const [from, to] of pairs) {
    if (!same(from, to) && (contains(from, to) || contains(to, from))) throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: 'The source and destination cannot contain each other. Choose separate directories.', zh: '迁移源与目标不能互相包含，请选择独立目录。' }));
  }
  // Project/media destinations may share a new root, but must not write into either moving source,
  // and a moving media source must not contain an unchanged project root (otherwise source cleanup
  // would touch active project-store files).
  for (const [from, to] of pairs) {
    if (same(from, to)) continue;
    for (const [, target] of pairs) {
      if (contains(from, target) && !same(from, target)) {
        throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: 'The source and destination cannot contain each other. Choose separate directories.', zh: '迁移源与目标不能互相包含，请选择独立目录。' }));
      }
    }
    for (const [otherFrom, otherTo] of pairs) {
      if (!same(otherFrom, otherTo) && (contains(otherFrom, to) || contains(to, otherFrom))) {
        throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: 'The source and destination cannot contain each other. Choose separate directories.', zh: '迁移源与目标不能互相包含，请选择独立目录。' }));
      }
    }
  }
  const entries: CopyEntry[] = [];
  if (!same(source, destination)) {
    for (const root of [source, destination]) {
      const userData = join(root, 'electron-user-data');
      if ((await entryStat(userData))?.isSymbolicLink()) {
        throw new StorageError('STORAGE_RELOCATION_CONFLICT', 'Cannot migrate linked Electron settings: ' + userData);
      }
    }
  }
  if (!same(source, destination)) for (const name of ENTRIES) {
    const path = join(source, name);
    if (await entryStat(path)) await filesIn(path, join(destination, name), entries, name === DATABASE);
  }
  const mediaNames = new Map<string, { root: string; reference: boolean }>();
  for (const root of mediaRoots) {
    if (!await entryStat(root)) continue;
    const mediaEntries: CopyEntry[] = [];
    await filesIn(root, destinationMedia, mediaEntries);
    for (const entry of mediaEntries) {
      const name = relative(root, entry.source).replaceAll('\\', '/');
      const reference = name.startsWith('.references/') && name.endsWith('.json');
      const logicalName = pathKey(reference ? name.slice(12, -5) : name);
      const previous = mediaNames.get(logicalName);
      if (previous && !same(previous.root, root) && previous.reference !== reference) {
        throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: `A media file and reference share a name. Resolve the conflict: ${name}`, zh: `媒体实体与引用名称冲突，请先整理：${name}` }));
      }
      mediaNames.set(logicalName, { root, reference });
      entries.push(entry);
    }
  }
  const destinations = new Map<string, CopyEntry>();
  for (const entry of entries) {
    const key = pathKey(entry.destination), previous = destinations.get(key);
    if (previous && !same(previous.source, entry.source)) throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: `Multiple files map to the same destination. Resolve the conflict: ${entry.destination}`, zh: `多个源文件映射到同一目标，请先整理：${entry.destination}` }));
    destinations.set(key, entry);
  }
  return [...destinations.values()].filter(entry => !same(entry.source, entry.destination));
}
export async function availableStorageBytes(path: string): Promise<number> {
  let existing = resolve(path);
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const info = await statfs(existing);
  return Number(info.bavail) * Number(info.bsize);
}
async function checkSpace(entries: CopyEntry[], freeBytes = availableStorageBytes) {
  const groups = new Map<number, { path: string; bytes: number; maxEntryBytes: number }>();
  const volumes = new Map<string, number>();
  for (const entry of entries) {
    let existing = dirname(entry.destination);
    while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
    let device = volumes.get(existing);
    if (device === undefined) { device = (await stat(existing)).dev; volumes.set(existing, device); }
    const group = groups.get(device) ?? { path: existing, bytes: 0, maxEntryBytes: 0 };
    group.bytes += entry.bytes;
    group.maxEntryBytes = Math.max(group.maxEntryBytes, entry.bytes);
    groups.set(device, group);
  }
  let availableBytes = 0, requiredBytes = 0;
  for (const group of groups.values()) {
    // Conservatively allow exclusive-copy publication on every filesystem: all
    // entries are staged before publication, which can need one more full file.
    const available = await freeBytes(group.path), required = Math.ceil(group.bytes * 1.1) + group.maxEntryBytes + RESERVE_BYTES;
    if (available < required) throw new StorageError('STORAGE_RELOCATION_LOW_SPACE', localized({ en: `Insufficient disk space. About ${Math.ceil(required / 2 ** 20)} MiB required, ${Math.floor(available / 2 ** 20)} MiB available.`, zh: `目标磁盘空间不足：需要约 ${Math.ceil(required / 2 ** 20)} MiB，可用 ${Math.floor(available / 2 ** 20)} MiB。` }));
    availableBytes += available; requiredBytes += required;
  }
  return { availableBytes, requiredBytes };
}
export async function previewStorageRelocation(plan: StorageRelocation, freeBytes = availableStorageBytes): Promise<RelocationPreview> {
  const entries = await copyEntries(plan);
  for (const entry of entries) if (await entryStat(entry.destination)) throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: `The destination file already exists and will not be overwritten: ${entry.destination}`, zh: `目标已有文件，迁移不会覆盖：${entry.destination}` }));
  const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const { availableBytes, requiredBytes } = await checkSpace(entries, freeBytes);
  return { source: plan.source, destination: plan.destination, sourceMedia: plan.sourceMedia,
    destinationMedia: plan.destinationMedia, bytes, files: entries.length, availableBytes, requiredBytes };
}
export async function queueStorageRelocation(plan: StorageRelocation, home = homedir()): Promise<void> {
  if ((await readPendingRelocation(home))?.state === 'committing') throw new StorageError('STORAGE_RELOCATION_RECOVERY_REQUIRED', localized({ en: 'Migration is switching locations. Recover the migration first.', zh: '迁移正在切换位置，请先恢复任务。' }));
  await previewStorageRelocation(plan);
  await atomicJson(pendingPath(home), { ...plan, state: 'queued', error: undefined });
}
async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function databaseCopy(source: string, destination: string): Promise<void> {
  const db = new DatabaseSync(source, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout = 5000'); await backup(db, destination); }
  catch (error) { try { db.close(); } catch { /* preserve the backup error */ } throw error; }
  db.close();
  const copy = new DatabaseSync(destination, { allowExtension: true });
  try {
    const tables = copy.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND sql IS NOT NULL").all() as Array<{ name: string; sql: string }>;
    const vectors = tables.filter(table => /\busing\s+vec0\s*\(/i.test(table.sql));
    if (vectors.length) {
      const { getLoadablePath } = await import('sqlite-vec');
      copy.loadExtension(getLoadablePath().replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'));
    }
    const rows = copy.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || Object.values(rows[0]!)[0] !== 'ok') throw new Error(localized({ en: 'SQLite integrity check failed after migration.', zh: '迁移后的 SQLite 完整性检查失败。' }));
    for (const table of vectors) copy.prepare(`SELECT count(*) FROM "${table.name.replaceAll('"', '""')}"`).get();
    // FTS5 integrity-check is a special INSERT command on the disposable copy.
    for (const table of tables.filter(table => /\busing\s+fts5\s*\(/i.test(table.sql))) {
      const name = `"${table.name.replaceAll('"', '""')}"`;
      copy.exec(`INSERT INTO ${name}(${name}, rank) VALUES ('integrity-check', 1)`);
    }
  } catch (error) { try { copy.close(); } catch { /* preserve the verification error */ } throw error; }
  copy.close();
}
async function databaseFingerprint(source: string): Promise<string> {
  return JSON.stringify(await Promise.all([source, `${source}-wal`].map(async path => {
    try { const value = await stat(path); return [value.size, value.mtimeMs]; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  })));
}
async function configText(path: string): Promise<string> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return ''; throw error;
  });
}
async function writeConfig(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temporary, text, { mode: 0o600, flush: true });
  await rename(temporary, path);
}
async function restoreMediaSetting(path: string, plan: StorageRelocation): Promise<void> {
  if (plan.previousMediaLines === undefined) return;
  const current = await configText(path);
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const lines = current.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const restored = [...lines.filter(line => !/^\s*MEDIA_DIR\s*=/.test(line)), ...plan.previousMediaLines];
  await writeConfig(path, restored.length ? `${restored.join(eol)}${eol}` : '');
}
async function hasCommitReceipt(plan: StorageRelocation, home: string): Promise<boolean> {
  const pointer = readDataDirPointerRecord(home);
  if (pointer?.relocationId !== plan.id) return false;
  if (pointer.dataDir !== plan.dataDir) throw new StorageError('STORAGE_POINTER_INVALID', localized({ en: 'The migration receipt does not match the project location. Keep the directories and check data-dir.json.', zh: '迁移回执与工程位置不符，请保留目录并检查 data-dir.json。' }));
  return true;
}
async function cleanSource(plan: StorageRelocation, entries: CopyEntry[]): Promise<void> {
  const source = await canonical(plan.source);
  const destination = await canonical(plan.destination);
  const moving = !same(source, destination);
  const media = await canonical(plan.destinationMedia);
  const roots = await Promise.all([source, plan.sourceMedia, ...(plan.sourceMediaRoots ?? [])].map(canonical));
  const retainedTrees = [destination, media];
  const directories = new Set<string>();
  const skipped: string[] = [];
  for (const entry of entries) {
    if (same(entry.source, entry.destination)) continue;
    if (retainedTrees.some(tree => contains(tree, entry.source))) continue;
    try {
      await unlink(entry.source);
    } catch {
      skipped.push(entry.source);
      continue;
    }
    if (moving && entry.database) {
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = entry.source + suffix;
        if (!retainedTrees.some(tree => contains(tree, sidecar))) {
          await unlink(sidecar).catch(() => undefined);
        }
      }
    }
    for (let dir = dirname(entry.source); roots.some(root => contains(root, dir)); dir = dirname(dir)) {
      if (dir === dirname(dir)) break;
      directories.add(dir);
    }
  }
  for (const dir of [...directories].sort((a, b) => b.length - a.length)) {
    if (!retainedTrees.some(tree => same(dir, tree) || contains(dir, tree)) && (moving || !same(dir, source))) {
      await rmdir(dir).catch(() => undefined);
    }
  }
  if (skipped.length) {
    console.warn(`[storage-relocation] skipped ${skipped.length} locked source file(s) during post-migration cleanup`);
  }
}

/** Called while holding the desktop single-instance lock, before importing any store modules. */
export async function runPendingStorageRelocation(configPath: string, home = homedir()): Promise<boolean> {
  let plan = await readPendingRelocation(home);
  if (!plan || plan.state === 'failed') return false;
  if (same(configPath, join(plan.source, 'electron-user-data', '.env.local'))) {
    configPath = join(plan.destination, 'electron-user-data', '.env.local');
  }
  let cleanup: CopyEntry[] | undefined;
  const databaseLocks: DatabaseSync[] = [];
  try {
    if (await hasCommitReceipt(plan, home)) {
      await unlink(pendingPath(home)).catch(() => undefined);
      return true;
    }
    if (plan.state === 'committing') {
      throw new StorageError('STORAGE_RELOCATION_RECOVERY_REQUIRED', localized({ en: 'Migration was interrupted before switching locations. Original media settings restored. Cancel the migration and check the destination before scheduling it again.', zh: '上次迁移在切换位置前中断，已恢复原媒体设置。请取消任务并检查目标目录后重新安排迁移。' }));
    }
    // A crash after the final pointer commit must not replay the migration over newer data.
    const current = readDataDirPointerRecord(home)?.dataDir ?? null;
    if (current !== plan.previousDataDir) {
      throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: 'Migration stopped because another operation changed the project location.', zh: '工程位置已被其他操作修改，已停止迁移。' }));
    }
    const entries = await copyEntries(plan);
    await checkSpace(entries);
    const fingerprints = new Map<string, string>();
    for (const entry of entries) if (entry.database) {
      const lock = new DatabaseSync(entry.source);
      try { lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE'); }
      catch (error) { try { lock.close(); } catch { /* preserve the lock error */ } throw new StorageError('STORAGE_RELOCATION_BUSY', localized({ en: 'Another process is writing to the project library. Close any related CLI or service and retry the migration.', zh: '工程库仍被其他进程写入，请关闭相关 CLI 或服务后重试迁移。' }), { cause: error }); }
      databaseLocks.push(lock);
      fingerprints.set(entry.source, await databaseFingerprint(entry.source));
    }
    const staged: Array<{ temporary: string; entry: CopyEntry }> = [];
    // Restart recovery: only reuse files whose content matches the source. Never overwrite a conflict.
    for (const entry of entries) {
      const occupied = await entryStat(entry.destination);
      if (occupied) {
        if (!occupied.isFile() || occupied.isSymbolicLink() || entry.database || await digest(entry.source) !== await digest(entry.destination)) throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: `A different file exists at the destination: ${entry.destination}`, zh: `目标已有不同文件：${entry.destination}` }));
        continue;
      }
      const temporary = `${entry.destination}.${plan.id}.incoming`;
      const previous = await entryStat(temporary);
      if (previous && (!previous.isFile() || previous.isSymbolicLink())) throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: `The staging location is occupied: ${temporary}`, zh: `迁移暂存位置被占用：${temporary}` }));
      if (previous) await unlink(temporary);
      await mkdir(dirname(temporary), { recursive: true });
      if (entry.database) await databaseCopy(entry.source, temporary);
      else {
        await copyFile(entry.source, temporary, constants.COPYFILE_EXCL);
        if (await digest(entry.source) !== await digest(temporary)) throw new Error(localized({ en: `File verification failed: ${entry.source}`, zh: `文件校验失败：${entry.source}` }));
      }
      staged.push({ temporary, entry });
    }
    for (const [source, fingerprint] of fingerprints) {
      if (await databaseFingerprint(source) !== fingerprint) throw new Error(localized({ en: 'The project library changed during migration. Close other programs using it and try again.', zh: '工程库在迁移期间发生变化，请关闭其他使用工程库的程序后重试。' }));
    }
    // Individual files are atomically installed; the pointer is last.
    for (const { temporary, entry } of staged) {
      if (await entryStat(entry.destination)) throw new StorageError('STORAGE_RELOCATION_CONFLICT', localized({ en: `The destination became occupied during migration: ${entry.destination}`, zh: `目标在迁移期间被占用：${entry.destination}` }));
      // Both publication methods refuse an existing name atomically. Filesystems
      // without hard links need room for one additional copy during publication.
      try { await link(temporary, entry.destination); }
      catch (error) {
        if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        if (await availableStorageBytes(entry.destination) < entry.bytes + RESERVE_BYTES) {
          throw new StorageError('STORAGE_RELOCATION_LOW_SPACE', localized({ en: 'Insufficient disk space for the additional copy required by the destination file system. Migration stopped and the original projects were preserved.', zh: '目标文件系统需要额外复制空间，已停止迁移并保留原工程。' }));
        }
        await copyFile(temporary, entry.destination, constants.COPYFILE_EXCL);
      }
      await unlink(temporary);
    }
    const original = await configText(configPath);
    plan = { ...plan, state: 'committing', ...(plan.mediaSetting !== undefined
      ? { previousMediaLines: original.split(/\r?\n/).filter(line => /^\s*MEDIA_DIR\s*=/.test(line)) } : {}) };
    await atomicJson(pendingPath(home), plan);
    if (plan.mediaSetting !== undefined) await writeConfig(configPath,
      mergeEnvText(original.replaceAll('\r\n', '\n'), new Map([['MEDIA_DIR', plan.mediaSetting.replaceAll('\\', '/')]]))
        .replaceAll('\n', original.includes('\r\n') ? '\r\n' : '\n'));
    await writeDataDirPointer(plan.dataDir, home, plan.id);
    if (!await hasCommitReceipt(plan, home)) throw new StorageError('STORAGE_POINTER_INVALID', 'Missing migration receipt');
    if (plan.removeSource === true) cleanup = entries;
    // Pointer commit is authoritative; cleanup failure must not report a rolled-back migration.
    await unlink(pendingPath(home)).catch(() => undefined);
    return true;
  } catch (error) {
    // A malformed/unreadable pointer is indeterminate, never proof of rollback.
    // Validate it before touching either MEDIA_DIR or the durable recovery record.
    const committed = await hasCommitReceipt(plan, home);
    // Keep the durable committing record if rollback itself fails; bootstrap must not open a mixed profile.
    if (plan.state === 'committing' && !committed) {
      if ((readDataDirPointerRecord(home)?.dataDir ?? null) !== plan.previousDataDir) {
        throw new StorageError('STORAGE_RELOCATION_RECOVERY_REQUIRED', localized({ en: 'Could not confirm the original project location. The migration record and media settings were preserved. Check data-dir.json.', zh: '无法确认迁移前的工程位置，已保留切换记录和媒体设置。请检查 data-dir.json。' }), { cause: error });
      }
      await restoreMediaSetting(configPath, plan);
    }
    await atomicJson(pendingPath(home), { ...plan, state: 'failed', error: storageErrorCode(error) });
    throw error;
  } finally {
    // Cleanup must release every handle and must not replace a migration error
    // (or turn an authoritative pointer commit into an apparent rollback).
    for (const lock of databaseLocks) {
      try { lock.exec('ROLLBACK'); } catch { /* close still releases the transaction */ }
      try { lock.close(); } catch { /* continue releasing the remaining handles */ }
    }
    if (cleanup) await cleanSource(plan, cleanup).catch(() => undefined);
  }
}
export async function cancelStorageRelocation(home = homedir()): Promise<void> {
  if ((await readPendingRelocation(home))?.state === 'committing') throw new StorageError('STORAGE_RELOCATION_RECOVERY_REQUIRED', localized({ en: 'Migration is switching locations. Recover the migration first.', zh: '迁移正在切换位置，请先恢复任务。' }));
  await unlink(pendingPath(home)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
}
