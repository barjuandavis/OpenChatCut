import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { NormalizeAudioControl } from './NormalizeAudioControl';
import type { NormalizeAudioControlProps } from './InspectorTypes';
import { activeEditorState, type ProjectDoc, type TimelineItem } from '../../editor/types';
import { useEditor } from '../../editor/store';
import { useEditorNormalizeAudio } from '../../editor/useEditorNormalizeAudio';
import { transferVerifyDoc } from '../../persist/projectTransferVerifyFixtures';

// Minimal DOM harness to test real React reconciliation on clip selection switches.
class MockNode {
  nodeType: number;
  nodeName: string;
  childNodes: MockNode[] = [];
  parentNode: MockNode | null = null;
  nodeValue = '';
  ownerDocument: MockDocument | null = null;
  constructor(nodeType: number, nodeName: string) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }
  appendChild(child: MockNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MockNode, ref: MockNode | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const index = ref ? this.childNodes.indexOf(ref) : -1;
    if (index === -1) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild(child: MockNode) {
    const index = this.childNodes.indexOf(child);
    if (index !== -1) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }
  get firstChild(): MockNode | null { return this.childNodes[0] ?? null; }
  get nextSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[index + 1] ?? null;
  }
}

class MockElement extends MockNode {
  tagName: string;
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  checked = false;
  indeterminate = false;
  disabled = false;
  value = '';
  constructor(tag: string, doc: MockDocument) {
    super(1, tag.toUpperCase());
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
  }
  setAttribute(key: string, value: string) { this.attributes[key] = String(value); }
  removeAttribute(key: string) { delete this.attributes[key]; }
  addEventListener() {}
  removeEventListener() {}
  get className() { return this.attributes.class ?? ''; }
  set className(value: string) { this.attributes.class = value; }
  set textContent(value: string) {
    const text = new MockNode(3, '#text');
    text.nodeValue = String(value);
    text.ownerDocument = this.ownerDocument;
    this.childNodes = [text];
  }
  get textContent(): string {
    return this.childNodes.map((child) => child instanceof MockElement ? child.textContent : child.nodeValue).join('');
  }
}

interface MockDocument {
  nodeType: number;
  documentElement: MockElement;
  activeElement: MockElement | null;
  createElement: (tag: string) => MockElement;
  createTextNode: (value: string) => MockNode;
  createComment: (value: string) => MockNode;
  addEventListener: () => void;
  removeEventListener: () => void;
}

function makeClip(id: string, normalizedAudioSrc?: string): TimelineItem {
  return {
    id,
    kind: 'video',
    name: `Clip ${id}`,
    track: 'V1',
    startFrame: 0,
    durationInFrames: 60,
    src: `/media/uploads/${id}.mp4`,
    volume: 1,
    normalizedAudioSrc,
  };
}

function idleControl(overrides: Partial<NormalizeAudioControlProps> = {}): NormalizeAudioControlProps {
  return {
    busy: false,
    total: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    cancelling: false,
    error: null,
    onToggle: async () => undefined,
    onCancel: () => undefined,
    ...overrides,
  };
}

