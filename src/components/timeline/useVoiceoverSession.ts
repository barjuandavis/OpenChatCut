// One voiceover session: the armed microphone, the countdown, the recording and
// saving it. Lives inside the dialog so the ticking clock never re-renders the
// timeline. The rules themselves are in src/audio/voiceoverSession.ts.
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { PlayerRef } from '@remotion/player';
import { enhanceTake, openMic, takeToWav, type MicCapture } from '../../audio/micCapture';
import { setUnsavedTake } from '../../audio/unsavedTake';
import {
  canRetake, countdownNumber, inputDevices, isCapturing, isUnsavedPhase, micProblem, nextTakeName, nextVoiceoverPhase, pickInputDevice,
  pickVoiceoverTrack, preRollPlan, punchInFrame, punchInReached, savedTakeNotices, voiceoverPrefs, DEFAULT_VOICEOVER_PREFS,
  type InputDevice, type MicProblem, type PreRollPlan, type VoiceoverEvent, type VoiceoverPhase, type VoiceoverPrefs,
} from '../../audio/voiceoverSession';
import type { EditorCommands } from '../../editor/store';
import type { TimelineState } from '../../editor/types';
import { usePersistedState } from '../../hooks/usePersistedState';
import { useT } from '../../i18n/locale';
import { saveTimelineView } from '../../persist/sessionPrefs';
import { showAppToast } from '../../ui/appToast';
import type { TimelineProps, VoiceoverMarker, VoiceoverTake } from './timelineTypes';

const CLOCK_MS = 16;
/** Anything shorter is a mis-click, not narration. */
const MIN_TAKE_SECONDS = 0.2;

export type MicState =
  | { status: 'arming' }
  | { status: 'ready'; label: string }
  | { status: 'error'; problem: MicProblem };

export interface VoiceoverNotice { text: string; error?: boolean }

interface Run {
  punchIn: number;
  timelineId?: string;
  plan: PreRollPlan;
  startedAt: number;
  recordingSince: number;
  preview: 'waiting' | 'playing' | 'ended';
  shownCount: number;
  /** Undo what this run did to the player: its sound and our listener. */
  release: () => void;
}

interface PendingTake { recording: Blob; heldSeconds: number; punchIn: number; timelineId?: string; micLost: boolean }

export interface VoiceoverSessionOptions {
  state: TimelineState;
  projectId?: string;
  commands: EditorCommands;
  playerRef: RefObject<PlayerRef | null>;
  playheadRef: RefObject<number>;
  total: number;
  seekFrame: (frame: number) => void;
  onRecord: NonNullable<TimelineProps['onRecordVoiceover']>;
  onMarkerChange: (marker: VoiceoverMarker | null) => void;
  onClose: () => void;
}

