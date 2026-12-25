// One KV row per version snapshot: `version:<projectId>:<createdAt>-<a|m>-<id>`.
// The key carries everything retention and ordering need, so a key listing is
// the index and saving a snapshot never reads or rewrites its siblings.
// `versions:<projectId>` is the older single-row array; see versionStore.ts.
export const MAX_AUTOMATIC_VERSIONS = 30;

const VERSION_ROW_KEY = /^version:(.+):(\d{1,16})-([am])-([a-zA-Z0-9_-]{1,100})$/;

export interface VersionRow {
  key: string;
  projectId: string;
  id: string;
  createdAt: number;
  automatic: boolean;
}

export function parseVersionRowKey(key: string): VersionRow | null {
  const match = VERSION_ROW_KEY.exec(key);
  return match && {
    key, projectId: match[1]!, createdAt: Number(match[2]), automatic: match[3] === 'a', id: match[4]!,
  };
}

/** Null when the entry's id or timestamp cannot be represented in a key. */
export function versionRowKey(
  projectId: string,
  entry: { id: string; createdAt: number; automatic?: boolean },
): string | null {
  const key = `version:${projectId}:${entry.createdAt}-${entry.automatic ? 'a' : 'm'}-${entry.id}`;
  return VERSION_ROW_KEY.test(key) ? key : null;
}

/** The project's snapshot rows, latest first. */
export function versionRows(keys: Iterable<string>, projectId: string): VersionRow[] {
  return [...keys]
    .map(parseVersionRowKey)
    .filter((row): row is VersionRow => row?.projectId === projectId)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Always later than the newest row (`rows` latest first), so a same-millisecond
 * save or a clock set backwards cannot make retention expire the new snapshot. */
export function nextVersionTime(rows: readonly VersionRow[], now: number): number {
  return Math.max(now, (rows[0]?.createdAt ?? 0) + 1);
}

/** Automatic rows beyond the retention limit; `rows` must be latest first. */
export function expiredVersionRows(rows: readonly VersionRow[]): VersionRow[] {
  return rows.filter((row) => row.automatic).slice(MAX_AUTOMATIC_VERSIONS);
}
