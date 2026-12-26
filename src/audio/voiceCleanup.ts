import { captureTimelineItemSource, validateTimelineItemSourceBatch } from '../editor/mediaSourceRevision';
import type { EditorCommands } from '../editor/store';
import type { ProjectDoc, TimelineItem, TimelineState, VoiceCleanup } from '../editor/types';
import { evaluateAudioRenderCommit, rollbackAudioRenderReceipt, type AudioRenderReceipt } from './normalizeAudio';

export type VoiceCleanupReceipt = AudioRenderReceipt & { sourceRevision: string };
export type VoiceCleanupOutcome = 'applied' | 'stale' | 'locked';

export function voiceCleanupOf(item: Pick<TimelineItem, 'voiceCleanup'>): VoiceCleanup {
  return {
    echoReduction: item.voiceCleanup?.echoReduction === true,
    enhanceVoice: item.voiceCleanup?.enhanceVoice === true,
  };
}

const isOn = (cleanup: VoiceCleanup) => cleanup.echoReduction || cleanup.enhanceVoice;

async function renderVoiceCleanup(body: string, signal?: AbortSignal): Promise<VoiceCleanupReceipt> {
  const response = await fetch('/api/voice-cleanup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal,
  });
  const result = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `voice-cleanup HTTP ${response.status}`);
  const { path, rollbackToken, sourceRevision } = result;
  if (typeof path !== 'string' || !path.startsWith('/media/uploads/')
    || typeof rollbackToken !== 'string' || typeof sourceRevision !== 'string') throw new Error('Missing audio file');
  return { src: path, rollbackToken, sourceRevision, created: true };
}

/**
 * Flip Echo reduction and/or Enhance voice on every clip as one undo step. All renders finish
 * first; if one fails or any clip changed meanwhile, no clip is touched and the files are deleted.
 */
export async function applyVoiceCleanup(options: {
  items: readonly TimelineItem[];
  patch: Partial<VoiceCleanup>;
  getState: () => TimelineState;
  getDoc: () => ProjectDoc;
  commands: Pick<EditorCommands, 'batch'>;
  /** Cancelled, or the editor that started this is gone: rejects, with no clip touched. */
  signal?: AbortSignal;
  rollback?: (receipt: AudioRenderReceipt) => Promise<unknown>;
}): Promise<VoiceCleanupOutcome> {
  const { patch, getState, getDoc, commands, signal, rollback = rollbackAudioRenderReceipt } = options;
  const doc = getDoc();
  const targets = options.items.flatMap((item) => {
    const before = voiceCleanupOf(item);
    const next = { ...before, ...patch };
    if (next.echoReduction === before.echoReduction && next.enhanceVoice === before.enhanceVoice) return [];
    return [{ item, next, snapshot: captureTimelineItemSource(item, doc.assets) }];
  });
  if (!targets.length) return 'applied';
  const tracks = getState().tracks;
  if (targets.some(({ item }) => tracks?.[item.track]?.locked)) return 'locked';

  const renders = new Map<string, VoiceCleanupReceipt>(); // pieces of one split clip share a render
  const receiptOf = new Map<string, VoiceCleanupReceipt>();
  let committed = false;
  try {
    for (const { item, next, snapshot } of targets) {
      if (!isOn(next)) continue;
      const body = JSON.stringify({
        src: snapshot.src, sourceRevision: snapshot.sourceRevision, ...next,
        ...(item.denoisedSrc && { wet: item.denoisedSrc, strength: item.denoiseStrength ?? 100 }),
      });
      const receipt = renders.get(body) ?? await renderVoiceCleanup(body, signal);
      renders.set(body, receipt);
      receiptOf.set(item.id, receipt);
    }
    signal?.throwIfAborted();
    const live = getState();
    const results = new Map(targets.map(({ item, snapshot }) => [item.id, receiptOf.get(item.id) ?? snapshot]));
    if (getDoc().activeTimelineId !== doc.activeTimelineId
      || validateTimelineItemSourceBatch(targets.map(({ snapshot }) => snapshot), live.items, getDoc().assets, results).status === 'stale') return 'stale';
    for (const { item } of targets) {
      const decision = evaluateAudioRenderCommit('setProcessedAudio', item, live, receiptOf.get(item.id));
      if (!decision.ok) return decision.reason === 'rejected' ? 'locked' : 'stale';
    }
    commands.batch(targets.map(({ item, next }) => {
      const src = receiptOf.get(item.id)?.src;
      return { type: 'setProcessedAudio' as const, id: item.id, src, voiceCleanup: src ? next : undefined };
    }), 'Voice cleanup');
    committed = true;
    return 'applied';
  } finally {
    if (!committed) await Promise.all([...renders.values()].map((receipt) => rollback(receipt)));
  }
}
