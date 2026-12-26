// Floating voiceover recorder. Non-modal on purpose: the preview and the
// timeline stay visible and usable while narrating several takes in a row.
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { MicCapture } from '../../audio/micCapture';
import {
  MAX_GAIN_PERCENT, PRE_ROLL_CHOICES, clampGainPercent, formatElapsed, isCapturing, meterPosition,
  type MicProblem, type VoiceoverPhase,
} from '../../audio/voiceoverSession';
import { useT } from '../../i18n/locale';
import { Icon } from '../icons';
import { useVoiceoverSession, type MicState, type VoiceoverSessionOptions } from './useVoiceoverSession';
import './voiceover.css';

const EDGE = 8;
const METER_SEGMENTS = 36;

const MIC_PROBLEMS: Record<MicProblem, string> = {
  denied: 'Microphone access is blocked. Allow it for this app in your browser or system settings, then try again.',
  missing: 'No microphone found. Plug one in, then try again.',
  busy: 'The microphone did not open. Another app may be using it. Close that app, then try again.',
  unsupported: 'This browser cannot record audio. Open the editor in a current Chrome, Edge or Firefox.',
};

function statusText(t: ReturnType<typeof useT>, phase: VoiceoverPhase, count: number): string {
  if (phase === 'countdown') return t('Starting in {n}…', { n: count });
  if (phase === 'recording') return t('Recording…');
  if (phase === 'saving') return t('Saving…');
  if (phase === 'saved') return t('Saved to timeline');
  if (phase === 'failed') return t('Not saved yet');
  return t('Recording not started');
}

/** Paints straight to the element: 60 level changes a second are not React state. */
function LevelMeter({ micRef }: { micRef: RefObject<MicCapture | null> }) {
  const t = useT();
  const meterRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    let shown = 0;
    let frame = 0;
    const paint = () => {
      raf = requestAnimationFrame(paint);
      // Jump up at once, fall back slowly, like a studio meter.
      shown = Math.max(meterPosition(micRef.current?.readPeak() ?? 0), shown - 0.02);
      const lit = Math.round(shown * METER_SEGMENTS) / METER_SEGMENTS;
      const meter = meterRef.current;
      meter?.style.setProperty('--level', `${lit * 100}%`);
      if (frame++ % 20 === 0) meter?.setAttribute('aria-valuenow', String(Math.round(lit * 100)));
    };
    raf = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(raf);
  }, [micRef]);
  return (
    <div ref={meterRef} className="cc-voiceover-meter" role="meter" aria-label={t('Input level')}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={0} />
  );
}

function MicStatus({ mic, onRetry }: { mic: MicState; onRetry: () => void }) {
  const t = useT();
  if (mic.status === 'error') {
    return (
      <div className="cc-voiceover-problem" role="alert">
        <span>{t(MIC_PROBLEMS[mic.problem])}</span>
        {mic.problem !== 'unsupported' && <button type="button" onClick={onRetry}>{t('Try again')}</button>}
      </div>
    );
  }
  const ready = mic.status === 'ready';
  return (
    <p className={`cc-voiceover-mic-status${ready ? ' is-ready' : ''}`} role="status">
      {ready ? t('Microphone connected') : t('Connecting to the microphone…')}
    </p>
  );
}

function GainControl({ value, onChange }: { value: number; onChange: (percent: number) => void }) {
  const t = useT();
  // What is being typed; the field may be empty for a moment without the gain jumping.
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="cc-voiceover-gain">
      <label htmlFor="cc-voiceover-gain">{t('Input volume')}</label>
      <input id="cc-voiceover-gain" type="range" min={0} max={MAX_GAIN_PERCENT} step={1} value={value}
        onChange={(event) => onChange(clampGainPercent(event.target.valueAsNumber))} />
      <span className="cc-voiceover-number">
        <input type="number" min={0} max={MAX_GAIN_PERCENT} step={1} aria-label={t('Input volume in percent')}
          value={draft ?? value}
          onChange={(event) => {
            setDraft(event.target.value);
            if (Number.isFinite(event.target.valueAsNumber)) onChange(clampGainPercent(event.target.valueAsNumber));
          }}
          onBlur={() => setDraft(null)}
          onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
        %
      </span>
    </div>
  );
}

function Toggle({ label, help, checked, disabled, onChange }: {
  label: string; help: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <label className="cc-voiceover-toggle">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}<small>{help}</small></span>
    </label>
  );
}

/** Typing, or a control that needs its own keys. A slider or checkbox is neither. */
function takesText(target: Element | null): boolean {
  return !!target?.closest('textarea, select, [contenteditable="true"], input:not([type="range"]):not([type="checkbox"])');
}