// 1. Regression: AudioTab must not give NormalizeAudioControl and Vst3Control colliding sibling keys.
{
  const inspectorSource = readFileSync(new URL('./InspectorContent.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(
    inspectorSource,
    /<NormalizeAudioControl\s+key=\{item\.id\}/,
    'NormalizeAudioControl must not share key={item.id} with sibling controls in AudioTab',
  );
  assert.match(
    inspectorSource,
    /<Vst3Control\s+key=\{`vst3:\$\{item\.id\}`\}/,
    'Vst3Control must use a namespaced key so sibling keys never collide',
  );
}

// 2. Real React reconciliation test: switching from normalized clip to unnormalized clips leaves exactly 1 checkbox and 0 key warnings.
{
  const doc: MockDocument = {
    nodeType: 9,
    documentElement: null as unknown as MockElement,
    activeElement: null,
    createElement: (tag) => new MockElement(tag, doc),
    createTextNode: (value) => {
      const text = new MockNode(3, '#text');
      text.nodeValue = value;
      text.ownerDocument = doc;
      return text;
    },
    createComment: (value) => {
      const comment = new MockNode(8, '#comment');
      comment.nodeValue = value;
      comment.ownerDocument = doc;
      return comment;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  doc.documentElement = new MockElement('html', doc);

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevNode = globalThis.Node;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  const prevConsoleError = console.error;
  const prevFetch = globalThis.fetch;
  const consoleErrors: string[] = [];

  try {
    Object.assign(globalThis, {
      window: globalThis,
      document: doc,
      HTMLElement: MockElement,
      HTMLIFrameElement: class {},
      Node: MockNode,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(' '));
    };

    const container = new MockElement('div', doc);
    const root = createRoot(container as unknown as Element);
    const clips = [
      makeClip('clip_1', '/media/uploads/norm-1.wav'),
      makeClip('clip_2'),
      makeClip('clip_3'),
    ];
    const control = idleControl();

    const countNormalizeHeads = (node: MockNode): number => {
      let count = node instanceof MockElement && node.className === 'cc-bg-fill-head' ? 1 : 0;
      for (const child of node.childNodes) count += countNormalizeHeads(child);
      return count;
    };

    for (const clip of clips) {
      act(() => {
        root.render(
          <div className="cc-insp-groups">
            <>
              <NormalizeAudioControl items={[clip]} control={control} />
              <div className="cc-insp-section">Volume</div>
              <div key={`vst3:${clip.id}`} />
            </>
          </div>,
        );
      });
      assert.equal(countNormalizeHeads(container), 1, `exactly 1 Normalize audio control must remain after switching to ${clip.id}`);
    }

    // Also verify multi-clip selection sets indeterminate=true on mixed selection.
    act(() => {
      root.render(
        <div className="cc-insp-groups">
          <NormalizeAudioControl items={clips} control={control} />
        </div>,
      );
    });
    assert.equal(countNormalizeHeads(container), 1, 'multi-clip selection must render exactly 1 Normalize audio control');
    const findCheckbox = (node: MockNode): MockElement | null => {
      if (node instanceof MockElement && node.tagName === 'INPUT') return node;
      for (const child of node.childNodes) {
        const found = findCheckbox(child);
        if (found) return found;
      }
      return null;
    };
    const checkbox = findCheckbox(container);
    assert.ok(checkbox, 'checkbox input must be rendered');
    assert.equal(checkbox.indeterminate, true, 'mixed multi-clip selection must set checkbox.indeterminate = true');

    // The whole loop: an extended clip stays checked, renders again by itself, and undo is not trapped by it.
    const fresh: string[] = [];
    let renderFails = false;
    let held: Promise<void> | undefined;
    globalThis.fetch = (async (url: unknown) => {
      if (url !== '/api/normalize-audio') return Response.json({});
      fresh.push(`/media/uploads/fresh-${fresh.length + 1}.m4a`);
      const path = fresh.at(-1);
      await held;
      return renderFails ? new Response(null, { status: 422 }) : Response.json({ path, rollbackToken: 'tok' });
    }) as typeof fetch;
    const project: ProjectDoc = structuredClone(transferVerifyDoc);
    const clipId = activeEditorState(project).items[0]!.id;
    Object.assign(project.timelines.find(({ id }) => id === project.activeTimelineId)!.items[0]!, {
      kind: 'video', src: '/media/uploads/a.mp4', durationInFrames: 60, normalizedAudioSrc: '/media/uploads/first.m4a',
    });
    let editor!: ReturnType<typeof useEditor>;
    const translate = ((text: string) => text) as Parameters<typeof useEditorNormalizeAudio>[0]['t'];
    function Harness() {
      editor = useEditor(project);
      const stateRef = useRef(editor.state);
      const docRef = useRef(editor.doc);
      stateRef.current = editor.state;
      docRef.current = editor.doc;
      const live = useEditorNormalizeAudio({ state: editor.state, stateRef, docRef, commands: editor.commands,
        projectId: 'p', timelineId: editor.doc.activeTimelineId, selectionKey: clipId, t: translate });
      return <NormalizeAudioControl items={editor.state.items.slice(0, 1)} control={live} />;
    }
    const settle = (edit: () => void) => act(async () => { edit(); await new Promise((resolve) => { setTimeout(resolve, 20); }); });
    const audioSrc = () => editor.state.items[0]!.normalizedAudioSrc;
    const isChecked = () => findCheckbox(container)!.checked;

    await settle(() => root.render(<Harness />));
    assert.deepEqual(fresh, [], 'an up-to-date clip is left alone');
    await settle(() => editor.commands.setItemTiming(clipId, { durationInFrames: 90 }));
    assert.equal(audioSrc(), '/media/uploads/fresh-1.m4a');
    assert.equal(isChecked(), true);
    await settle(() => editor.commands.undo());
    assert.equal(audioSrc(), '/media/uploads/first.m4a', 'one undo reverts the edit, not just the render');
    assert.equal(editor.canUndo, false);
    await settle(() => editor.commands.redo());
    assert.equal(audioSrc(), '/media/uploads/fresh-1.m4a', 'redo needs no new render');

    renderFails = true;
    await settle(() => editor.commands.setItemTiming(clipId, { durationInFrames: 120 }));
    assert.equal(audioSrc(), undefined);
    assert.equal(isChecked(), true, 'a failed render does not turn the setting off');
    assert.match(container.textContent, /Not applied to the latest edit yet/);
    const attempts = fresh.length;
    await settle(() => editor.commands.selectItem(null));
    assert.equal(fresh.length, attempts, 'a failed render is not hammered');
    renderFails = false;
    await settle(() => editor.commands.setItemTiming(clipId, { durationInFrames: 121 }));
    assert.equal(audioSrc(), fresh.at(-1), 'the next edit tries again');

    // Edits that keep the render valid while it is in flight must not cause a second one.
    const hold = () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = promise;
      return () => { held = undefined; resolve(); };
    };
    let release = hold();
    let before = fresh.length;
    await settle(() => editor.commands.setItemTiming(clipId, { durationInFrames: 130 }));
    await settle(() => editor.commands.setItemVolume(clipId, 0.5));
    await settle(release);
    assert.equal(fresh.length, before + 1, 'a volume change mid-render does not render twice');
    assert.equal(audioSrc(), fresh.at(-1));

    // A refresh that lands after an undo keeps the redo entries.
    release = hold();
    before = fresh.length;
    await settle(() => editor.commands.setItemTiming(clipId, { durationInFrames: 140 }));
    await settle(() => editor.commands.setItemVolume(clipId, 0.8));
    await settle(() => editor.commands.undo());
    await settle(release);
    assert.equal(fresh.length, before + 1);
    assert.equal(audioSrc(), fresh.at(-1));
    assert.equal(editor.canRedo, true, 'the refresh keeps redo');
    await settle(() => editor.commands.redo());
    assert.equal(editor.state.items[0]!.volume, 0.8);
    assert.equal(audioSrc(), fresh.at(-1), 'the redone version gets its render too');

    act(() => { root.unmount(); });
    assert.equal(
      consoleErrors.some((msg) => msg.includes('same key')),
      false,
      `must not emit React duplicate-key warnings, got: ${consoleErrors.join('\n')}`,
    );
  } finally {
    console.error = prevConsoleError;
    globalThis.fetch = prevFetch;
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      HTMLElement: prevHTMLElement,
      HTMLIFrameElement: prevHTMLIFrameElement,
      Node: prevNode,
      IS_REACT_ACT_ENVIRONMENT: prevAct,
    });
  }
}

