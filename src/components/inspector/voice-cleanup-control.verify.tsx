import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TimelineItem } from '../../editor/types';
import type { VoiceCleanupControlProps } from './InspectorTypes';
import { VoiceCleanupControl } from './VoiceCleanupControl';

const clip = (id: string, extra: Partial<TimelineItem> = {}): TimelineItem => ({
  id, track: 'A1', startFrame: 0, durationInFrames: 30, kind: 'audio', name: id, src: '/media/uploads/a.wav', ...extra,
});
const render = (items: TimelineItem[], pending: VoiceCleanupControlProps['pending'] = null) =>
  renderToStaticMarkup(<VoiceCleanupControl items={items} control={{ pending, onChange: async () => undefined, onCancel: () => undefined }} />);
const count = (html: string, pattern: RegExp) => [...html.matchAll(pattern)].length;

const dialog = readFileSync(new URL('../timeline/VoiceoverDialog.tsx', import.meta.url), 'utf8');
const idle = render([clip('a')]);
for (const label of ['Echo reduction', 'Enhance voice', 'Reduces room echo and background noise']) {
  assert.ok(idle.includes(label) && dialog.includes(`'${label}'`), `${label}: same words as the Voiceover dialog`);
}
assert.equal(count(idle, /checked=""|disabled=""/g), 0);

const enhance = { echoReduction: false, enhanceVoice: true };
const enhanced = clip('a', { processedAudioSrc: '/media/uploads/r.wav', voiceCleanup: enhance });
assert.equal(count(render([enhanced]), /checked=""/g), 1, 'the switches are independent');
assert.match(render([enhanced, clip('b')]), /On for 1 of 2 clips/);
assert.doesNotMatch(render([enhanced]), /VST3/, 'our own render is not a VST3 effect');
assert.match(render([clip('a', { processedAudioSrc: '/media/uploads/vst.wav' })]), /removes the rendered VST3 effect/);
assert.match(render([clip('a', { normalizedAudioSrc: '/media/uploads/n.m4a' })]), /removes audio normalization/);

const busy = render([clip('a')], { itemIds: ['a'], patch: { enhanceVoice: true } });
assert.match(busy, /Enhancing…/);
assert.equal(count(busy, /aria-disabled="true"/g), 2, 'no second change while one renders');
assert.equal(count(busy, /disabled=""/g), 0, 'the pressed switch keeps keyboard focus');
assert.equal(count(busy, />Cancel</g), 1, 'one Cancel, beside the switch that renders');
assert.doesNotMatch(idle, />Cancel</);
assert.equal(count(busy, /checked=""/g), 1, 'the switch shows where it is going');
assert.match(render([clip('a')], { itemIds: ['a'], patch: { echoReduction: true } }), /Applying…/);
const elsewhere = render([clip('b')], { itemIds: ['a'], patch: { echoReduction: true } });
assert.match(elsewhere, /Another clip is being processed/);
assert.doesNotMatch(elsewhere, />Cancel</);
const local = render([clip('a', { src: 'blob:x' })]);
assert.equal(count(local, /disabled=""/g), 2);
assert.match(local, /Upload to the media pool first/);

const content = readFileSync(new URL('./InspectorContent.tsx', import.meta.url), 'utf8');
assert.match(content, /panel\.voiceCleanup && allAudioOrVideo/, 'shown for audio and video clips');
console.log('voice-cleanup-control.verify: labels, mixed, busy and disabled states');
