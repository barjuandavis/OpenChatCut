import { setImmediate as nextTick } from 'node:timers/promises';
import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import { revisionOfInSlices } from '../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { timePerfSpan } from '../perf-store.ts';
import { rememberProjectRevision } from '../plugins/project-store-locked.ts';
import { sqliteProjectRowsStamp } from '../storage/sqlite-store.ts';
import {
  getStoredEntry,
  withSerializedProjectStore,
  type LockedProjectStore,
  type StoredEntryValue,
} from '../plugins/project-store.ts';
import {
  parseProjectEditOwnership,
  projectEditOwnershipKey,
  renewedProjectEditOwnership,
  validProjectEditOwnershipIdentity,
  type ProjectEditOwnerKind,
  type ProjectEditOwnershipClaim,
} from './project-edit-ownership-codec.ts';
export {
  projectEditOwnershipKey,
  projectEditOwnershipMatches,
  renewedProjectEditOwnership,
} from './project-edit-ownership-codec.ts';
export type { ProjectEditOwnerKind, ProjectEditOwnershipClaim } from './project-edit-ownership-codec.ts';


export type BrowserOwnershipClaimResult =
  | { status: 'claimed'; claim: ProjectEditOwnershipClaim }
  | { status: 'stale'; currentRevision?: string }
  | { status: 'blocked' };

export type OfflineOwnershipClaimResult =
  | { status: 'claimed'; claim: ProjectEditOwnershipClaim; doc: ProjectDoc; revision: string }
  | { status: 'busy'; ownerKind?: ProjectEditOwnerKind; remainingLeaseMs?: number }
  | { status: 'missing' | 'blocked' };

export interface ProjectEditLockStatus {
  projectId: string;
  locked: boolean;
  ownerKind: ProjectEditOwnerKind | null;
  ownerId: string | null;
  remainingLeaseMs: number;
  remainingLeaseSeconds: number;
  leaseExpiresAt: number | null;
  recoveryGuidance: string;
}

export type OwnershipRenewResult =
  /** A browser holds its own document, so only an offline owner is sure to get it. */
  | { status: 'renewed'; claim: ProjectEditOwnershipClaim; doc?: ProjectDoc }
  | { status: 'stale' | 'blocked' };


function normalizedProject(value: unknown): ProjectDoc | null {
  return runProjectMigrations(value)?.doc ?? null;
}


function ownershipCompatibility(entry: StoredEntryValue, projectId: string): 'absent' | 'current' | 'blocked' {
  if (!entry.found) return 'absent';
  return parseProjectEditOwnership(entry.value, projectId) ? 'current' : 'blocked';
}


async function storedProject(
  store: LockedProjectStore,
  projectId: string,
): Promise<{ doc: ProjectDoc; revision: string } | null> {
  const key = `project:${projectId}`;
  const stamp = sqliteProjectRowsStamp();
  const entry = await store.readEntry(key);
  // In the desktop app this is Electron's main process, so yield between the heavy steps.
  await nextTick();
  const doc = entry.found ? normalizedProject(entry.value) : null;
  if (!doc) return null;
  const revision = await revisionOfInSlices(doc, nextTick);
  rememberProjectRevision(key, stamp, revision);
  return { doc, revision };
}

export async function claimBrowserProjectOwnership(
  projectId: string,
  ownerId: string,
  expectedRevision: string,
  _allowExistingBrowserOwner = false,
): Promise<BrowserOwnershipClaimResult> {
  if (!validProjectEditOwnershipIdentity(projectId, ownerId) || !expectedRevision) {
    return { status: 'blocked' };
  }
  return withSerializedProjectStore(async (store) => {
    const project = await storedProject(store, projectId);
    if (!project || project.revision !== expectedRevision) {
      return { status: 'stale', currentRevision: project?.revision };
    }
    const entry = await store.readEntry(projectEditOwnershipKey(projectId));
    const compatibility = ownershipCompatibility(entry, projectId);
    if (compatibility === 'blocked') return { status: 'blocked' };
    const current = compatibility === 'current' ? parseProjectEditOwnership(entry.value, projectId)! : null;
    const sameOwner = current?.ownerKind === 'browser'
      && current.ownerId === ownerId
      && current.leaseExpiresAt > Date.now();
    // A browser window that already owns this project (the same ownerId, still a
    // live lease) may re-claim it even without its in-memory capability. In
    // normal single-window use the bridge occasionally tears down and reconnects
    // with the same editor id but no capability; blocking that re-claim produced
    // a spurious 409 that flashed "close the other window" during routine use.
    // Genuine anti-spoof is enforced at the registration-route capability layer
    // (broker capabilityMatches / the route's renewing check), so this claim
    // gate only needs to fence cross-layer writes, not same-owner recovery.
    // A genuinely DIFFERENT browser window that holds the expected revision also
    // takes over from a previously registered browser window. Single-window
    // desktop users never open the same project in two windows, so there is no
    // cross-browser exclusivity to enforce. We still refuse to steal from a live
    // OFFLINE writer (external MCP / a serialized offline commit) or an
    // epoch-pinned owner, so the browser cannot clobber a non-browser write in
    // flight. Lost-update protection additionally holds via the CAS revision
    // match in createProjectDocumentStoreOperation.
    if (current && current.leaseExpiresAt > Date.now() && current.ownerKind !== 'browser') {
      return { status: 'blocked' };
    }
    if (current && current.epoch === Number.MAX_SAFE_INTEGER) return { status: 'blocked' };
    const claim: ProjectEditOwnershipClaim = {
      projectId,
      ownerKind: 'browser',
      ownerId,
      epoch: sameOwner ? current.epoch : (current?.epoch ?? 0) + 1,
      baseRevision: expectedRevision,
    };
    await store.writeEntry(projectEditOwnershipKey(projectId), renewedProjectEditOwnership(claim, expectedRevision));
    return { status: 'claimed', claim };
  });
}

