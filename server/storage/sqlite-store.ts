// SQLite-backed project-store lifecycle and primitives.
//
// Initialization imports legacy data atomically before any database access.
// SQLite is the sole persistent backend; original JSON files remain backups.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { projectIdFromProjectStoreKey } from '../../shared/project-store-validation.ts';
import { decodeStoredKvValue as decode, encodeStoredKvValue as encode } from '../../shared/project-storage-codec.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import {
  RECEIPT_PHASE,
  ensureJsonImported,
  readAuthoritativeImportReceipt,
} from './sqlite-migration.ts';

export interface StoredEntryValue {
  found: boolean;
  value?: unknown;
}

let database: DatabaseSync | null = null;
let databaseHadKvTableAtOpen = false;
let initialization: Promise<void> | undefined;
let ready = false;

export function storePath(): string {
  const profile = runtimeProfile();
  // Keep the database outside the read-only legacy backup directory.
  return join(profile.rootDir, 'project-store-v1.sqlite3');
}

function openDatabase(): DatabaseSync {
  if (database) return database;
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const existingKvTable = db.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'
    `).get() as { name?: string } | undefined;
    databaseHadKvTableAtOpen = existingKvTable?.name === 'kv';
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
    database = db;
    return db;
  } catch (error) {
    try { db.close(); } catch { /* preserve the initialization error */ }
    throw error;
  }
}

/** Readiness only: never opens a database or selects a different backend. */
export function sqliteStoreReady(): boolean {
  return ready;
}

/** All callers share one startup import; failure blocks every storage operation. */
export function initializeSqliteProjectStore(): Promise<void> {
  initialization ??= Promise.resolve().then(() => {
    const db = openDatabase();
    ensureJsonImported(db, runtimeProfile(), databaseHadKvTableAtOpen);
    const receipt = readAuthoritativeImportReceipt(db);
    if (!receipt || receipt.phase !== RECEIPT_PHASE) {
      throw new Error('SQLite initialization completed without an authoritative receipt');
    }
    ready = true;
  }).catch((error: unknown) => {
    ready = false;
    initialization = undefined;
    throw error;
  });
  return initialization;
}

function requireDatabase(): DatabaseSync {
  if (!ready || !database) throw new Error('SQLite project store is not initialized');
  return database;
}

/**
 * Connections the store owns besides its main one. fulltext-search.ts and
 * semantic-vectors.ts each hold a second long-lived DatabaseSync on the same
 * file, and Windows refuses to delete a file while a handle is open: a verifier
 * that closed only the main connection still failed its temp-library cleanup
 * with EPERM after the assertions had passed. Those modules register their own
 * closer at import time (importing them from here would be a cycle).
 */
const connectionClosers = new Set<() => void>();

export function registerSqliteStoreConnectionCloser(closer: () => void): void {
  connectionClosers.add(closer);
}

/** Desktop shutdown: release search/vector handles before the main WAL connection. */
export function closeSqliteProjectStore(): void {
  ready = false;
  projectRowChanges += 1; // The next database is not this one.
  const errors: unknown[] = [];
  for (const close of connectionClosers) {
    try { close(); } catch (error) { errors.push(error); }
  }
  try {
    database?.close();
    database = null;
    databaseHadKvTableAtOpen = false;
  } catch (error) { errors.push(error); } // retain the handle so shutdown can retry
  initialization = undefined;
  ready = false;
  if (errors.length) throw new AggregateError(errors, 'Unable to close all SQLite project-store connections');
}

export const resetSqliteStoreForTests = closeSqliteProjectStore;

const AUTO_COMPACT_MIN_RAW_BYTES = 1_000_000;

/** Counts this connection's changes to project rows. */
let projectRowChanges = 0;
const noteChange = (key: string): void => { if (key.startsWith('project:')) projectRowChanges += 1; };

/** While this stays equal, no project row has changed: `data_version` moves when any other
 * connection or process commits, the counter when this one writes. */
export function sqliteProjectRowsStamp(): string {
  const row = requireDatabase().prepare('PRAGMA data_version').get() as { data_version: number };
  return `${row.data_version}:${projectRowChanges}`;
}

function maybeCompactLegacyRow(db: DatabaseSync, key: string, raw: string, hydrated: unknown): void {
  if (raw.length < AUTO_COMPACT_MIN_RAW_BYTES) return;
  if (!/^(?:project|versions|external-proposal|export-recovery):/.test(key)) return;
  try {
    const compacted = encode(key, hydrated);
    if (compacted.length * 2 <= raw.length) {
      db.prepare('UPDATE kv SET v = ? WHERE k = ? AND v = ?')
        .run(compacted, key, raw);
    }
  } catch {
    // Best-effort self-healing; never fail a read on a read-only or busy database.
  }
}

export interface SQLiteImmediateStore {
  readEntry(key: string): StoredEntryValue;
  writeEntry(key: string, value: unknown): void;
  deleteEntry(key: string): void;
}

function immediateStore(db: DatabaseSync): SQLiteImmediateStore {
  const read = db.prepare('SELECT v FROM kv WHERE k = ?');
  const write = db.prepare(
    'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
  );
  const remove = db.prepare('DELETE FROM kv WHERE k = ?');
  return {
    readEntry: (key) => {
      const row = read.get(key) as { v: string } | undefined;
      return row ? { found: true, value: decode(key, row.v) } : { found: false };
    },
    writeEntry: (key, value) => { noteChange(key); write.run(key, encode(key, value)); },
    deleteEntry: (key) => { noteChange(key); remove.run(key); },
  };
}

/** Execute a synchronous read/validate/write state transition under SQLite's writer lock. */
export function sqliteImmediateTransaction<T>(work: (store: SQLiteImmediateStore) => T): T {
  const db = requireDatabase();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work(immediateStore(db));
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Full snapshot (equivalent of readDirectoryEntries). */
export async function sqliteReadAll(): Promise<Record<string, unknown>> {
  const db = requireDatabase();
  const rows = db.prepare('SELECT k, v FROM kv').all() as Array<{
    k: string;
    v: string;
  }>;
  const entries: Record<string, unknown> = {};
  for (const row of rows) {
    const value = decode(row.k, row.v);
    maybeCompactLegacyRow(db, row.k, row.v, value);
    entries[row.k] = value;
  }
  return entries;
}

/** Stored keys under a prefix, optionally only those of at least `minBytes`; reads no values. */
export function sqliteKeysByPrefix(prefix: string, minBytes = 0): string[] {
  const escaped = prefix.replace(/[\\%_]/g, '\\$&');
  const rows = requireDatabase()
    .prepare("SELECT k FROM kv WHERE k LIKE ? ESCAPE '\\' AND octet_length(v) >= ?")
    .all(`${escaped}%`, minBytes) as Array<{ k: string }>;
  return rows.map((row) => row.k);
}

/** Prefix-filtered snapshot without reading or parsing unrelated rows. The project filter parses
 * each candidate, matching or not, so the event loop runs between rows. */
export async function sqliteReadByPrefix(prefix: string, projectId?: string): Promise<Record<string, unknown>> {
  const entries: Record<string, unknown> = {};
  for (const key of sqliteKeysByPrefix(prefix)) {
    await nextTick();
    if (projectId && !requireDatabase()
      .prepare("SELECT 1 FROM kv WHERE k = ? AND json_extract(v, '$.projectId') = ?").get(key, projectId)) continue;
    const entry = await sqliteReadEntry(key);
    if (entry.found) entries[key] = entry.value;
  }
  return entries;
}

/** List all stored keys without reading or parsing their JSON values. */
export async function sqliteReadKeys(): Promise<string[]> {
  const rows = requireDatabase().prepare('SELECT k FROM kv').all() as Array<{ k: string }>;
  return rows.map((row) => row.k);
}

/** Existence check without reading or parsing the JSON payload. */
export async function sqliteHasEntry(key: string): Promise<boolean> {
  const row = requireDatabase().prepare('SELECT 1 FROM kv WHERE k = ?').get(key);
  return row !== undefined;
}

/** Stored size in bytes, 0 when absent; SQLite answers from the row header. */
export function sqliteEntryBytes(key: string): number {
  const row = requireDatabase().prepare('SELECT octet_length(v) AS bytes FROM kv WHERE k = ?').get(key) as
    | { bytes: number }
    | undefined;
  return row?.bytes ?? 0;
}

/** Single key read (equivalent of readEntryFile). */
export async function sqliteReadEntry(key: string): Promise<StoredEntryValue> {
  const db = requireDatabase();
  const row = db.prepare('SELECT v FROM kv WHERE k = ?').get(key) as
    | { v: string }
    | undefined;
  if (!row) return { found: false };
  const value = decode(key, row.v);
  maybeCompactLegacyRow(db, key, row.v, value);
  return { found: true, value };
}

/**
 * The raw JSON text of each element of a stored array, one at a time; nothing when the row
 * is absent or not an array. SQLite slices the row, so a huge one is never parsed whole here.
 * The cursor has its own connection: one left open on the main connection between event-loop
 * turns would pin a stale snapshot there and make its writes fail as busy.
 */
export function* sqliteArrayElements(key: string): Generator<string> {
  requireDatabase();
  const reader = new DatabaseSync(storePath(), { readOnly: true });
  try {
    const rows = reader.prepare(`
      SELECT CASE WHEN e.type IN ('true', 'false') THEN e.type
        WHEN e.type IN ('object', 'array') THEN e.value
        ELSE json_quote(e.value) END AS v
      FROM kv, json_each(kv.v) e WHERE kv.k = ? AND substr(kv.v, 1, 1) = '['
    `).iterate(key) as Iterable<{ v: string }>;
    for (const row of rows) yield row.v;
  } finally {
    reader.close();
  }
}

/** The fields a version summary needs; SQLite reads them without the document reaching JS. */
export interface StoredVersionHeader {
  id: unknown;
  name: unknown;
  createdAt: unknown;
  automatic: unknown;
  version: unknown;
  activeTimelineId: unknown;
  timelines: number | null;
  /** Set when the document is a bare timeline, the format before projects had several. */
  bare: { id: unknown; fps: unknown } | null;
}

/** Header of the snapshot stored under `key`, or of one given as JSON text; undefined when absent. */
export function sqliteVersionHeader(source: { key: string } | { json: string }): StoredVersionHeader | undefined {
  const [from, param] = 'key' in source ? ['kv WHERE k = ?', source.key] : ['(SELECT ? AS v)', source.json];
  const row = requireDatabase().prepare(`
    SELECT json_extract(v, '$.id', '$.name', '$.createdAt', '$.automatic',
        '$.doc.version', '$.doc.activeTimelineId', '$.doc.id', '$.doc.fps') AS fields,
      json_array_length(v, '$.doc.timelines') AS timelines,
      json_type(v, '$.doc.items') = 'array' AS bare
    FROM ${from}
  `).get(param) as { fields: string; timelines: number | null; bare: number | null } | undefined;
  if (!row) return undefined;
  const [id, name, createdAt, automatic, version, activeTimelineId, timelineId, fps] = JSON.parse(row.fields) as unknown[];
  return {
    id, name, createdAt, automatic, version, activeTimelineId,
    timelines: row.timelines, bare: row.bare ? { id: timelineId, fps } : null,
  };
}

/** Stored JSON text of every project document and version snapshot, all from one snapshot of the
 * database: a legacy array split meanwhile is seen either whole or as its rows, never as neither.
 * Its own connection, for the same reason as sqliteArrayElements. */
export function* sqliteRawDocumentRows(): Generator<{ k: string; v: string }> {
  requireDatabase();
  const reader = new DatabaseSync(storePath(), { readOnly: true });
  try {
    yield* reader.prepare(`
      SELECT k, v FROM kv
      WHERE substr(k, 1, instr(k, ':')) IN ('project:', 'version:', 'versions:')
        AND instr(v, '/media/uploads/') > 0
    `).iterate() as Iterable<{ k: string; v: string }>;
  } finally {
    reader.close();
  }
}

/** Stored JSON text of one key, unparsed. */
export function sqliteReadEntryJson(key: string): string | undefined {
  const row = requireDatabase().prepare('SELECT v FROM kv WHERE k = ?').get(key) as { v: string } | undefined;
  return row?.v;
}

/** Single key write (equivalent of writeStoredEntry). `json` spares encoding a value that arrived encoded. */
export async function sqliteWriteEntry(key: string, value: unknown, json = encode(key, value)): Promise<void> {
  noteChange(key);
  requireDatabase()
    .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(key, json);
}

/** Full replace in one transaction (equivalent of writeEntries). Resolves to the project rows'
 * stamp as of this commit. */
export async function sqliteWriteAll(entries: Record<string, unknown>): Promise<string> {
  const db = requireDatabase();
  const stmt = db.prepare(
    'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
  );
  db.exec('BEGIN');
  try {
    for (const [key, value] of Object.entries(entries)) {
      noteChange(key);
      stmt.run(key, encode(key, value));
    }
    const stamp = sqliteProjectRowsStamp(); // Under the write lock: nobody else's commit is missed.
    db.exec('COMMIT');
    return stamp;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Single key delete (equivalent of durableRemove(entryPath)). */
export async function sqliteDeleteEntry(key: string): Promise<void> {
  noteChange(key);
  requireDatabase().prepare('DELETE FROM kv WHERE k = ?').run(key);
}

/** Remove every key whose parsed owning project id matches exactly. */
export async function sqliteDeleteProjectEntries(projectId: string): Promise<void> {
  noteChange(`project:${projectId}`);
  const db = requireDatabase();
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db.prepare('SELECT k FROM kv').all() as Array<{ k: string }>;
    const remove = db.prepare('DELETE FROM kv WHERE k = ?');
    for (const row of rows) {
      if (projectIdFromProjectStoreKey(row.k) === projectId) remove.run(row.k);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
