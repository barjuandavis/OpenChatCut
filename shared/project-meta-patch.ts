export function projectMetaPatch(args: Record<string, unknown>) {
  const patch: { name?: string; description?: string | null } = {};
  if (typeof args.json === 'string' && args.json.trim()) {
    try {
      const parsed = JSON.parse(args.json) as Record<string, unknown>;
      if (typeof parsed.name === 'string') patch.name = parsed.name;
      if (parsed.description === null) patch.description = null;
      else if (typeof parsed.description === 'string') patch.description = parsed.description;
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
