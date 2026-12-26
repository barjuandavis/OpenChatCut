// Voiceover rules: pre-roll math, punch-in alignment, device fallback, phases.
// Run: npx tsx src/audio/voiceoverSession.verify.ts
import assert from 'node:assert/strict';
import type { TimelineItem, TimelineState } from '../editor/types';
import {
  DEFAULT_VOICEOVER_PREFS, PUNCH_IN_GRACE_MS, canRetake, countdownNumber, formatElapsed, inputDevices,
  isUnsavedPhase, meterDb, meterPosition, micConstraints, micProblem, nextTakeName, nextVoiceoverPhase, pickInputDevice, pickVoiceoverTrack,
  preRollPlan, punchInFrame, punchInReached, savedTakeNotices, voiceoverKey, voiceoverPrefs,
} from './voiceoverSession';

// Pre-roll: the picture reaches the punch-in exactly when the countdown ends.
assert.deepEqual(preRollPlan(300, 3, 30), { startFrame: 210, countdownMs: 3000, playDelayMs: 0 });
assert.deepEqual(preRollPlan(300, 0, 30), { startFrame: 300, countdownMs: 0, playDelayMs: 0 });
assert.deepEqual(preRollPlan(0, 5, 30), { startFrame: 0, countdownMs: 5000, playDelayMs: 5000 }, 'frame 0 still gets a full countdown');
for (const [punchIn, sec, fps] of [[30, 3, 30], [47, 5, 24], [1000, 3, 60]] as const) {
  const plan = preRollPlan(punchIn, sec, fps);
  assert.ok(plan.startFrame >= 0);
  const arrivesMs = plan.playDelayMs + ((punchIn - plan.startFrame) / fps) * 1000;
  assert.ok(Math.abs(arrivesMs - plan.countdownMs) < 1e-6, `${punchIn}@${fps}: arrives at zero`);
}
assert.deepEqual([3000, 2001, 2000, 1, 0, -200].map(countdownNumber), [3, 3, 2, 1, 1, 1]);

// Recording waits for a buffering picture, but not forever, and never without a player.
assert.equal(punchInReached({ remainingMs: 1, playing: false, frame: 99, punchIn: 10 }), false);
assert.equal(punchInReached({ remainingMs: 0, playing: true, frame: 9, punchIn: 10 }), false);
assert.equal(punchInReached({ remainingMs: 0, playing: true, frame: 10, punchIn: 10 }), true);
assert.equal(punchInReached({ remainingMs: 0, playing: false, frame: 0, punchIn: 10 }), true);
assert.equal(punchInReached({ remainingMs: -PUNCH_IN_GRACE_MS, playing: true, frame: 0, punchIn: 10 }), true);

// Multi-take: the Player parks on the last frame, the next take starts after it.
assert.equal(punchInFrame(99, 100), 100);
assert.equal(punchInFrame(50.4, 100), 50);
assert.equal(punchInFrame(0, 0), 0);
assert.equal(punchInFrame(120, 100), 120);

const clip = (track: string, startFrame: number, durationInFrames: number): TimelineItem => (
  { id: `${track}-${startFrame}`, track, startFrame, durationInFrames, kind: 'audio', name: 'clip' } as TimelineItem
);
const timeline = (items: TimelineItem[], tracks: TimelineState['tracks'] = {}): TimelineState => ({
  fps: 30, width: 1920, height: 1080, fit: 'contain', items, selectedId: null,
  trackOrder: ['v', 'a', 'b'], tracks: { v: { kind: 'video' }, a: { kind: 'audio' }, b: { kind: 'audio' }, ...tracks },
} as TimelineState);
assert.equal(pickVoiceoverTrack(timeline([]), 0, 10), 'a');
assert.equal(pickVoiceoverTrack(timeline([clip('a', 0, 100)]), 100, 200), 'a', 'a take may touch the previous one');
assert.equal(pickVoiceoverTrack(timeline([clip('a', 0, 100)]), 99, 200), 'b');
assert.equal(pickVoiceoverTrack(timeline([clip('a', 150, 10)]), 100, 200), 'b', 'a later clip is not overlapped either');
assert.equal(pickVoiceoverTrack(timeline([clip('a', 0, 100), clip('b', 0, 100)]), 50, 60), null, 'nothing free: new track');
for (const flag of ['locked', 'muted', 'hidden', 'magnetise'] as const) {
  assert.equal(pickVoiceoverTrack(timeline([], { a: { kind: 'audio', [flag]: true } }), 0, 10), 'b', `${flag} track is skipped`);
}

// Devices: remembered while present, default while unplugged, picked again on return.
const listed = inputDevices([
  { kind: 'audioinput', deviceId: 'default', label: 'Default - USB' },
  { kind: 'audioinput', deviceId: 'communications', label: 'Communications - USB' },
  { kind: 'audioinput', deviceId: 'usb', label: 'USB' },
  { kind: 'audiooutput', deviceId: 'speakers', label: 'Speakers' },
  { kind: 'audioinput', deviceId: '', label: '' },
]);
assert.deepEqual(listed, [{ deviceId: 'usb', label: 'USB' }]);
assert.equal(pickInputDevice(listed, 'usb'), 'usb');
assert.equal(pickInputDevice([], 'usb'), '');
assert.equal(pickInputDevice(null, 'usb'), 'usb', 'before the first listing, try the remembered one');
assert.deepEqual(micConstraints('usb', false).audio, {
  deviceId: { exact: 'usb' }, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
});
assert.deepEqual(micConstraints('', true).audio, { echoCancellation: true, noiseSuppression: true, autoGainControl: false }, 'automatic gain never fights the Input volume control');
assert.deepEqual(
  ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'NotSupportedError', undefined].map(micProblem),
  ['denied', 'missing', 'busy', 'unsupported', 'busy'],
);