export async function claimOfflineProjectOwnership(
  projectId: string,
  ownerId: string,
): Promise<OfflineOwnershipClaimResult> {
  if (!validProjectEditOwnershipIdentity(projectId, ownerId)) {
    return { status: 'blocked' };
  }
  return withSerializedProjectStore(async (store) => {
    const project = await storedProject(store, projectId);
    if (!project) return { status: 'missing' };
    const entry = await store.readEntry(projectEditOwnershipKey(projectId));
    const compatibility = ownershipCompatibility(entry, projectId);
    if (compatibility === 'blocked') return { status: 'blocked' };
    const current = compatibility === 'current' ? parseProjectEditOwnership(entry.value, projectId)! : null;
    const now = Date.now();
    if (current && current.leaseExpiresAt > now) {
      return {
        status: 'busy',
        ownerKind: current.ownerKind,
        remainingLeaseMs: current.leaseExpiresAt - now,
      };
    }
    if (current?.epoch === Number.MAX_SAFE_INTEGER) return { status: 'blocked' };
    const claim: ProjectEditOwnershipClaim = {
      projectId,
      ownerKind: 'offline',
      ownerId,
      epoch: (current?.epoch ?? 0) + 1,
      baseRevision: project.revision,
    };
    await store.writeEntry(projectEditOwnershipKey(projectId), renewedProjectEditOwnership(claim, project.revision));
    return { status: 'claimed', claim, ...project };
  });
}

export async function renewProjectEditOwnership(
  claim: ProjectEditOwnershipClaim,
  _baseRevision = claim.baseRevision,
): Promise<OwnershipRenewResult> {
  // Timed here because the profiler skips the long polls that renew an idle editor's lease.
  return timePerfSpan({ cat: 'project-store', op: 'ownership-renew' }, () => withSerializedProjectStore(async (store) => {
    const ownership = await store.readEntry(projectEditOwnershipKey(claim.projectId));
    if (ownershipCompatibility(ownership, claim.projectId) === 'blocked') return { status: 'blocked' };
    const current = parseProjectEditOwnership(ownership.value, claim.projectId);
    if (!current
      || current.ownerKind !== claim.ownerKind
      || current.ownerId !== claim.ownerId
      || current.epoch !== claim.epoch
      || current.leaseExpiresAt <= Date.now()) return { status: 'stale' };
    // An idle editor renews every few seconds: reading and hashing its whole project each time
    // held the main process for over 100 ms.
    const revision = claim.ownerKind === 'browser'
      ? store.knownProjectRevision(`project:${claim.projectId}`) : undefined;
    const project = revision ? { revision, doc: undefined } : await storedProject(store, claim.projectId);
    if (!project || current.baseRevision !== project.revision) return { status: 'stale' };
    const renewed = { ...claim, baseRevision: project.revision };
    await store.writeEntry(
      projectEditOwnershipKey(claim.projectId),
      renewedProjectEditOwnership(renewed, project.revision),
    );
    return { status: 'renewed', claim: renewed, doc: project.doc };
  }));
}

export async function releaseProjectEditOwnership(claim: ProjectEditOwnershipClaim): Promise<void> {
  await withSerializedProjectStore(async (store) => {
    const key = projectEditOwnershipKey(claim.projectId);
    const entry = await store.readEntry(key);
    const current = parseProjectEditOwnership(entry.value, claim.projectId);
    if (!current
      || current.ownerKind !== claim.ownerKind
      || current.ownerId !== claim.ownerId
      || current.epoch !== claim.epoch) return;
    await store.writeEntry(key, {
      ...renewedProjectEditOwnership(current, current.baseRevision),
      leaseExpiresAt: 0,
    });
  });
}

export async function inspectProjectEditOwnership(
  projectId: string,
  now = Date.now(),
): Promise<ProjectEditLockStatus> {
  const entry = await getStoredEntry(projectEditOwnershipKey(projectId));
  const current = entry.found ? parseProjectEditOwnership(entry.value, projectId) : null;
  if (current && current.leaseExpiresAt > now) {
    const remainingLeaseMs = current.leaseExpiresAt - now;
    const recoveryGuidance = current.ownerKind === 'browser'
      ? 'Project is actively edited in a browser window. Target the project to use the browser binding, or close the browser tab before offline editing.'
      : 'Project holds an active offline edit lease. Same-client reconnects reclaim idle leases on target_project; call untarget_project from the owning session or list_edit_sessions / recover_edit_session to inspect checkpoints.';
    return {
      projectId,
      locked: true,
      ownerKind: current.ownerKind,
      ownerId: current.ownerId,
      remainingLeaseMs,
      remainingLeaseSeconds: Math.ceil(remainingLeaseMs / 1000),
      leaseExpiresAt: current.leaseExpiresAt,
      recoveryGuidance,
    };
  }
  return {
    projectId,
    locked: false,
    ownerKind: null,
    ownerId: null,
    remainingLeaseMs: 0,
    remainingLeaseSeconds: 0,
    leaseExpiresAt: null,
    recoveryGuidance: 'Project is unlocked and ready to target.',
  };
}