export function VoiceoverDialog({ anchorRef, closeRef, ...options }: VoiceoverSessionOptions & {
  /** The dialog opens beside or just above this element. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Lets the toolbar button close the dialog without losing a running take. */
  closeRef: RefObject<(() => void) | null>;
}) {
  const t = useT();
  const session = useVoiceoverSession(options);
  const { phase, prefs, setPrefs, mic, notice } = session;
  const panelRef = useRef<HTMLDivElement>(null);
  const pointerUsedRef = useRef(false);
  const dragRef = useRef<{ dx: number; dy: number; moved: boolean } | null>(null);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const capturing = isCapturing(phase);
  const busy = capturing || phase === 'saving';
  closeRef.current = session.close;

  // ── place and drag ──
  const clampToWindow = (x: number, y: number) => {
    const panel = panelRef.current;
    return {
      x: Math.max(EDGE, Math.min(x, window.innerWidth - (panel?.offsetWidth ?? 0) - EDGE)),
      y: Math.max(EDGE, Math.min(y, window.innerHeight - (panel?.offsetHeight ?? 0) - EDGE)),
    };
  };
  useLayoutEffect(() => {
    const anchor = anchorRef.current?.getBoundingClientRect();
    const { offsetWidth: width = 0, offsetHeight: height = 0 } = panelRef.current ?? {};
    const left = anchor?.left ?? 0;
    // Beside the timeline when the chat column is wide enough, so nothing of it is covered; else above it.
    const place = prefs.position ?? (left >= width + 2 * EDGE
      ? { x: left - width - EDGE, y: window.innerHeight }
      : { x: left + EDGE, y: (anchor?.top ?? window.innerHeight) - height - EDGE });
    setPosition(clampToWindow(place.x, place.y));
    panelRef.current?.focus({ preventScroll: true });
    // Stay on screen when the window shrinks or a message makes the panel taller.
    const keepInside = () => setPosition((current) => clampToWindow(current.x, current.y));
    const observer = new ResizeObserver(keepInside);
    if (panelRef.current) observer.observe(panelRef.current);
    window.addEventListener('resize', keepInside);
    return () => { observer.disconnect(); window.removeEventListener('resize', keepInside); };
    // Only where it opens; afterwards the user moves it.
  }, []);
  const startDrag = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || (event.target as Element).closest('button')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { dx: event.clientX - position.x, dy: event.clientY - position.y, moved: false };
  };
  const drag = (event: PointerEvent<HTMLElement>) => {
    const start = dragRef.current;
    if (!start) return;
    start.moved = true;
    setPosition(clampToWindow(event.clientX - start.dx, event.clientY - start.dy));
  };
  const endDrag = (event: PointerEvent<HTMLElement>) => {
    const start = dragRef.current;
    dragRef.current = null;
    // From the event, not from state: the last move may not have rendered yet.
    if (start?.moved) setPrefs({ position: clampToWindow(event.clientX - start.dx, event.clientY - start.dy) });
  };

  // ── keyboard: wins over the editor's own Space/R/Esc while the dialog is open ──
  const onKeyRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  onKeyRef.current = (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    const inside = !!target && !!panelRef.current?.contains(target);
    if (!inside && (takesText(target) || target?.closest('[aria-modal="true"]'))) return;
    const isEscape = event.key === 'Escape';
    const isSpace = event.key === ' ';
    if (!isEscape && !isSpace && event.key.toLowerCase() !== 'r') return;
    if (!isEscape && takesText(target)) return;
    // Space on a focused button or checkbox presses that control.
    if (isSpace && inside && target?.closest('button, input[type="checkbox"]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (isEscape) session.escape();
    else session.toggle();
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => onKeyRef.current(event);
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  /** After a mouse click the next Space should record, not press the same control again. */
  const releaseFocus = (target: EventTarget) => {
    if (pointerUsedRef.current && !takesText(target as Element)) panelRef.current?.focus({ preventScroll: true });
  };

  const micLabel = mic.status === 'ready' ? mic.label : '';
  const recordLabel = phase === 'recording' ? t('Stop recording')
    : phase === 'countdown' ? t('Cancel countdown') : t('Start recording');

  return createPortal(
    <div
      ref={panelRef} className="cc-voiceover" role="dialog" aria-label={t('Voiceover')} tabIndex={-1} data-phase={phase}
      style={{ left: position.x, top: position.y }}
      onPointerDownCapture={() => { pointerUsedRef.current = true; }}
      onKeyDownCapture={() => { pointerUsedRef.current = false; }}
      onClick={(event) => releaseFocus(event.target)}
    >
      <header onPointerDown={startDrag} onPointerMove={drag} onPointerUp={endDrag} onPointerCancel={() => { dragRef.current = null; }}>
        <h2>{t('Voiceover')}</h2>
        <button type="button" className="cc-voiceover-close" aria-label={t('Close')} title={t('Close')} onClick={session.close}>
          <Icon name="x" size={15} />
        </button>
      </header>

      <div className="cc-voiceover-hero">
        <button type="button" className="cc-voiceover-record" aria-label={recordLabel} title={recordLabel}
          disabled={phase === 'saving' || phase === 'failed' || (!capturing && mic.status !== 'ready')}
          onClick={session.toggle}>
          <span className="cc-voiceover-glyph" key={phase === 'countdown' ? session.count : phase}>
            {phase === 'countdown' ? session.count : null}
          </span>
        </button>
        <div>
          <output className="cc-voiceover-time" aria-label={t('Recorded time')} aria-live="off">{formatElapsed(session.elapsed)}</output>
          <p role="status">{statusText(t, phase, session.count)}</p>
        </div>
      </div>
      <LevelMeter micRef={session.micRef} />

      {notice && <p className={`cc-voiceover-notice${notice.error ? ' is-error' : ''}`} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
      {phase === 'failed' && (
        <div className="cc-voiceover-actions">
          <button type="button" className="is-primary" onClick={session.retrySave}>{t('Try saving again')}</button>
          <button type="button" onClick={session.discardUnsaved}>{t('Discard take')}</button>
        </div>
      )}
      {session.canRetake && (
        <div className="cc-voiceover-actions">
          <button type="button" onClick={session.discardAndRetake}><Icon name="undo" size={14} />{t('Discard & Retake')}</button>
        </div>
      )}

      <div className="cc-voiceover-field">
        <label htmlFor="cc-voiceover-device">{t('Microphone')}</label>
        <select id="cc-voiceover-device" value={session.selectedDevice} disabled={busy || !session.devices?.length}
          onChange={(event) => { setPrefs({ deviceId: event.target.value }); if (pointerUsedRef.current) panelRef.current?.focus({ preventScroll: true }); }}>
          <option value="">{!session.selectedDevice && micLabel ? t('System default ({name})', { name: micLabel }) : t('System default')}</option>
          {session.devices?.map((device) => <option key={device.deviceId} value={device.deviceId}>{device.label}</option>)}
        </select>
        <MicStatus mic={mic} onRetry={session.retryMic} />
      </div>

      <GainControl value={prefs.gainPercent} onChange={(gainPercent) => setPrefs({ gainPercent })} />

      <div className="cc-voiceover-toggles">
        <Toggle label={t('Echo reduction')} help={t('Reduces room echo and background noise')} disabled={busy}
          checked={prefs.echoReduction} onChange={(echoReduction) => setPrefs({ echoReduction })} />
        <Toggle label={t('Mute project')} help={t('Silences the timeline while you record')} disabled={busy}
          checked={prefs.muteProject} onChange={(muteProject) => setPrefs({ muteProject })} />
        <Toggle label={t('Enhance voice')} help={t('Cleans up and levels each take on this computer')} disabled={busy}
          checked={prefs.enhance} onChange={(enhance) => setPrefs({ enhance })} />
      </div>

      <div className="cc-voiceover-countdown">
        <span id="cc-voiceover-countdown">{t('Countdown')}</span>
        <div role="group" aria-labelledby="cc-voiceover-countdown">
          {PRE_ROLL_CHOICES.map((seconds) => (
            <button key={seconds} type="button" aria-pressed={prefs.preRollSec === seconds} disabled={busy}
              onClick={() => setPrefs({ preRollSec: seconds })}>
              {seconds ? t('{n}s', { n: seconds }) : t('Off')}
            </button>
          ))}
        </div>
        <button type="button" className="cc-voiceover-sound" disabled={busy || !prefs.preRollSec}
          aria-pressed={prefs.countdownSound} aria-label={t('Countdown sound')} title={t('Countdown sound')}
          onClick={() => setPrefs({ countdownSound: !prefs.countdownSound })}>
          <Icon name={prefs.countdownSound ? 'volume' : 'volumeOff'} size={15} />
        </button>
      </div>

      <footer>{capturing
        ? (phase === 'recording' ? t('Space or R to stop, Esc to discard') : t('Esc to cancel'))
        : phase === 'failed' ? t('Save or discard this take before recording again') : t('Space or R to record, Esc to close')}</footer>
    </div>,
    document.body,
  );
}
