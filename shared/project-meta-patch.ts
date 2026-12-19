export function projectMetaPatch(args: Record<string, unknown>) {
  const patch: { name?: string; description?: string | null } = {};
  if (typeof args.json === 'string' && args.json.trim()) {
    try {
      const parsed: unknown = JSON.parse(args.json);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { error: 'json must be valid JSON object' };
      }
      const record = parsed as Record<string, unknown>;
      if (typeof record.name === 'string') patch.name = record.name;
      if (record.description === null) patch.description = null;
      else if (typeof record.description === 'string') patch.description = record.description;
    } catch {
      return { error: 'json must be valid JSON object' };
    }
  }
  if (typeof args.name === 'string') patch.name = args.name;
  if (typeof args.description === 'string' || args.description === null) patch.description = args.description;
  if (patch.name !== undefined) {
    patch.name = patch.name.trim();
    if (!patch.name) return { error: 'name cannot be blank' };
  }
  if (!patch.name && patch.description === undefined) {
    return { error: 'update requires name or description, directly or in json' };
  }
  return patch;
}