export function useVoiceoverSession(options: VoiceoverSessionOptions) {
  const t = useT();
  const { state, total } = options;
  const timelineId = (state as { id?: string }).id;
  const [storedPrefs, setStoredPrefs] = usePersistedState<VoiceoverPrefs>('cc.voiceover', DEFAULT_VOICEOVER_PREFS);
  const prefs = voiceoverPrefs(storedPrefs);
  const setPrefs = (patch: Partial<VoiceoverPrefs>) => setStoredPrefs((current) => ({ ...voiceoverPrefs(current), ...patch }));

  const [phase, setPhase] = useState<VoiceoverPhase>('idle');
  const phaseRef = useRef(phase);
  const move = (event: VoiceoverEvent): boolean => {
    const next = nextVoiceoverPhase(phaseRef.current, event);
    if (!next) return false;
    phaseRef.current = next;
    setUnsavedTake(isUnsavedPhase(next));
    setPhase(next);
    return true;
  };

  const [count, setCount] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [enhancing, setEnhancing] = useState(false);
  const [notice, setNotice] = useState<VoiceoverNotice | null>(null);
  const [lastTake, setLastTake] = useState<VoiceoverTake | null>(null);
  const runRef = useRef<Run | null>(null);
  const clockRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const pendingRef = useRef<PendingTake | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const closeWhenSavedRef = useRef(false);
  const aliveRef = useRef(true);

  // ── microphone ──────────────────────────────────────────────────────────
  const [devices, setDevices] = useState<InputDevice[] | null>(null);
  const [mic, setMic] = useState<MicState>({ status: 'arming' });
  const [armRequest, setArmRequest] = useState(0);
  const micRef = useRef<MicCapture | null>(null);
  // Plugging something in mid-take must not swap the microphone under the voice.
  const wantedDevice = pickInputDevice(devices, prefs.deviceId);
  const armedDeviceRef = useRef(wantedDevice);
  // Nor while the end of the take is still coming in.
  if (!isCapturing(phase) && phase !== 'saving') armedDeviceRef.current = wantedDevice;
  const armedDevice = armedDeviceRef.current;

  const refreshDevices = async () => {
    const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    // Without permission the browser lists nameless inputs; that is not a device list.
    const hidden = all.some((device) => device.kind === 'audioinput' && !device.deviceId);
    if (aliveRef.current && !hidden) setDevices(inputDevices(all));
  };
  const retryMic = () => setArmRequest((request) => request + 1);

  useEffect(() => {
    let current = true;
    let opened: MicCapture | null = null;
    setMic({ status: 'arming' });
    openMic({
      deviceId: armedDevice,
      echoReduction: prefs.echoReduction,
      gainPercent: prefs.gainPercent,
      onLost: () => { if (current) live.current.micLost(); },
    }).then((capture) => {
      if (!current) { capture.close(); return; }
      opened = capture;
      micRef.current = capture;
      // The slider may have moved while the device was opening.
      capture.setGain(live.current.gainPercent);
      setMic({ status: 'ready', label: capture.label });
      void refreshDevices();
    }, (error: unknown) => {
      if (current) setMic({ status: 'error', problem: micProblem((error as { name?: string } | null)?.name) });
    });
    return () => {
      current = false;
      if (micRef.current === opened) micRef.current = null;
      opened?.close();
    };
    // Gain is applied live below; it must not reopen the device.
  }, [armedDevice, prefs.echoReduction, armRequest]);

  useEffect(() => { micRef.current?.setGain(prefs.gainPercent); }, [prefs.gainPercent]);

  const micFailed = mic.status === 'error';
  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!media) return undefined;
    const onChange = () => {
      void refreshDevices();
      if (micFailed) retryMic();
    };
    media.addEventListener('devicechange', onChange);
    return () => media.removeEventListener('devicechange', onChange);
  }, [micFailed]);

  // ── recording ───────────────────────────────────────────────────────────
  /** Stop the clock and the preview, and give the project its sound back. */
  const endRun = () => {
    clearInterval(clockRef.current);
    const run = runRef.current;
    runRef.current = null;
    if (!run) return;
    if (run.preview === 'playing') options.playerRef.current?.pause();
    run.release();
  };

  const punch = (run: Run) => {
    const capture = micRef.current;
    try {
      if (!capture) throw new Error('microphone closed');
      capture.record();
    } catch {
      cancel();
      setNotice({ text: t('Recording could not start. Check the microphone and try again.'), error: true });
      return;
    }
    run.recordingSince = performance.now();
    move('punch');
    setElapsed(0);
    const player = options.playerRef.current;
    // The preview stalled during the pre-roll: put it where the voice starts.
    if (run.preview === 'playing' && player && player.getCurrentFrame() < Math.min(run.punchIn, total - 1)) options.seekFrame(run.punchIn);
    options.onMarkerChange({
      punchIn: run.punchIn,
      trackId: pickVoiceoverTrack(state, run.punchIn, run.punchIn + 1),
      startedAt: run.recordingSince,
    });
  };

  const tick = () => {
    const run = runRef.current;
    if (!run) return;
    const now = performance.now();
    if (phaseRef.current === 'recording') {
      setElapsed(Math.floor((now - run.recordingSince) / 1000));
      return;
    }
    const waited = now - run.startedAt;
    const player = options.playerRef.current;
    // On the last frame there is nothing left to play, and play() would restart from 0.
    if (run.preview === 'waiting' && player && waited >= run.plan.playDelayMs && run.plan.startFrame < total - 1) {
      run.preview = 'playing';
      player.play();
    }
    const remainingMs = run.plan.countdownMs - waited;
    if (punchInReached({
      remainingMs,
      playing: run.preview === 'playing',
      frame: player?.getCurrentFrame() ?? 0,
      punchIn: Math.min(run.punchIn, total - 1),
    })) {
      punch(run);
      return;
    }
    const next = countdownNumber(remainingMs);
    if (next === run.shownCount) return;
    run.shownCount = next;
    setCount(next);
    if (prefs.countdownSound) micRef.current?.tick();
  };

  const start = () => {
    const capture = micRef.current;
    if (!capture || mic.status !== 'ready' || !move('start')) return;
    capture.resume();
    // From here on a discard is about the new take; the one before it stays.
    setLastTake(null);
    setNotice(null);
    setElapsed(0);
    pendingSeekRef.current = null;
    const player = options.playerRef.current;
    if (player?.isPlaying()) player.pause();
    const punchIn = punchInFrame(options.playheadRef.current, total);
    const plan = preRollPlan(punchIn, prefs.preRollSec, state.fps);
    options.seekFrame(plan.startFrame);
    const mute = !!prefs.muteProject && !!player && !player.isMuted();
    if (mute) player.mute();
    // At the end of the content the Player rewinds to frame 0. A voiceover carries
    // on past the end, so hold the last frame instead.
    const holdLastFrame = () => {
      const run = runRef.current;
      if (run?.preview !== 'playing') return;
      run.preview = 'ended';
      live.current.seekFrame(live.current.total - 1);
    };
    player?.addEventListener('ended', holdLastFrame);
    runRef.current = {
      punchIn, timelineId, plan, startedAt: performance.now(), recordingSince: 0, preview: 'waiting', shownCount: 0,
      release: () => {
        player?.removeEventListener('ended', holdLastFrame);
        if (mute) player.unmute();
      },
    };
    clockRef.current = setInterval(() => live.current.tick(), CLOCK_MS);
    tick();
  };

  const cancel = () => {
    const run = runRef.current;
    const wasRecording = phaseRef.current === 'recording';
    if (!run || !move('cancel')) return;
    void micRef.current?.stop(true);
    endRun();
    setElapsed(0);
    options.seekFrame(run.punchIn);
    options.onMarkerChange(null);
    setNotice(wasRecording ? { text: t('Recording discarded.') } : null);
  };

  const stop = (lost = false) => {
    const run = runRef.current;
    if (!run || !move('stop')) return;
    const recording = micRef.current?.stop(lost);
    const stoppedAt = performance.now();
    options.onMarkerChange({
      punchIn: run.punchIn,
      trackId: pickVoiceoverTrack(state, run.punchIn, run.punchIn + 1),
      startedAt: run.recordingSince,
      stoppedAt,
    });
    endRun();
    void (async () => {
      pendingRef.current = {
        recording: await recording ?? new Blob(), heldSeconds: (stoppedAt - run.recordingSince) / 1000,
        punchIn: run.punchIn, timelineId: run.timelineId, micLost: lost,
      };
      await live.current.save();
    })();
  };

  /** Closing takes the dialog's own message away, so say it in a toast instead. */
  const finish = (text: string) => {
    if (closeWhenSavedRef.current) {
      if (text) showAppToast(text, { ms: 6000 });
      options.onClose();
    } else if (text) setNotice({ text });
  };

  const save = async () => {
    const pending = pendingRef.current;
    if (!pending) return;
    try {
      const { wav, seconds } = await takeToWav(pending.recording);
      // The recorder runs on a little after the stop, so its length alone would let a mis-click through.
      if (Math.min(seconds, pending.heldSeconds) < MIN_TAKE_SECONDS) {
        pendingRef.current = null;
        options.onMarkerChange(null);
        options.seekFrame(pending.punchIn);
        move('tooShort');
        finish(t('That take was too short, so nothing was added.'));
        return;
      }
      let audio = wav;
      let enhanceFailed = false;
      if (prefs.enhance) {
        setEnhancing(true);
        try { audio = await enhanceTake(wav); } catch { enhanceFailed = true; }
        setEnhancing(false);
      }
      // The editor is gone: there is no project left to add this to.
      if (!aliveRef.current) return;
      const name = `${nextTakeName((live.current.assets ?? []).map((asset) => asset.name))}.wav`;
      const take = await live.current.onRecord(new File([audio], name, { type: 'audio/wav' }), {
        startFrame: pending.punchIn, timelineId: pending.timelineId,
      });
      pendingRef.current = null;
      if (!aliveRef.current) return;
      if (take.placed) pendingSeekRef.current = take.startFrame + take.durationInFrames;
      setLastTake(take);
      options.onMarkerChange(null);
      move('saved');
      finish(savedTakeNotices({ micLost: pending.micLost, placed: take.placed, enhanceFailed }).map((text) => t(text)).join(' '));
    } catch {
      if (!aliveRef.current) return;
      closeWhenSavedRef.current = false;
      move('fail');
      setNotice({ text: t('This take could not be saved. It is still here, so you can try again.'), error: true });
    }
  };

  const retrySave = () => {
    if (!move('retry')) return;
    setNotice(null);
    void save();
  };
  const discardUnsaved = () => {
    const punchIn = pendingRef.current?.punchIn;
    if (!move('discard')) return;
    pendingRef.current = null;
    options.onMarkerChange(null);
    setNotice(null);
    setElapsed(0);
    if (punchIn !== undefined) options.seekFrame(punchIn);
  };
  /** Take the last take off the timeline and stand on its punch-in again. */
  const discardAndRetake = () => {
    if (!lastTake || !move('retake')) return;
    options.commands.removeMediaAsset(lastTake.assetId);
    pendingSeekRef.current = lastTake.startFrame;
    setLastTake(null);
    setElapsed(0);
    setNotice({ text: t('Take removed. Ready to record again from the same spot.') });
  };

  const toggle = () => {
    if (phaseRef.current === 'recording') stop();
    else if (phaseRef.current === 'countdown') cancel();
    else start();
  };
  const close = () => {
    const now = phaseRef.current;
    if (now === 'recording' || now === 'saving') {
      closeWhenSavedRef.current = true;
      stop();
      return;
    }
    if (now === 'failed' && !window.confirm(t('This take is not saved. Close and lose it?'))) return;
    if (now === 'countdown') cancel();
    options.onClose();
  };
  const escape = () => {
    if (isCapturing(phaseRef.current)) cancel();
    else close();
  };
  const micLost = () => {
    if (phaseRef.current === 'recording') stop(true);
    else if (phaseRef.current === 'countdown') {
      cancel();
      setNotice({ text: t('Microphone disconnected, so the countdown was cancelled.'), error: true });
    }
    retryMic();
  };

  // Timers, device events and awaited work always call the latest render's version.
  const latest = {
    tick, save, micLost, endRun, cancel, stop, total, gainPercent: prefs.gainPercent, assets: state.assets, onRecord: options.onRecord, seekFrame: options.seekFrame,
  };
  const live = useRef(latest);
  live.current = latest;

  // The playhead can only move past the old end once the new length has rendered.
  useEffect(() => {
    const frame = pendingSeekRef.current;
    if (frame === null || total < frame) return;
    pendingSeekRef.current = null;
    const { seekFrame, projectId } = options;
    requestAnimationFrame(() => {
      seekFrame(frame);
      // The first take of an empty project also mounts the preview, which then
      // restores the stored playhead: store the new one, or it jumps back to 0.
      if (projectId && timelineId) saveTimelineView(projectId, timelineId, { playhead: Math.min(frame, total - 1) });
    });
  });

  // A take belongs to the timeline it was started on.
  useEffect(() => {
    if (!runRef.current || runRef.current.timelineId === timelineId) return;
    if (phaseRef.current === 'recording') live.current.stop();
    else live.current.cancel();
  }, [timelineId]);

  const { onMarkerChange } = options;
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      setUnsavedTake(false);
      live.current.endRun();
      onMarkerChange(null);
    };
  }, [onMarkerChange]);

  return {
    phase, count, elapsed, enhancing, notice, prefs, setPrefs, mic, micRef, devices, selectedDevice: wantedDevice,
    canRetake: canRetake(phase, !!lastTake),
    /** The saved take is on a timeline, not only in the media library. */
    savedToTimeline: lastTake?.placed !== false,
    retryMic, toggle, close, escape, retrySave, discardUnsaved, discardAndRetake,
  };
}
