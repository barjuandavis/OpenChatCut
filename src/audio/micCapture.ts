// Microphone → gain → recorder, plus the meter tap. Armed while the voiceover
// dialog is open, so the level is visible before anything is recorded.
import { downsampleMono, encodeWavMono } from '../transcript/client-asr-extract';
import { micConstraints } from './voiceoverSession';

const TAKE_SAMPLE_RATE = 48_000;
/**
 * MediaRecorder.stop() drops what it has not encoded yet: measured in Chrome, the last
 * 17-76 ms before the call, plus whatever the microphone still had buffered. So keep
 * recording for a moment after the user says stop.
 */
export const STOP_TAIL_MS = 300;

export interface MicCapture {
  /** Name of the device that really opened (it may be a fallback). */
  label: string;
  setGain: (percent: number) => void;
  /** Loudest sample of the last ~40 ms, after gain: what a recording would contain. */
  readPeak: () => number;
  resume: () => void;
  /** Countdown click. Speakers only: it never enters the recorded graph. */
  tick: () => void;
  record: () => void;
  /** End the recording and hand it over, last word included. `now` skips that tail, for a take nobody will keep. */
  stop: (now?: boolean) => Promise<Blob>;
  close: () => void;
}

async function openStream(deviceId: string, echoReduction: boolean): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new DOMException('Recording is not supported here', 'NotSupportedError');
  }
  try {
    return await navigator.mediaDevices.getUserMedia(micConstraints(deviceId, echoReduction));
  } catch (error) {
    // The remembered microphone is gone: use the system default instead.
    const missing = error instanceof DOMException && (error.name === 'OverconstrainedError' || error.name === 'NotFoundError');
    if (!deviceId || !missing) throw error;
    return navigator.mediaDevices.getUserMedia(micConstraints('', echoReduction));
  }
}

export async function openMic(options: {
  deviceId: string;
  echoReduction: boolean;
  gainPercent: number;
  /** The device disappeared (unplugged, permission revoked) or the recorder broke. Called at most once. */
  onLost: () => void;
}): Promise<MicCapture> {
  const stream = await openStream(options.deviceId, options.echoReduction);
  const track = stream.getAudioTracks()[0];
  let context: AudioContext | null = null;
  try {
    context = new AudioContext({ latencyHint: 'interactive' });
    return captureFrom(stream, track, context, options);
  } catch (error) {
    // Nobody holds a capture to close: release the microphone here.
    stream.getTracks().forEach((entry) => entry.stop());
    void context?.close().catch(() => undefined);
    throw error;
  }
}

function captureFrom(
  stream: MediaStream, track: MediaStreamTrack | undefined, context: AudioContext,
  options: { gainPercent: number; onLost: () => void },
): MicCapture {
  const gain = new GainNode(context, {
    gain: options.gainPercent / 100, channelCount: 1, channelCountMode: 'explicit',
  });
  const analyser = new AnalyserNode(context, { fftSize: 2048 });
  const output = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
  context.createMediaStreamSource(stream).connect(gain);
  gain.connect(analyser);
  gain.connect(output);
  const samples = new Float32Array(analyser.fftSize);
  let over = false;
  const lose = () => {
    if (over) return;
    over = true;
    options.onLost();
  };
  // Not fired by our own track.stop(), only when the device goes away.
  track?.addEventListener('ended', lose);

  /** The recorder that should be running; null once we asked it to stop. */
  let recorder: MediaRecorder | null = null;
  let finished: Promise<Blob> = Promise.resolve(new Blob());
  const endRecording = () => {
    const active = recorder;
    recorder = null;
    if (active && active.state !== 'inactive') active.stop();
  };

  return {
    label: track?.label ?? '',
    setGain: (percent) => { gain.gain.setTargetAtTime(percent / 100, context.currentTime, 0.01); },
    readPeak: () => {
      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      return peak;
    },
    resume: () => { void context.resume(); },
    tick: () => {
      const at = context.currentTime;
      const level = new GainNode(context, { gain: 0 });
      level.gain.setValueAtTime(0.1, at);
      level.gain.exponentialRampToValueAtTime(0.0001, at + 0.06);
      const tone = new OscillatorNode(context, { frequency: 880 });
      tone.connect(level).connect(context.destination);
      tone.start(at);
      tone.stop(at + 0.07);
    },
    record: () => {
      endRecording();
      const chunks: Blob[] = [];
      const active = new MediaRecorder(output.stream, { audioBitsPerSecond: 256_000 });
      finished = new Promise((resolve) => {
        active.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
        active.onstop = () => {
          resolve(new Blob(chunks, { type: active.mimeType || 'audio/webm' }));
          if (recorder === active) lose();
        };
      });
      active.onerror = lose;
      recorder = active;
      active.start();
    },
    stop: (now = false) => {
      const active = recorder;
      if (now || over) endRecording();
      else if (active) setTimeout(() => { if (recorder === active) endRecording(); }, STOP_TAIL_MS);
      return finished;
    },
    close: () => {
      over = true;
      endRecording();
      stream.getTracks().forEach((entry) => entry.stop());
      void context.close();
    },
  };
}

/**
 * A MediaRecorder file has no duration in its header and a .webm reads as video
 * in the media library, so a take is stored as a plain mono WAV.
 */
// ponytail: decodes the whole take in memory (~11 MB per minute). Stream the
// conversion through the server if single takes ever run past an hour.
export async function takeToWav(recording: Blob): Promise<{ wav: Blob; seconds: number }> {
  if (!recording.size) return { wav: recording, seconds: 0 };
  const audio = await new OfflineAudioContext(1, 1, TAKE_SAMPLE_RATE).decodeAudioData(await recording.arrayBuffer());
  return { wav: encodeWavMono(downsampleMono(audio, TAKE_SAMPLE_RATE), TAKE_SAMPLE_RATE), seconds: audio.duration };
}

/** Local clean-up on this computer; throws when it is not possible or takes too long. */
export async function enhanceTake(wav: Blob): Promise<Blob> {
  const response = await fetch('/api/enhance-voiceover', { method: 'POST', body: wav, signal: AbortSignal.timeout(120_000) });
  const enhanced = response.ok ? await response.blob() : null;
  if (!enhanced?.size) throw new Error(`enhance-voiceover HTTP ${response.status}`);
  return enhanced;
}
