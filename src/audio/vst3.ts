type Host = NonNullable<Window['openChatCutDesktop']>;
export type Vst3Effect = Awaited<ReturnType<Host['listVst3Effects']>>[number];

export async function renderVst3(host: Host, src: string, id: string, params: Record<string, number>) {
  const input = await fetch('/api/vst3-input', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ src }),
  });
  if (!input.ok) throw new Error((await input.json()).error ?? 'Could not read the source media.');
  const wav = await host.processVst3Effect(id, new Uint8Array(await input.arrayBuffer()), params);
  const response = await fetch('/upload?name=vst3.wav', {
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(wav),
  });
  if (!response.ok) throw new Error('Could not save the processed audio.');
  const { path } = await response.json();
  if (typeof path !== 'string' || !path.startsWith('/media/uploads/')) throw new Error('Missing processed audio.');
  return path;
}
