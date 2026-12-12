import { useState } from 'react';
import { renderVst3, type Vst3Effect } from '../../audio/vst3';
import type { TimelineItem } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { SectionLabel } from './InspectorVisualControls';

export function Vst3Control({ item, onChange }: {
  item: TimelineItem;
  onChange: (item: TimelineItem, src: string | undefined) => void;
}) {
  const t = useT();
  const [effects, setEffects] = useState<Vst3Effect[]>([]);
  const [selected, setSelected] = useState('');
  const [values, setValues] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const host = typeof window === 'undefined' ? undefined : window.openChatCutDesktop;
  const canRender = host?.platform === 'win32' && !!host.listVst3Effects;
  if (!canRender && !item.processedAudioSrc) return null;
  const effect = effects.find((entry) => entry.id === selected);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage('');
    try { await action(); }
    catch (error) { setMessage(error instanceof Error ? error.message : t('VST3 processing failed.')); }
    finally { setBusy(false); }
  }
  return <>
    <SectionLabel>{t('VST3 effects')}</SectionLabel>
    {item.processedAudioSrc && <button type="button" className="cc-insp-btn" disabled={busy}
      onClick={() => onChange(item, undefined)}>{t('Remove rendered effect')}</button>}
    {canRender && <>
      <button type="button" className="cc-insp-btn" disabled={busy} onClick={() => run(async () => {
        const list = await host.listVst3Effects();
        setEffects(list);
        setSelected(list[0]?.id ?? '');
        setValues({});
        if (!list.length) setMessage(t('No compatible VST3 effects found.'));
      })}>{busy ? t('Working…') : t('Scan installed effects')}</button>
      {effect && <>
        <select className="cc-insp-select" aria-label={t('VST3 effect')} disabled={busy} value={selected}
          onChange={(event) => { setSelected(event.target.value); setValues({}); }}>
          {effects.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
        <div style={{ maxHeight: 230, overflowY: 'auto' }}>
          {effect.parameters.map(({ key, label, value }) => <label className="cc-insp-row" key={key}>
            <span className="cc-insp-label" title={label}>{label}</span>
            <input type="range" min={0} max={1} step={0.001} disabled={busy} value={values[key] ?? value}
              onChange={(event) => setValues({ ...values, [key]: event.target.valueAsNumber })} />
            <output>{Math.round((values[key] ?? value) * 100)}%</output>
          </label>)}
        </div>
        <p>{t('Renders from the original audio. Replaces the current effect and clears normalization.')}</p>
        <button className="cc-insp-btn" type="button" disabled={busy} onClick={() => run(async () => {
          const src = await renderVst3(host, item.src!, effect.id, values);
          onChange(item, src);
        })}>{t('Apply effect')}</button>
      </>}
    </>}
    {message && <p role="status">{message}</p>}
  </>;
}
