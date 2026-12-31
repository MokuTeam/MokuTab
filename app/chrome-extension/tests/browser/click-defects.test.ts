import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  registerAgentTab,
  setAgentWindowId,
  unregisterAgentTab,
} from '@/entrypoints/background/agent-tab-registry';
import { computerTool } from '@/entrypoints/background/tools/browser/computer';
import { clickTool } from '@/entrypoints/background/tools/browser/interaction';
import { clickUid, HIT_FN } from '@/entrypoints/background/tools/browser/snapshot/element-actions';
import { SnapshotClickTool } from '@/entrypoints/background/tools/browser/snapshot/handlers';
import {
  assignUid,
  getTabUids,
  __resetUidStoreForTest,
} from '@/entrypoints/background/tools/browser/snapshot/uid-store';

const chromeAny = globalThis.chrome as any;

function pageFn<T>(src: string): (this: unknown, ...args: unknown[]) => T {
  return new Function(`return (${src});`)() as (this: unknown, ...args: unknown[]) => T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  parent: Node = document.body,
  id = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (id) node.id = id;
  parent.appendChild(node);
  return node;
}

describe('HIT_FN: what counts as the element itself', () => {
  const run = (target: Element, hit: unknown) =>
    pageFn<{ ok: boolean; cover?: string }>(HIT_FN).call(target, hit);
  /** What Chrome hands over for ::before and ::after: no Node, only its element. */
  const pseudo = (element: unknown) => ({ type: '::before', element });

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('accepts a pseudo-element of the element or of its child', () => {
    const button = el('button');
    const span = el('span', button);
    expect(run(button, pseudo(button)).ok).toBe(true);
    expect(run(button, pseudo(span)).ok).toBe(true);
  });

  it('still refuses a pseudo-element of another element, and names that element', () => {
    const button = el('button');
    const cover = el('div', document.body, 'cover');
    const r = run(button, pseudo(cover));
    expect(r.ok).toBe(false);
    expect(r.cover).toBe('div#cover::before');
  });

  it.each(['open', 'closed'] as const)(
    'accepts content slotted into a button in a shadow root (mode %s)',
    (mode) => {
      const host = el('div');
      const span = el('span', host);
      const root = host.attachShadow({ mode });
      const button = document.createElement('button');
      button.appendChild(document.createElement('slot'));
      root.appendChild(button);
      expect(run(button, span).ok).toBe(true);
    },
  );

  it('follows the shadow root of a slotted host', () => {
    const host = el('div');
    const child = el('div', host);
    const span = el('span', child.attachShadow({ mode: 'open' }));
    const button = el('button', host.attachShadow({ mode: 'closed' }));
    el('slot', button);
    expect(run(button, span).ok).toBe(true);
  });

  it('still refuses an element next to it', () => {
    const button = el('button');
    el('slot', button);
    expect(run(button, el('div')).ok).toBe(false);
  });
});

let nextTab = 700;
let tab: number;
let commands: Array<{ method: string; params: any }>;
let scroll: { x: number; y: number };
let hitUnavailable: boolean;
let moveOnHover: boolean;

const sent = (method: string) => commands.filter((c) => c.method === method).map((c) => c.params);
const textOf = (result: any): string =>
  result.content.map((block: any) => block.text ?? '').join('\n');

beforeEach(() => {
  tab = nextTab++;
  commands = [];
  scroll = { x: 0, y: 0 };
  hitUnavailable = false;
  moveOnHover = false;
  __resetUidStoreForTest();
  chromeAny.debugger.getTargets = vi.fn().mockResolvedValue([]);
  chromeAny.debugger.attach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.detach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.sendCommand = vi.fn(async (_target: any, method: string, params: any) => {
    commands.push({ method, params });
    switch (method) {
      case 'Runtime.evaluate':
        return { result: { value: 'visible' } };
      case 'DOM.resolveNode':
        return { object: { objectId: 'node' } };
      case 'Runtime.callFunctionOn': {
        const fn = String(params.functionDeclaration);
        if (fn.includes('isConnected')) return { result: { value: true } };
        if (fn.includes('pointerEvents: ')) return { result: { value: { tag: 'BUTTON' } } };
        return { result: { value: { ok: true } } };
      }
      case 'DOM.getContentQuads':
        if (moveOnHover && sent('Input.dispatchMouseEvent').length) {
          return { quads: [[200, 200, 240, 200, 240, 220, 200, 220]] };
        }
        return { quads: [[100, 200, 140, 200, 140, 220, 100, 220]] };
      case 'Page.getLayoutMetrics':
        return {
          cssVisualViewport: {
            clientWidth: 800,
            clientHeight: 600,
            pageX: scroll.x,
            pageY: scroll.y,
          },
        };
      case 'DOM.getNodeForLocation':
        if (hitUnavailable) throw new Error('No node found at given location');
        return { backendNodeId: 99 };
      default:
        return {};
    }
  });
  chromeAny.tabs.get = vi.fn(async (id: number) => ({
    id,
    windowId: 1,
    active: true,
    url: 'https://example.com/',
    status: 'complete',
  }));
  chromeAny.tabs.sendMessage = vi.fn(async () => ({ success: true, status: 'pong' }));
  chromeAny.scripting = { executeScript: vi.fn().mockResolvedValue([{ result: 1 }]) };
  chromeAny.windows = { get: vi.fn().mockResolvedValue({ id: 1, focused: true }) };
});

