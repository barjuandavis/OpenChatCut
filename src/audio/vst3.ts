import type { AudioRenderReceipt } from './normalizeAudio';

type Host = NonNullable<Window['openChatCutDesktop']>;
export type Vst3Effect = Awaited<ReturnType<Host['listVst3Effects']>>[number];
export type { AudioRenderReceipt };

export interface Vst3ScanState {
  effects: Vst3Effect[];
  selected: string;
  values: Record<string, number>;
}

/** Merge a completed VST3 scan without clobbering an active selection or in-flight apply. */
export function reconcileVst3Scan(
  current: Vst3ScanState,
  scanned: Vst3Effect[],
  applying: boolean,
): Vst3ScanState {
  if (current.selected && scanned.some((entry) => entry.id === current.selected)) {
    return { effects: scanned, selected: current.selected, values: current.values };
  }
  if (applying && current.selected) {
    const active = current.effects.find((entry) => entry.id === current.selected);
    return {
      effects: active ? [active, ...scanned] : scanned,
      selected: current.selected,
      values: current.values,
    };
  }
  return { effects: scanned, selected: scanned[0]?.id ?? '', values: {} };
}

export async function renderVst3(
  host: Host,
  src: string,
  id: string,
  params: Record<string, number>,
): Promise<AudioRenderReceipt> {
  const input = await fetch('/api/vst3-input', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ src }),
  });
  if (!input.ok) throw new Error((await input.json()).error ?? 'Could not read the source media.');
  const wav = await host.processVst3Effect(id, new Uint8Array(await input.arrayBuffer()), params);
  const response = await fetch('/upload?name=vst3.wav&ifAbsent=1', {
    method: 'PUT', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(wav),
  });
  if (!response.ok) throw new Error('Could not save the processed audio.');
  const body = await response.json() as { path?: unknown; created?: unknown; rollbackToken?: unknown };
  if (typeof body.path !== 'string' || !body.path.startsWith('/media/uploads/')) throw new Error('Missing processed audio.');
  const rollbackToken = typeof body.rollbackToken === 'string' && body.rollbackToken ? body.rollbackToken : undefined;
  const created = typeof body.created === 'boolean' ? body.created : undefined;
  return {
    src: body.path,
    ...(rollbackToken ? { rollbackToken } : {}),
    ...(created !== undefined ? { created } : {}),
  };
}
