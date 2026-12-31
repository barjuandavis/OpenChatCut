import { useRef, useState } from 'react';
import { isNormalizeAudioOn } from '../../audio/normalizeAudio';
import {
  reconcileVst3Scan,
  renderVst3,
  type AudioRenderReceipt,
  type Vst3Effect,
  type Vst3ScanState,
} from '../../audio/vst3';
import type { TimelineItem } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { SectionLabel } from './InspectorVisualControls';

export function Vst3Control({ item, onChange }: {
  item: TimelineItem;
  onChange: (item: TimelineItem, receipt: AudioRenderReceipt | undefined) => void | Promise<void>;
}) {
  const t = useT();
  const [scanState, setScanState] = useState<Vst3ScanState>({ effects: [], selected: '', values: {} });
  const [scanning, setScanning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [message, setMessage] = useState('');
  const applyingRef = useRef(false);
  const scanSeqRef = useRef(0);
  const pendingScanRef = useRef<Vst3Effect[] | null>(null);
  const host = typeof window === 'undefined' ? undefined : window.openChatCutDesktop;
  const canRender = host?.platform === 'win32' && !!host.listVst3Effects;
  const rendered = !!item.processedAudioSrc && !item.voiceCleanup;
  if (!canRender && !rendered) return null;
  const { effects, selected, values } = scanState;
  const effect = effects.find((entry) => entry.id === selected);

  async function runScan() {
    if (!host) return;
    const seq = ++scanSeqRef.current;
    setScanning(true);
    setMessage('');
    try {
      const list = await host.listVst3Effects();
      if (seq !== scanSeqRef.current) return;
      pendingScanRef.current = applyingRef.current ? list : null;
      setScanState((current) => reconcileVst3Scan(current, list, applyingRef.current));
      if (!list.length && !applyingRef.current) setMessage(t('No compatible VST3 effects found.'));
    } catch (error) {
      if (seq === scanSeqRef.current) {
        setMessage(error instanceof Error ? error.message : t('VST3 scan failed.'));
      }
    } finally {
      if (seq === scanSeqRef.current) setScanning(false);
    }
  }

  async function runApply(action: () => Promise<void>) {
    applyingRef.current = true;
    setApplying(true);
    setMessage('');
    try { await action(); }
    catch (error) { setMessage(error instanceof Error ? error.message : t('VST3 processing failed.')); }
    finally {
      applyingRef.current = false;
      setApplying(false);
      const pendingScan = pendingScanRef.current;
      if (pendingScan !== null) {
        pendingScanRef.current = null;
        setScanState((current) => reconcileVst3Scan(current, pendingScan, false));
        if (!pendingScan.length) setMessage((prev) => prev || t('No compatible VST3 effects found.'));
      }
    }
  }

  return <>
    <SectionLabel>{t('VST3 effects')}</SectionLabel>
    {rendered && <>
      <button type="button" className="cc-insp-btn" disabled={applying}
        onClick={() => void runApply(async () => { await onChange(item, undefined); })}>
        {t('Remove rendered effect')}
      </button>
      {isNormalizeAudioOn(item) && (
        <p className="cc-insp-muted" role="note">{t('Removing the rendered effect also clears audio normalization.')}</p>
      )}
    </>}
    {canRender && <>
      <button type="button" className="cc-insp-btn" disabled={scanning} onClick={() => void runScan()}>
        {scanning ? t('Scanning…') : t('Scan installed effects')}
      </button>
      {effect && <>
        <select className="cc-insp-select" aria-label={t('VST3 effect')} disabled={applying} value={selected}
          onChange={(event) => {
            const nextSelected = event.target.value;
            setScanState((current) => ({ ...current, selected: nextSelected, values: {} }));
          }}>
          {effects.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
        <div style={{ maxHeight: 230, overflowY: 'auto' }}>
          {effect.parameters.map(({ key, label, value }) => <label className="cc-insp-row" key={key}>
            <span className="cc-insp-label" title={label}>{label}</span>
            <input type="range" min={0} max={1} step={0.001} disabled={applying} value={values[key] ?? value}
              onChange={(event) => {
                const nextValue = event.target.valueAsNumber;
                setScanState((current) => ({ ...current, values: { ...current.values, [key]: nextValue } }));
              }} />
            <output>{Math.round((values[key] ?? value) * 100)}%</output>
          </label>)}
        </div>
        <p className="cc-insp-muted" role="note">
          {t('Renders from the original audio. Replaces the current effect and clears voice isolation and audio normalization.')}
          {item.voiceCleanup && <> {t('It also turns off Echo reduction and Enhance voice.')}</>}
        </p>
        <button className="cc-insp-btn" type="button" disabled={applying} onClick={() => void runApply(async () => {
          const receipt = await renderVst3(host, item.src!, effect.id, values);
          await onChange(item, receipt);
        })}>{applying ? t('Applying…') : t('Apply effect')}</button>
      </>}
    </>}
    {message && <p role="status">{message}</p>}
  </>;
}