it('chrome_snapshot_click names the missed link without asking for another click', async () => {
  setAgentWindowId(1);
  registerAgentTab(tab);
  try {
    const uid = assignUid(await getTabUids(tab), 'main', 'unknown', 99);
    const url = 'https://example.com/next';
    chromeAny.windows.get.mockResolvedValueOnce({ state: 'minimized' });
    chromeAny.scripting.executeScript
      .mockResolvedValueOnce([{ documentId: 'doc' }])
      .mockResolvedValueOnce([{ result: { url, hop: 'blob:https://example.com/0' } }]);
    const result = await SnapshotClickTool.execute({ tabId: tab, uid, settle: false });
    expect(result.isError).toBe(false);
    expect(textOf(result)).toContain(`clicked uid=${uid}`);
    expect(textOf(result)).toContain('Do not click again');
    expect(textOf(result)).toContain(url);
  } finally {
    unregisterAgentTab(tab);
    setAgentWindowId(null);
  }
});

describe('uid click on a scrolled page', () => {
  it('keeps real mouse input at the viewport point under focus emulation', async () => {
    scroll.y = 1;
    chromeAny.windows.get = vi.fn().mockResolvedValue({ focused: false });
    const uid = assignUid(await getTabUids(tab), 'main', 'unknown', 99);
    await clickUid(tab, uid);
    expect(sent('Input.dispatchMouseEvent')[1]).toMatchObject({
      type: 'mousePressed',
      x: 120,
      y: 210,
    });
  });

  it('does not click through a cover when the hit test fails', async () => {
    scroll.y = 1400;
    hitUnavailable = true;
    const uid = assignUid(await getTabUids(tab), 'main', 'unknown', 99);
    await expect(clickUid(tab, uid)).rejects.toThrow();
    expect(sent('Input.dispatchMouseEvent')).toEqual([]);
    expect(
      sent('Runtime.callFunctionOn').some((p) => p.functionDeclaration.includes('pointerdown')),
    ).toBe(false);
  });

  it('looks for a cover where the element is in the document', async () => {
    scroll = { x: 30, y: 1400 };
    const state = await getTabUids(tab);
    const uid = assignUid(state, 'main', 'unknown', 99);
    await clickUid(tab, uid);
    expect(sent('DOM.getNodeForLocation')[0]).toMatchObject({ x: 150, y: 1610 });
    // Asked with this, Chrome names a layer that lets clicks through.
    expect(sent('DOM.getNodeForLocation')[0]).not.toHaveProperty('ignorePointerEventsNone');
    // Mouse input counts from the viewport: it does not move with the scroll.
    expect(sent('Input.dispatchMouseEvent')[1]).toMatchObject({ x: 120, y: 210 });
  });
});

