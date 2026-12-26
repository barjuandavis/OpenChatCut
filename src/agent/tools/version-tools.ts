export { VERSION_TOOL_SCHEMAS, VERSION_TOOL_NAMES } from './schemas/version-tools';
import type { AgentContext } from '../context';
import {
  deleteVersion,
  getVersion,
  listVersionSummaries,
  saveVersion,
  summarizeVersion,
  type VersionSummary,
} from '../../persist/versionStore';

type Args = Record<string, unknown>;

function findVersion(versions: VersionSummary[], ref: string): VersionSummary | null {
  const q = ref.trim();
  if (!q) return null;
  const exact = versions.find((v) => v.id === q);
  if (exact) return exact;
  const hits = versions.filter((v) => v.id.startsWith(q) || v.name === q);
  return hits.length === 1 ? hits[0]! : null;
}

export async function execVersionTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  if (name !== 'manage_versions') return { error: `unknown tool ${name}` };
  const projectId = ctx.getProjectId?.();
  if (!projectId) return { error: 'manage_versions requires an open persisted project id' };

  const action = String(args.action ?? '');
  switch (action) {
    case 'list': {
      const versions = await listVersionSummaries(projectId);
      return {
        ok: true,
        count: versions.length,
        versions,
        note: 'Use versionId from this list with restore or delete. Full project bodies are not listed.',
      };
    }
    case 'save': {
      const name = String(args.name ?? '').trim();
      if (!name) return { error: 'save requires name (checkpoint label)' };
      const version = await saveVersion(projectId, name, ctx.getDoc());
      return { ok: true, saved: summarizeVersion(version) };
    }
    case 'restore': {
      const ref = String(args.versionId ?? '').trim();
      if (!ref) return { error: 'restore requires versionId from list' };
      const versions = await listVersionSummaries(projectId);
      const version = findVersion(versions, ref);
      if (!version) {
        const ambiguous = versions.filter((v) => v.id.startsWith(ref) || v.name === ref);
        if (ambiguous.length > 1) {
          return { error: `ambiguous versionId ${ref}`, candidates: ambiguous.slice(0, 6) };
        }
        return { error: `version not found: ${ref}`, available: versions.slice(0, 12) };
      }
      if (args.confirm !== true) {
        return {
          needsConfirm: true,
          version,
          note: 'Restoring replaces the entire open project with this snapshot. Resend with confirm:true to apply.',
        };
      }
      const snapshot = await getVersion(projectId, version.id);
      if (!snapshot) return { error: `version could not be read: ${version.id}` };
      const before = ctx.getDoc();
      ctx.commands.applyDoc(snapshot.doc);
      return {
        ok: true,
        restored: version,
        note: before.activeTimelineId !== snapshot.doc.activeTimelineId
          ? 'Active timeline switched to the snapshot\'s active sequence.'
          : 'Project document replaced with the named version.',
      };
    }
    case 'delete': {
      const ref = String(args.versionId ?? '').trim();
      if (!ref) return { error: 'delete requires versionId from list' };
      const versions = await listVersionSummaries(projectId);
      const version = findVersion(versions, ref);
      if (!version) return { error: `version not found: ${ref}` };
      await deleteVersion(projectId, version.id);
      return { ok: true, deleted: version };
    }
    default:
      return { error: `unknown action ${action}; use list/save/restore/delete` };
  }
}
