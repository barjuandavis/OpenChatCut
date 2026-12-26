// Pure rules of a voiceover session: phases, pre-roll frame math, where a take
// lands, which microphone to open, and how loud the meter reads. No DOM here, so
// voiceoverSession.verify.ts can cover it without a browser.
import { timelineTrackIds, trackKind, type TimelineState, type TrackId } from '../editor/types';

// ── phases ────────────────────────────────────────────────────────────────
export type VoiceoverPhase = 'idle' | 'countdown' | 'recording' | 'saving' | 'saved' | 'failed';
export type VoiceoverEvent =
  | 'start' | 'punch' | 'stop' | 'cancel' | 'saved' | 'tooShort' | 'fail' | 'retry' | 'discard' | 'retake';

const TRANSITIONS: Record<VoiceoverPhase, Partial<Record<VoiceoverEvent, VoiceoverPhase>>> = {
  idle: { start: 'countdown' },
  countdown: { punch: 'recording', cancel: 'idle' },
  recording: { stop: 'saving', cancel: 'idle' },
  saving: { saved: 'saved', tooShort: 'idle', fail: 'failed' },
  // Only the take just saved can be retaken: once a new one starts, the earlier take is safe.
  saved: { start: 'countdown', retake: 'idle' },
  // An unsaved take is only left by saving it or by an explicit discard.
  failed: { retry: 'saving', discard: 'idle' },
};

/** The phase an event leads to, or null when the event does not apply right now. */
export function nextVoiceoverPhase(phase: VoiceoverPhase, event: VoiceoverEvent): VoiceoverPhase | null {
  return TRANSITIONS[phase][event] ?? null;
}

export function isCapturing(phase: VoiceoverPhase): boolean {
  return phase === 'countdown' || phase === 'recording';
}

/** A voice was recorded and the project does not have it yet: leaving now would lose it. */
export function isUnsavedPhase(phase: VoiceoverPhase): boolean {
  return phase === 'recording' || phase === 'saving' || phase === 'failed';
}

export function canRetake(phase: VoiceoverPhase, hasLastTake: boolean): boolean {
  return hasLastTake && nextVoiceoverPhase(phase, 'retake') !== null;
}

/** What to tell the user about a take that was saved, but not quite as expected. */
export function savedTakeNotices(take: { micLost: boolean; placed: boolean; enhanceFailed: boolean }): string[] {
  return [
    ...(take.micLost ? ['Microphone disconnected. The take up to that point was saved.'] : []),
    ...(take.placed ? [] : ['You switched timelines while recording, so this take is in the media library.']),
    ...(take.enhanceFailed ? ['Voice enhancement did not work this time. The original recording was saved.'] : []),
  ];
}

// ── keyboard ──────────────────────────────────────────────────────────────
/** What has focus: a number field, other text entry, something Space presses, another control, or nothing. */
export type KeyFocus = 'number' | 'text' | 'press' | 'control' | null;

/** What Space, R or Esc does while the dialog is open; null leaves the key to whatever has focus. */
export function voiceoverKey(key: string, at: { overlayOpen: boolean; inside: boolean; focus: KeyFocus }): 'toggle' | 'escape' | null {
  if (at.overlayOpen) return null;
  const typing = at.focus === 'number' || at.focus === 'text';
  // In our own number field Esc undoes the typing; it must never discard a recording.
  if (key === 'Escape') return (at.inside ? at.focus === 'number' : typing) ? null : 'escape';
  if (key !== ' ' && key.toLowerCase() !== 'r') return null;
  if (typing || (!at.inside && at.focus)) return null;
  return key === ' ' && at.focus === 'press' ? null : 'toggle';
}

// ── preferences ───────────────────────────────────────────────────────────
export const PRE_ROLL_CHOICES = [0, 3, 5] as const;
export const MAX_GAIN_PERCENT = 200;

export interface VoiceoverPrefs {
  /** Last chosen input; '' = system default. Kept while the device is unplugged. */
  deviceId: string;
  gainPercent: number;
  echoReduction: boolean;
  muteProject: boolean;
  enhance: boolean;
  preRollSec: number;
  countdownSound: boolean;
  position: { x: number; y: number } | null;
}

export const DEFAULT_VOICEOVER_PREFS: VoiceoverPrefs = {
  deviceId: '',
  gainPercent: 100,
  echoReduction: true,
  muteProject: true,
  enhance: false,
  preRollSec: 3,
  countdownSound: true,
  position: null,
};

export function clampGainPercent(value: number): number {
  return Number.isFinite(value) ? Math.round(Math.max(0, Math.min(MAX_GAIN_PERCENT, value))) : 100;
}

/** Stored preferences are untrusted (older builds, hand edits): keep only usable values. */
export function voiceoverPrefs(stored: unknown): VoiceoverPrefs {
  const raw = (stored && typeof stored === 'object' ? stored : {}) as Partial<Record<keyof VoiceoverPrefs, unknown>>;
  const base = DEFAULT_VOICEOVER_PREFS;
  const flag = (value: unknown, fallback: boolean) => typeof value === 'boolean' ? value : fallback;
  const position = raw.position as { x?: unknown; y?: unknown } | null | undefined;
  return {
    deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : base.deviceId,
    gainPercent: typeof raw.gainPercent === 'number' ? clampGainPercent(raw.gainPercent) : base.gainPercent,
    echoReduction: flag(raw.echoReduction, base.echoReduction),
    muteProject: flag(raw.muteProject, base.muteProject),
    enhance: flag(raw.enhance, base.enhance),
    preRollSec: PRE_ROLL_CHOICES.some((choice) => choice === raw.preRollSec) ? raw.preRollSec as number : base.preRollSec,
    countdownSound: flag(raw.countdownSound, base.countdownSound),
    position: Number.isFinite(position?.x) && Number.isFinite(position?.y)
      ? { x: position!.x as number, y: position!.y as number } : null,
  };
}