// 3. Multi-clip mixed state, busy queue progress + Cancel button, cancelling state, and error alert markup.
{
  const mixedMarkup = renderToStaticMarkup(
    <NormalizeAudioControl
      items={[makeClip('c1', '/media/uploads/n1.wav'), makeClip('c2'), makeClip('c3')]}
      control={idleControl()}
    />,
  );
  assert.match(mixedMarkup, /1 of 3 clips normalized/);
  assert.doesNotMatch(mixedMarkup, /checked=""/, 'mixed selection checkbox is indeterminate, not checked');

  const busyMarkup = renderToStaticMarkup(
    <NormalizeAudioControl
      items={[makeClip('c1'), makeClip('c2'), makeClip('c3')]}
      control={idleControl({ busy: true, total: 3, completed: 1 })}
    />,
  );
  assert.match(busyMarkup, /Normalizing 2 of 3…/);
  assert.match(busyMarkup, />Cancel<\/button>/);
  assert.match(busyMarkup, /disabled=""/);

  const cancellingMarkup = renderToStaticMarkup(
    <NormalizeAudioControl
      items={[makeClip('c1'), makeClip('c2'), makeClip('c3')]}
      control={idleControl({ busy: true, total: 3, completed: 1, cancelling: true })}
    />,
  );
  assert.match(cancellingMarkup, /Cancelling… \(1\/3\)/);

  const errorMarkup = renderToStaticMarkup(
    <NormalizeAudioControl
      items={[makeClip('c1')]}
      control={idleControl({ error: 'Clip is locked or cannot be updated.' })}
    />,
  );
  assert.match(errorMarkup, /role="alert">Clip is locked or cannot be updated\./);
}

console.log('normalize-audio-control.verify: no duplicate checkbox on selection switch, re-render after an edit, multi-clip mixed/busy/cancel/error ok');
