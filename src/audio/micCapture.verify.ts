// Microphone capture: nothing stays open after a failed setup, a broken recorder
// is reported once and keeps what it had, and enhancement cannot hang.
// Run: npx tsx src/audio/micCapture.verify.ts
import assert from 'node:assert/strict';
import { enhanceTake, openMic, STOP_TAIL_MS } from './micCapture';

let failing = '';
let stoppedTracks = 0;
let closedContexts = 0;
let trackEnded: () => void = () => undefined;
const recorders: FakeRecorder[] = [];
const guard = (part: string) => { if (failing === part) throw new Error(`${part} failed`); };

class FakeNode {
  gain = { value: 1, setTargetAtTime: (value: number) => { this.gain.value = value; } };
  fftSize = 2048;
  stream = {};
  connect = () => this;
}
class FakeContext {
  currentTime = 0;
  constructor() { guard('context'); }
  createMediaStreamSource() { guard('source'); return new FakeNode(); }
  close = async () => { closedContexts++; };
}
class FakeRecorder {
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  onerror?: () => void;
  constructor() { recorders.push(this); }
  start() { this.state = 'recording'; }
  /** Like the browser: inactive at once, data and the stop event later. */
  stop() {
    this.state = 'inactive';
    setTimeout(() => { this.ondataavailable?.({ data: new Blob(['voice']) }); this.onstop?.(); });
  }
}
const track = {
  label: 'USB', stop: () => { stoppedTracks++; },
  addEventListener: (_: string, listener: () => void) => { trackEnded = listener; },
};
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
});
Object.assign(globalThis, {
  AudioContext: FakeContext, MediaRecorder: FakeRecorder, AnalyserNode: FakeNode, MediaStreamAudioDestinationNode: FakeNode,
  GainNode: class extends FakeNode { constructor() { guard('gain'); super(); } },
});

let lost = 0;
const open = () => openMic({ deviceId: '', echoReduction: true, gainPercent: 100, onLost: () => { lost++; } });
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

// Any setup step that throws releases the microphone and the audio context.
for (const [part, contexts] of [['context', 0], ['gain', 1], ['source', 1]] as const) {
  failing = part; stoppedTracks = 0; closedContexts = 0;
  await assert.rejects(open(), new RegExp(`${part} failed`));
  assert.equal(stoppedTracks, 1, `${part}: track released`);
  assert.equal(closedContexts, contexts, `${part}: context closed`);
}
failing = '';

// Our own stop is not a loss, even when the next recording starts before it has finished.
let capture = await open();
capture.record();
const first = capture.stop();
capture.record();
assert.equal((await first).size, 5);
await capture.stop();
await settle();
assert.equal(lost, 0);

// Stopping records the end of the last word first; the promise waits for it.
capture.record();
const ending = recorders.at(-1)!;
let pressed = performance.now();
const kept = capture.stop();
assert.equal(ending.state, 'recording', 'still recording right after the stop');
assert.equal((await kept).size, 5);
assert.ok(performance.now() - pressed >= STOP_TAIL_MS - 5, 'the tail was recorded');
assert.equal(lost, 0);

// A discarded take ends at once, and so does closing halfway through the tail.
capture.record();
void capture.stop(true);
assert.equal(recorders.at(-1)!.state, 'inactive', 'cancel does not wait');
capture.record();
pressed = performance.now();
const cutShort = capture.stop();
capture.close();
assert.equal(recorders.at(-1)!.state, 'inactive', 'close does not wait');
assert.equal((await cutShort).size, 5);
assert.ok(performance.now() - pressed < STOP_TAIL_MS / 2);
capture = await open();

// The recorder stops by itself: reported once, and what it had is still handed over.
capture.record();
recorders.at(-1)!.stop();
await settle();
assert.equal(lost, 1);
assert.equal((await capture.stop()).size, 5);
trackEnded();
assert.equal(lost, 1, 'one loss, one report');

// A recorder error is a loss as well; the partial take follows with the stop event.
lost = 0;
capture = await open();
capture.record();
recorders.at(-1)!.onerror!();
assert.equal(lost, 1);
assert.equal((await capture.stop()).size, 5);
await settle();
assert.equal(lost, 1);

// Closing on purpose never reports a loss.
lost = 0;
capture = await open();
capture.record();
capture.close();
await settle();
assert.equal(lost, 0);

// Enhancement gives up after a while, so the caller can save the raw take.
let signal: AbortSignal | null | undefined;
globalThis.fetch = async (_url, init) => { signal = init?.signal; return new Response('wav'); };
assert.equal((await enhanceTake(new Blob(['raw']))).size, 3);
assert.ok(signal instanceof AbortSignal);
globalThis.fetch = async () => { throw new DOMException('timed out', 'TimeoutError'); };
await assert.rejects(enhanceTake(new Blob(['raw'])), /timed out/);

console.log('micCapture.verify: failed setup releases the microphone, losses are reported once');