// ── pre-roll and punch-in ─────────────────────────────────────────────────
/**
 * Where a take started now should land. The Player can never sit past the last
 * frame, so "parked on the last frame" means "carry on after it"; taking the
 * frame literally would overlap the previous take by one frame.
 */
export function punchInFrame(playhead: number, contentEnd: number): number {
  const frame = Math.max(0, Math.round(playhead));
  return contentEnd > 0 && frame === contentEnd - 1 ? contentEnd : frame;
}

export interface PreRollPlan {
  /** Frame playback starts from. */
  startFrame: number;
  /** Total countdown. Always the chosen length, even when there is less timeline before the punch-in. */
  countdownMs: number;
  /** How long to hold the first frame so the picture reaches the punch-in exactly at zero. */
  playDelayMs: number;
}

export function preRollPlan(punchIn: number, preRollSec: number, fps: number): PreRollPlan {
  const startFrame = Math.max(0, Math.round(punchIn - preRollSec * fps));
  const countdownMs = preRollSec * 1000;
  return { startFrame, countdownMs, playDelayMs: Math.max(0, countdownMs - ((punchIn - startFrame) / fps) * 1000) };
}

/** A stalled preview may hold the punch-in back this long before we record anyway. */
export const PUNCH_IN_GRACE_MS = 1500;

/**
 * Recording starts when the countdown is over AND the picture has arrived: a
 * preview that buffers during the pre-roll must not leave the voice early.
 */
export function punchInReached(at: { remainingMs: number; playing: boolean; frame: number; punchIn: number }): boolean {
  if (at.remainingMs > 0) return false;
  return !at.playing || at.frame >= at.punchIn || at.remainingMs <= -PUNCH_IN_GRACE_MS;
}

/** The number on the button: 3, 2, 1. */
export function countdownNumber(remainingMs: number): number {
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

/**
 * First audio track that can take [startFrame, endFrame) without moving anything.
 * null = a new track is needed. Muted and hidden tracks would swallow the
 * narration, and a magnetised track would pull it off the punch-in.
 */
export function pickVoiceoverTrack(state: TimelineState, startFrame: number, endFrame: number): TrackId | null {
  return timelineTrackIds(state).find((id) => {
    const track = state.tracks?.[id];
    if (trackKind(state, id) !== 'audio' || track?.locked || track?.muted || track?.hidden || track?.magnetise) return false;
    return !state.items.some((item) => item.track === id
      && item.startFrame < endFrame && item.startFrame + item.durationInFrames > startFrame);
  }) ?? null;
}

/** "Voiceover 3" after "Voiceover 1.wav" and "Voiceover 2.wav". */
export function nextTakeName(assetNames: readonly string[]): string {
  const taken = assetNames.map((name) => Number(/^Voiceover (\d+)\b/.exec(name)?.[1] ?? 0));
  return `Voiceover ${Math.max(0, ...taken) + 1}`;
}

/** Elapsed time as HH:MM:SS. */
export function formatElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, '0')).join(':');
}

// ── microphone ────────────────────────────────────────────────────────────
export interface InputDevice { deviceId: string; label: string }

/** Real microphones only: Chromium also lists "default" and "communications" aliases. */
export function inputDevices(devices: readonly Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>[]): InputDevice[] {
  return devices
    .filter((device) => device.kind === 'audioinput' && device.deviceId
      && device.deviceId !== 'default' && device.deviceId !== 'communications')
    .map(({ deviceId, label }) => ({ deviceId, label }));
}

/** The remembered microphone while it is plugged in, else the system default (''). */
export function pickInputDevice(devices: readonly InputDevice[] | null, savedId: string): string {
  return devices === null || devices.some((device) => device.deviceId === savedId) ? savedId : '';
}

export function micConstraints(deviceId: string, echoReduction: boolean): MediaStreamConstraints {
  return {
    audio: {
      ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      echoCancellation: echoReduction,
      noiseSuppression: echoReduction,
      // Automatic gain would work against the Input volume control.
      autoGainControl: false,
    },
  };
}

export type MicProblem = 'denied' | 'missing' | 'busy' | 'unsupported';

export function micProblem(errorName: string | undefined): MicProblem {
  if (errorName === 'NotAllowedError' || errorName === 'SecurityError') return 'denied';
  if (errorName === 'NotFoundError' || errorName === 'OverconstrainedError') return 'missing';
  return errorName === 'NotSupportedError' ? 'unsupported' : 'busy';
}

const METER_FLOOR_DB = -60;
/** Full scale, less a hair for rounding: louder than this is cut off in the recording. */
export const CLIPPING_PEAK = 0.99;

/** Linear peak (1 = full scale) to meter position 0..1 on a dB scale. */
export function meterPosition(peak: number): number {
  if (!(peak > 0)) return 0;
  return Math.max(0, Math.min(1, 1 - (20 * Math.log10(peak)) / METER_FLOOR_DB));
}

/** The level a meter position stands for, in dB. */
export function meterDb(position: number): number {
  return Math.round((1 - position) * METER_FLOOR_DB) || 0;
}