// Phases.
const run = (...events: Parameters<typeof nextVoiceoverPhase>[1][]) => events.reduce<Parameters<typeof nextVoiceoverPhase>[0]>(
  (phase, event) => nextVoiceoverPhase(phase, event) ?? phase, 'idle',
);
assert.equal(run('start', 'punch', 'stop', 'saved'), 'saved');
assert.equal(run('start', 'punch', 'stop', 'saved', 'start'), 'countdown', 'the next line starts from the saved state');
assert.equal(run('start', 'cancel'), 'idle');
assert.equal(run('start', 'punch', 'cancel'), 'idle');
assert.equal(run('start', 'punch', 'stop', 'cancel'), 'saving', 'a finished take cannot be cancelled away');
assert.equal(run('start', 'punch', 'stop', 'fail', 'start'), 'failed', 'an unsaved take is never recorded over');
assert.equal(run('start', 'punch', 'stop', 'fail', 'retry', 'saved'), 'saved');
assert.equal(run('stop'), 'idle');
assert.equal(run('start', 'start'), 'countdown');

// Discard & Retake: only for the take just saved, never for an earlier one.
assert.equal(canRetake(run('start', 'punch', 'stop', 'saved'), true), true);
assert.equal(canRetake('saved', false), false);
for (const second of [['start'], ['start', 'cancel'], ['start', 'punch'], ['start', 'punch', 'cancel'], ['start', 'punch', 'stop'],
  ['start', 'punch', 'stop', 'tooShort'], ['start', 'punch', 'stop', 'fail'], ['start', 'punch', 'stop', 'fail', 'discard']] as const) {
  const phase = run('start', 'punch', 'stop', 'saved', ...second);
  assert.equal(canRetake(phase, true), false, `take 1 is safe after ${second.join(' > ')}`);
  assert.equal(nextVoiceoverPhase(phase, 'retake'), null);
}
assert.deepEqual((['idle', 'countdown', 'recording', 'saving', 'saved', 'failed'] as const).filter(isUnsavedPhase),
  ['recording', 'saving', 'failed'], 'leaving the editor is guarded exactly while a take could be lost');

// What a saved take still has to say.
assert.deepEqual(savedTakeNotices({ micLost: false, placed: true, enhanceFailed: false }), []);
assert.deepEqual(savedTakeNotices({ micLost: true, placed: true, enhanceFailed: false }),
  ['Microphone disconnected. The take up to that point was saved.']);
assert.equal(savedTakeNotices({ micLost: true, placed: false, enhanceFailed: true }).length, 3, 'no message hides another');

// Keys: Space, R and Esc yield to other dialogs, text entry and outside controls.
const free = { overlayOpen: false, inside: false, focus: null } as const;
for (const key of [' ', 'r', 'R']) {
  assert.equal(voiceoverKey(key, free), 'toggle');
  assert.equal(voiceoverKey(key, { ...free, inside: true }), 'toggle');
  assert.equal(voiceoverKey(key, { ...free, inside: true, focus: 'control' }), 'toggle', 'our own slider does not use these keys');
  for (const focus of ['number', 'text', 'press', 'control'] as const) assert.equal(voiceoverKey(key, { ...free, focus }), null);
  for (const focus of ['number', 'text'] as const) assert.equal(voiceoverKey(key, { ...free, inside: true, focus }), null);
}
assert.equal(voiceoverKey(' ', { ...free, inside: true, focus: 'press' }), null, 'Space presses the focused button');
assert.equal(voiceoverKey('r', { ...free, inside: true, focus: 'press' }), 'toggle');
assert.equal(voiceoverKey('Escape', free), 'escape');
assert.equal(voiceoverKey('Escape', { ...free, inside: true, focus: 'number' }), null, 'Esc in the gain field never discards a take');
assert.equal(voiceoverKey('Escape', { ...free, focus: 'text' }), null);
for (const key of [' ', 'r', 'Escape']) assert.equal(voiceoverKey(key, { ...free, inside: true, overlayOpen: true }), null);
assert.equal(voiceoverKey('s', free), null);

// Preferences survive junk.
assert.deepEqual(voiceoverPrefs(null), DEFAULT_VOICEOVER_PREFS);
assert.deepEqual(voiceoverPrefs({ gainPercent: 900, preRollSec: 4, enhance: 'yes', position: { x: 1 } }), {
  ...DEFAULT_VOICEOVER_PREFS, gainPercent: 200,
});
assert.equal(voiceoverPrefs({ preRollSec: 0 }).preRollSec, 0, 'Off is a real choice');
assert.deepEqual(voiceoverPrefs({ position: { x: 4, y: 5 } }).position, { x: 4, y: 5 });

assert.equal(nextTakeName([]), 'Voiceover 1');
assert.equal(nextTakeName(['Voiceover 1.wav', 'Voiceover 7.wav', 'Voiceover draft.wav', 'music.mp3']), 'Voiceover 8');
assert.equal(formatElapsed(3725.9), '01:02:05');
assert.equal(meterPosition(0), 0);
assert.equal(meterPosition(1), 1);
assert.equal(meterPosition(4), 1);
assert.deepEqual([1, 0.8, 0].map(meterDb), [0, -12, -60]);
assert.ok(Math.abs(meterPosition(0.001)) < 1e-9);
assert.ok(Math.abs(meterPosition(10 ** (-12 / 20)) - 0.8) < 1e-9);

console.log('voiceoverSession.verify: pre-roll, punch-in, device fallback and phases hold');