describe('click at coordinates', () => {
  const click = () =>
    clickTool.execute({ tabId: tab, coordinates: { x: 170, y: 95 }, settle: false });
  const computer = (action: string) =>
    computerTool.execute({
      tabId: tab,
      action: action as any,
      coordinates: { x: 170, y: 95 },
      settle: false,
    });
  let doc: Document;
  let target: Element | null;

  beforeEach(() => {
    const win = el('iframe').contentWindow as any;
    doc = win.document;
    win.chrome = { ...chromeAny, dom: { openOrClosedShadowRoot: (el: Element) => el.shadowRoot } };
    win.eval(readFileSync('inject-scripts/click-helper.js', 'utf8'));
    const listener = chromeAny.runtime.onMessage.addListener.mock.calls.at(-1)[0];
    doc.elementFromPoint = () => target;
    target = doc.body.appendChild(doc.createElement('iframe'));
    chromeAny.tabs.sendMessage = vi.fn(
      (_id, message) => new Promise((resolve) => listener(message, null, resolve)),
    );
    chromeAny.scripting.executeScript = vi.fn(async ({ func, args }) => {
      if (!func) return [];
      return [{ result: await win.eval(`(${func})`)(...args) }];
    });
  });

  it.each(['left_click', 'right_click'])(
    'refuses %s on a background frame instead of clicking the frame or retrying with the debugger',
    async (action) => {
      chromeAny.windows.get = vi.fn().mockResolvedValue({ focused: false });
      const listener = vi.fn();
      target!.addEventListener('click', listener);
      const result = await computer(action);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/chrome_lease_tab/);
      expect(listener).not.toHaveBeenCalled();
      expect(sent('Input.dispatchMouseEvent')).toEqual([]);
    },
  );

  it.each(['double_click', 'triple_click'])(
    'keeps %s in a same-origin background frame',
    async (action) => {
      chromeAny.windows.get = vi.fn().mockResolvedValue({ focused: false });
      expect((await computer(action)).isError).toBe(false);
      const presses = sent('Input.dispatchMouseEvent').filter((p) => p.type === 'mousePressed');
      expect(presses).toHaveLength(action === 'double_click' ? 2 : 3);
    },
  );

  it('waits for a cross-site frame to paint before pressing the mouse', async () => {
    chromeAny.windows.get = vi.fn().mockResolvedValue({ focused: false });
    Object.defineProperty(target, 'contentDocument', { value: null });
    const paint = vi.fn((cb: FrameRequestCallback) => cb(0));
    doc.defaultView!.requestAnimationFrame = paint as any;
    expect((await computer('double_click')).isError).toBe(false);
    expect(paint).toHaveBeenCalledTimes(2);
    expect(sent('Input.dispatchMouseEvent')).toHaveLength(5);
  });

  it.each([
    ['left_click', 'left', 1],
    ['right_click', 'right', 2],
    ['double_click', 'left', 1],
    ['triple_click', 'left', 1],
  ] as const)('keeps %s when injection fails', async (action, button, buttons) => {
    chromeAny.tabs.sendMessage = vi.fn().mockRejectedValue(new Error('No receiver'));
    chromeAny.scripting.executeScript = vi.fn().mockRejectedValue(new Error('Cannot inject'));
    expect((await computer(action)).isError).toBe(false);
    expect(sent('Input.dispatchMouseEvent')[1]).toMatchObject({
      type: 'mousePressed',
      x: 170,
      y: 95,
      button,
      buttons,
    });
  });

  it('does not retry after injection if the message fails', async () => {
    chromeAny.tabs.sendMessage = vi.fn().mockRejectedValue(new Error('No receiver'));
    expect((await computer('left_click')).isError).toBe(true);
    expect(sent('Input.dispatchMouseEvent')).toEqual([]);
  });

  it('keeps real double clicks on a frame in the foreground', async () => {
    expect((await computer('double_click')).isError).toBe(false);
    const presses = sent('Input.dispatchMouseEvent').filter((p) => p.type === 'mousePressed');
    expect(presses.map((p) => p.clickCount)).toEqual([1, 2]);
  });

  it('refuses a frame for chrome_click_element too', async () => {
    const result = await click();
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('chrome_lease_tab');
  });

  it('lets a shadow link handle its own _blank click', async () => {
    target = el('div', doc.body);
    const root = target.attachShadow({ mode: 'open' });
    const link = el('a', root);
    link.target = '_blank';
    root.elementFromPoint = () => link;
    const handler = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener('click', handler);
    expect((await click()).isError).toBe(false);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('refuses an empty point', async () => {
    target = null;
    expect((await click()).isError).toBe(true);
  });

  it('clicks the shadow button itself and moves focus before the click', async () => {
    target = el('div', doc.body);
    const root = target.attachShadow({ mode: 'open' });
    const button = el('button', root);
    root.elementFromPoint = () => button;
    const listener = vi.fn(() => root.activeElement);
    button.addEventListener('click', listener);
    expect((await click()).isError).toBe(false);
    expect(listener).toHaveReturnedWith(button);
    expect(sent('Input.dispatchMouseEvent')).toEqual([]);
  });
});
