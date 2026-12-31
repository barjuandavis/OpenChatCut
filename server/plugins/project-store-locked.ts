import { setImmediate as nextTick } from 'node:timers/promises';
import {
  isProjectStoreKey,
  projectIdFromProjectStoreKey,
} from '../../shared/project-store-validation.ts';
import { indexStoreKey } from '../storage/fulltext-search.ts';
import {
  sqliteDeleteEntry, sqliteProjectRowsStamp, sqliteReadEntry, sqliteWriteAll,
} from '../storage/sqlite-store.ts';
import { mergeAgentSidecar } from './project-store-entries.ts';

export interface StoredEntryValue {
  found: boolean;
  value?: unknown;
}

export interface LockedProjectStore {
  readEntry: (key: string) => Promise<StoredEntryValue>;
  writeEntry: (key: string, value: unknown) => Promise<void>;
  writeAgentRuntimeExact: (key: string, value: unknown) => Promise<void>;
  /** Revision of the stored, readable project document when no write can have changed it since. */
  knownProjectRevision: (key: string) => string | undefined;
  /** Commit a project document, with the ownership rows that go with it, in one transaction. */
  writeProject: (
    key: string, doc: unknown, revision: string, ownership?: Record<string, unknown>,
  ) => Promise<void>;
  removeEntry: (key: string) => Promise<void>;
}

const projectRevisions = new Map<string, { stamp: string; revision: string }>();

/** `stamp` is sqliteProjectRowsStamp() from before the row was read. */
export function rememberProjectRevision(key: string, stamp: string, revision: string): void {
  projectRevisions.set(key, { stamp, revision });
}

function knownProjectRevision(key: string): string | undefined {
  const known = projectRevisions.get(key);
  return known?.stamp === sqliteProjectRowsStamp() ? known.revision : undefined;
}

interface ProjectStoreEntryAdapterOptions {
  writeStoredEntry: (key: string, value: unknown) => Promise<void>;
}

export interface ProjectStoreEntryAdapter {
  createLockedProjectStore: (deletedIds: ReadonlySet<string>) => LockedProjectStore;
}

export function createProjectStoreEntryAdapter(
  options: ProjectStoreEntryAdapterOptions,
): ProjectStoreEntryAdapter {
  function validateLockedEntryKey(key: string): string | undefined {
    if (!isProjectStoreKey(key)) throw new Error('invalid project store entry key');
    return projectIdFromProjectStoreKey(key);
  }

  function assertProjectNotDeleted(
    projectId: string | undefined,
    deletedIds: ReadonlySet<string>,
  ): void {
    if (projectId && deletedIds.has(projectId)) throw new Error('project was deleted');
  }

  async function readLockedEntry(
    key: string,
    deletedIds: ReadonlySet<string>,
  ): Promise<StoredEntryValue> {
    const projectId = validateLockedEntryKey(key);
    return projectId && deletedIds.has(projectId) ? { found: false } : sqliteReadEntry(key);
  }

  async function writeLockedEntry(
    key: string,
    value: unknown,
    deletedIds: ReadonlySet<string>,
  ): Promise<void> {
    assertProjectNotDeleted(validateLockedEntryKey(key), deletedIds);
    if (key.startsWith('agent-runtime:') || key.startsWith('agent-session-runtime:')
      || key.startsWith('agent-artifact:') || key.startsWith('agent-session-artifact:')) {
      const current = await sqliteReadEntry(key);
      const sidecar = mergeAgentSidecar(key, current.value, value, current.found);
      if (sidecar.accepted) await options.writeStoredEntry(key, sidecar.value);
      return;
    }
    await options.writeStoredEntry(key, value);
  }

  async function writeAgentRuntimeExactLocked(
    key: string,
    value: unknown,
    deletedIds: ReadonlySet<string>,
  ): Promise<void> {
    const projectId = validateLockedEntryKey(key);
    if (!key.startsWith('agent-runtime:') && !key.startsWith('agent-session-runtime:')) {
      throw new Error('exact write is limited to agent runtime');
    }
    assertProjectNotDeleted(projectId, deletedIds);
    await options.writeStoredEntry(key, value);
  }

  async function writeProjectLocked(
    key: string,
    doc: unknown,
    revision: string,
    ownership: Record<string, unknown>,
    deletedIds: ReadonlySet<string>,
  ): Promise<void> {
    for (const name of [key, ...Object.keys(ownership)]) {
      const projectId = validateLockedEntryKey(name);
      if (!name.startsWith(name === key ? 'project:' : 'project-edit-ownership:')) {
        throw new Error('project write is limited to a document and its ownership');
      }
      assertProjectNotDeleted(projectId, deletedIds);
    }
    rememberProjectRevision(key, await sqliteWriteAll({ [key]: doc, ...ownership }), revision);
    await nextTick();
    indexStoreKey(key, doc);
  }

  function createLockedProjectStore(deletedIds: ReadonlySet<string>): LockedProjectStore {
    return {
      readEntry: (key) => readLockedEntry(key, deletedIds),
      writeEntry: (key, value) => writeLockedEntry(key, value, deletedIds),
      writeAgentRuntimeExact: (key, value) => writeAgentRuntimeExactLocked(key, value, deletedIds),
      knownProjectRevision,
      writeProject: (key, doc, revision, ownership = {}) => (
        writeProjectLocked(key, doc, revision, ownership, deletedIds)
      ),
      removeEntry: async (key) => {
        validateLockedEntryKey(key);
        await sqliteDeleteEntry(key);
      },
    };
  }

  return { createLockedProjectStore };
}
