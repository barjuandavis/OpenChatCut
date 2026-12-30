import { useState } from 'react';
import { effectiveTrack, trackDurationMs } from '../../graphic-host/overridePatch';
import type { GraphicAnimationTrack, GraphicInstance, GraphicTrackPatch, NamedEase } from '../../graphic-host/types';
import { useT } from '../../i18n/locale';
import { Icon } from '../icons';
import { GraphicRow, NumberCommitField } from './GraphicFields';
import type { GraphicEdit } from './graphicInspectorState';

const SPRING = 'spring';
const DEFAULT_SPRING = { spring: { stiffness: 170, damping: 26 } };
const EASE_GROUPS: ReadonlyArray<readonly [label: string, eases: readonly NamedEase[]]> = [
  ['Ease out', ['outQuad', 'outCubic', 'outQuart', 'outQuint', 'outExpo', 'outSine', 'outCirc', 'outBack', 'outElastic', 'outBounce']],
  ['Ease in', ['inQuad', 'inCubic', 'inQuart', 'inQuint', 'inExpo', 'inSine', 'inCirc', 'inBack', 'inElastic', 'inBounce']],
  ['Ease in-out', ['inOutQuad', 'inOutCubic', 'inOutQuart', 'inOutQuint', 'inOutExpo', 'inOutSine', 'inOutCirc', 'inOutBack', 'inOutElastic', 'inOutBounce']],
];
const GROUPED = new Set<string>(['linear', ...EASE_GROUPS.flatMap(([, eases]) => eases)]);

function TrackFields({ track, authored, patch, onPatch }: {
  track: GraphicAnimationTrack;
  authored: GraphicAnimationTrack;
  patch: GraphicTrackPatch;
  onPatch: (patch: { [K in keyof GraphicTrackPatch]?: GraphicTrackPatch[K] | null }) => string | null;
}) {
  const t = useT();
  const [refused, setRefused] = useState<string | null>(null);
  const ease = track.ease ?? 'linear';
  const spring = typeof ease === 'object' ? ease.spring : null;
  const authoredSpring = typeof authored.ease === 'object' ? authored.ease : null;
  const setSpring = (key: 'stiffness' | 'damping', value: number) => onPatch({ ease: { spring: { ...spring!, [key]: value } } });
  const resetTo = (value: number | string) => t('Reset to {value}', { value });
  const time = (key: 'at' | 'duration' | 'stagger', label: string, min: number) => (
    <NumberCommitField
      label={label}
      value={track[key] ?? 0}
      min={min}
      step={10}
      suffix="ms"
      modified={patch[key] !== undefined}
      resetTitle={authored[key] === undefined && key === 'duration' ? undefined : resetTo(`${authored[key] ?? 0} ms`)}
      onCommit={(value) => onPatch({ [key]: value })}
      onReset={() => onPatch({ [key]: null })}
    />
  );
  return (
    <div className="cc-gi-fields">
      {time('at', t('Start'), 0)}
      {!spring && time('duration', t('Duration'), 1)}
      <GraphicRow
        label={t('Easing')}
        modified={patch.ease !== undefined}
        error={refused}
        onReset={() => setRefused(onPatch({ ease: null }))}
        resetTitle={resetTo(authoredSpring ? t('Spring') : String(authored.ease ?? 'linear'))}
      >
        <select
          className="cc-insp-select"
          aria-label={t('Easing')}
          value={typeof ease === 'object' ? SPRING : ease}
          onChange={(event) => setRefused(onPatch({
            ease: event.target.value === SPRING ? authoredSpring ?? DEFAULT_SPRING : event.target.value as NamedEase,
          }))}
        >
          <option value="linear">{t('Linear')}</option>
          <option value={SPRING}>{t('Spring')}</option>
          {typeof ease === 'string' && !GROUPED.has(ease) && <option value={ease}>{ease}</option>}
          {EASE_GROUPS.map(([label, eases]) => (
            <optgroup key={label} label={t(label)}>
              {eases.map((name) => <option key={name} value={name}>{name}</option>)}
            </optgroup>
          ))}
        </select>
      </GraphicRow>
      {spring && (['stiffness', 'damping'] as const).map((key) => (
        <NumberCommitField
          key={key}
          label={key === 'stiffness' ? t('Stiffness') : t('Damping')}
          value={spring[key]}
          min={1}
          modified={spring[key] !== (authoredSpring ?? DEFAULT_SPRING).spring[key]}
          onCommit={(value) => setSpring(key, value)}
          onReset={() => setSpring(key, (authoredSpring ?? DEFAULT_SPRING).spring[key])}
        />
      ))}
      {spring && <div className="cc-insp-muted">{t('Settles in {n} ms', { n: Math.round(trackDurationMs(track)) })}</div>}
      {(track.split || !!track.stagger) && time('stagger', t('Stagger'), 0)}
    </div>
  );
}

function TrackRow({ authored, patch = {}, onEdit }: {
  authored: GraphicAnimationTrack;
  patch?: GraphicTrackPatch;
  onEdit: GraphicEdit;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const track = effectiveTrack(authored, patch);
  const name = authored.label ?? authored.id;
  const modified = Object.keys(patch).length > 0;
  const enabled = !patch.disabled;
  const edit = (next: Parameters<GraphicEdit>[0]['trackOverrides']) => onEdit({ trackOverrides: next });
  const end = Math.round(track.at + trackDurationMs(track));
  return (
    <div className={`cc-gi-track${enabled ? '' : ' disabled'}`}>
      <div className="cc-gi-track-head">
        <button type="button" className="cc-gi-disclosure" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className={open ? 'expanded' : ''}><Icon name="chevronDown" size={11} /></span>
          <span className="cc-gi-part-id">{name}</span>
          {modified && <span className="cc-gi-dot" role="img" aria-label={t('Edited')} />}
          <span className="cc-gi-track-time">{enabled ? `${track.at}–${end} ms` : t('Off')}</span>
        </button>
        <button
          type="button"
          className="cc-insp-reset"
          aria-pressed={enabled}
          aria-label={t('Play {name}', { name })}
          title={enabled ? t('Turn off') : t('Turn on')}
          onClick={() => setRefused(edit({ [authored.id]: { disabled: enabled || null } }))}
        >
          <Icon name={enabled ? 'eye' : 'eyeOff'} size={12} />
        </button>
        <button
          type="button"
          className="cc-insp-reset"
          disabled={!modified}
          aria-label={t('Reset {name}', { name })}
          title={t('Reset to authored')}
          onClick={() => setRefused(edit({ [authored.id]: null }))}
        >
          <Icon name="undo" size={11} />
        </button>
      </div>
      {refused && <div className="cc-gi-error" role="alert">{refused}</div>}
      {open && (
        <>
          <div className="cc-insp-muted">{t('Animates {props} on {part}', { props: Object.keys(authored.props).join(', '), part: authored.target })}</div>
          <TrackFields track={track} authored={authored} patch={patch} onPatch={(next) => edit({ [authored.id]: next })} />
        </>
      )}
    </div>
  );
}

export function GraphicMotionPanel({ graphic, onEdit }: { graphic: GraphicInstance; onEdit: GraphicEdit }) {
  const t = useT();
  const { animations } = graphic.definition;
  if (animations.length === 0) return <div className="cc-insp-muted">{t('This graphic has no animation. Add tracks in Source.')}</div>;
  return (
    <div className="cc-gi-tracks">
      {animations.map((track) => (
        <TrackRow key={track.id} authored={track} patch={graphic.trackOverrides?.[track.id]} onEdit={onEdit} />
      ))}
    </div>
  );
}
