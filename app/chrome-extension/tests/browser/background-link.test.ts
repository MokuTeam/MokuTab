import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { markTabHeld, clearHeldTabs } from '@/entrypoints/background/held-tabs';
import { withBackgroundLink } from '@/entrypoints/background/tools/browser/background-link';
import { clickTool } from '@/entrypoints/background/tools/browser/interaction';
import {
  __resetAgentTabRegistryForTest,
  registerAgentTab,
  releaseAgentTabOwnership,
  setAgentWindowId,
} from '@/entrypoints/background/agent-tab-registry';

const api = chrome as any;
const tab = {
  id: 72,
  windowId: 20,
  active: false,
  url: 'https://example.com/',
  status: 'complete',
};
const click = () => clickTool.execute({ tabId: tab.id, coordinates: { x: 8, y: 9 } });
/** Chrome tells every listener of an event. */
const tell = (event: any, ...args: unknown[]) =>
  event.addListener.mock.calls.forEach(([listener]: any[]) => listener(...args));
const arrives = (id = 88) => tell(api.tabs.onUpdated, id, { url: link.href });
const fails = () =>
  tell(api.webNavigation.onErrorOccurred, {
    tabId: 88,
    frameId: 0,
    url: 'blob:https://example.com/0',
    error: 'net::ERR_FILE_NOT_FOUND',
  });
let win: any;
let link: HTMLAnchorElement;
let prevented: boolean;
/** The pages on the way that the clicked page made, by address. */
let hops: Map<string, string>;
/** Where the tab that was created goes on to. */
function goal(): string | undefined {
  const { url } = api.tabs.create.mock.calls[0][0];
  const html = new DOMParser().parseFromString(hops.get(url) ?? '', 'text/html');
  return html
    .querySelector<HTMLMetaElement>('meta[http-equiv=refresh]')
    ?.content.replace('0;url=', '');
}

beforeEach(() => {
  __resetAgentTabRegistryForTest();
  setAgentWindowId(20);
  registerAgentTab(72);
  tab.active = false;
  api.tabs.get = vi.fn(async () => tab);
  api.windows = { get: vi.fn(async () => ({ focused: true })) };
  api.tabs.create = vi.fn(async () => {
    arrives();
    return { id: 88 };
  });
  api.tabs.remove = vi.fn(async () => {});
  api.webNavigation.onErrorOccurred = { addListener: vi.fn(), removeListener: vi.fn() };
  api.runtime.sendMessage = vi.fn().mockResolvedValue(undefined);
  api.debugger.getTargets = vi.fn().mockResolvedValue([]);
  const frame = document.createElement('iframe');
  document.body.append(frame);
  win = frame.contentWindow;
  win.chrome = api;
  Object.defineProperty(win, 'origin', { value: 'https://example.com', configurable: true });
  hops = new Map();
  win.Blob = class {
    constructor(
      readonly parts: string[],
      readonly options: { type: string },
    ) {}
  };
  win.URL.createObjectURL = (blob: { parts: string[]; options: { type: string } }) => {
    expect(blob.options.type).toBe('text/html');
    const url = `blob:${win.origin}/${hops.size}`;
    hops.set(url, blob.parts.join(''));
    return url;
  };
  win.document.body.innerHTML =
    '<a target="_blank" href="https://example.com/next"><span>Go</span></a>';
  link = win.document.querySelector('a')!;
  win.document.elementFromPoint = () => link.firstElementChild;
  prevented = false;
  win.eval(readFileSync('inject-scripts/click-helper.js', 'utf8'));
  const listener = api.runtime.onMessage.addListener.mock.calls.at(-1)[0];
  api.tabs.sendMessage = vi.fn(
    (_id, message) => new Promise((resolve) => listener(message, null, resolve)),
  );
  api.scripting = {
    executeScript: vi.fn(async ({ func, args }: any) => [
      {
        documentId: 'doc',
        result: func?.name === 'waitDomQuietInPage' ? {} : win.eval(`(${func})`)(...args),
      },
    ]),
  };
  const dispatch = win.EventTarget.prototype.dispatchEvent;
  vi.spyOn(win.EventTarget.prototype, 'dispatchEvent').mockImplementation(function (
    this: EventTarget,
    e: any,
  ) {
    const result = dispatch.call(this, e);
    if (e.type === 'click') prevented = !result;
    return result;
  });
});

afterEach(() => {
  clearHeldTabs();
  vi.restoreAllMocks();
  __resetAgentTabRegistryForTest();
  document.body.innerHTML = '';
});

it('takes the final link after window handlers and reports the inactive tab', async () => {
  const handler = vi.fn((event: MouseEvent) => {
    expect(event.defaultPrevented || event.metaKey || event.ctrlKey).toBe(false);
    link.href = 'https://example.com/changed';
  });
  win.addEventListener('click', handler, { once: true });
  const result = await click();
  expect(handler).toHaveBeenCalledOnce();
  expect(api.tabs.create).toHaveBeenCalledWith({
    windowId: 20,
    openerTabId: 72,
    active: false,
    url: 'blob:https://example.com/0',
  });
  expect(goal()).toBe('https://example.com/changed');
  expect(prevented).toBe(true);
  expect(result.opened_tab_ids).toEqual([88]);
  expect(JSON.parse((result.content[0] as any).text).page.new_tabs).toEqual([
    { tabId: 88, url: 'https://example.com/changed' },
  ]);
});

it('keeps an intercepted URL if the reply arrives after the listener deadline', async () => {
  vi.useFakeTimers();
  try {
    win.setTimeout = setTimeout;
    win.clearTimeout = clearTimeout;
    const send = api.tabs.sendMessage;
    api.tabs.sendMessage = async (id: number, message: any) => {
      const result = await send(id, message);
      if (message.action === 'clickElement') vi.advanceTimersByTime(3000);
      return result;
    };
    await clickTool.execute({ tabId: 72, coordinates: { x: 8, y: 9 }, settle: false });
    expect(prevented).toBe(true);
    expect(api.tabs.create).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('respects cancellation by the page', async () => {
  win.addEventListener('click', (e: Event) => e.preventDefault(), { once: true });
  expect((await click()).isError).toBe(false);
  expect(prevented).toBe(true);
  expect(api.tabs.create).not.toHaveBeenCalled();
});

it.each([
  'front',
  'released',
  'held',
  'moved',
  'opener',
  'download',
  'named',
  'other protocol',
  'modified',
])('keeps native behavior: %s', async (kind) => {
  if (kind === 'front') tab.active = true;
  if (kind === 'held') markTabHeld(72, true);
  if (kind === 'moved') setAgentWindowId(21);
  if (kind === 'released') releaseAgentTabOwnership(72);
  if (kind === 'opener') link.rel = 'opener';
  if (kind === 'download') link.download = 'file';
  if (kind === 'named') link.target = 'frame';
  if (kind === 'other protocol') link.href = 'mailto:user@example.com';
  const result =
    kind === 'modified'
      ? await clickTool.execute({
          tabId: 72,
          coordinates: { x: 8, y: 9 },
          modifiers: { metaKey: true },
        })
      : await click();
  expect(result.isError).toBe(false);
  expect(prevented).toBe(false);
  expect(api.tabs.create).not.toHaveBeenCalled();
});

it('leaves a link that is editable to Chrome', async () => {
  Object.defineProperty(link, 'isContentEditable', { value: true });
  expect((await click()).isError).toBe(false);
  expect(prevented).toBe(false);
  expect(api.tabs.create).not.toHaveBeenCalled();
});

it.each([
  '<input type="checkbox">',
  '<input type="radio">',
  '<input>',
  '<select></select>',
  '<textarea></textarea>',
  '<button><span>Go</span></button>',
  '<details><summary>More</summary></details>',
  '<details>More</details>',
  '<video controls></video>',
  '<audio controls></audio>',
  '<label for="box">Check</label>',
])('leaves activation inside the link to Chrome: %s', async (html) => {
  link.innerHTML = html;
  const box = win.document.createElement('input');
  box.type = 'checkbox';
  box.id = 'box';
  link.after(box);
  const target = link.querySelector('span, summary') ?? link.firstElementChild!;
  win.document.elementFromPoint = () => target;
  const handler = vi.fn();
  target.addEventListener('click', handler);
  expect((await click()).isError).toBe(false);
  expect(handler).toHaveBeenCalledOnce();
  expect(prevented).toBe(false);
  expect(api.tabs.create).not.toHaveBeenCalled();
  if (target.matches('[type=checkbox], [type=radio]')) {
    expect((target as HTMLInputElement).checked).toBe(true);
  }
  if (target.matches('label')) expect(box.checked).toBe(true);
});

it('does not dispatch a synthetic click inside a disabled button in a link', async () => {
  link.innerHTML = '<button disabled><span>Go</span></button>';
  win.document.elementFromPoint = () => link.querySelector('span');
  const handler = vi.fn();
  link.addEventListener('click', handler);
  expect((await click()).isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
  expect(api.tabs.create).not.toHaveBeenCalled();
});

it.each(['open', 'closed'] as const)(
  'leaves a checkbox inside a shadow root to Chrome (mode %s)',
  async (mode) => {
    const host = link.firstElementChild!;
    const root = host.attachShadow({ mode });
    root.innerHTML = '<input type="checkbox">';
    const input = root.querySelector('input')!;
    root.elementFromPoint = () => input;
    win.chrome = {
      ...api,
      dom: { openOrClosedShadowRoot: (el: Element) => (el === host ? root : null) },
    };
    expect((await click()).isError).toBe(false);
    expect(input.checked).toBe(true);
    expect(api.tabs.create).not.toHaveBeenCalled();
  },
);

it('takes a link through an ordinary custom element', async () => {
  link.innerHTML = '<x-title role="button">Go</x-title>';
  await click();
  expect(prevented).toBe(true);
  expect(api.tabs.create).toHaveBeenCalledOnce();
});

it('honors a window veto installed by the target itself', async () => {
  link.onclick = () =>
    win.addEventListener('click', (e: Event) => e.preventDefault(), { once: true });
  expect((await click()).isError).toBe(false);
  expect(prevented).toBe(true);
  expect(api.tabs.create).not.toHaveBeenCalled();
});

it('takes the base target and leaves no interception on the next click', async () => {
  link.removeAttribute('target');
  win.document.head.innerHTML = '<base target="_BLANK">';
  link.rel = 'noopener noreferrer';
  await click();
  expect(api.tabs.create).toHaveBeenCalledOnce();
  releaseAgentTabOwnership(72);
  await click();
  expect(prevented).toBe(false);
  expect(api.tabs.create).toHaveBeenCalledOnce();
});

it('does not open a tab after ownership changes during dispatch', async () => {
  link.onclick = () => releaseAgentTabOwnership(72);
  await click();
  expect(api.tabs.create).not.toHaveBeenCalled();
});

it.each(['navigation', 'restored window'])('reports a taken link lost to %s', async (cause) => {
  if (cause === 'navigation') {
    api.runtime.sendMessage.mockImplementationOnce(async (message: unknown) => {
      tell(api.runtime.onMessage, message, { tab, documentId: 'doc' });
    });
    const execute = api.scripting.executeScript;
    api.scripting.executeScript = async (call: any) =>
      call.target.documentIds ? [] : execute(call);
  } else {
    tab.active = true;
    api.windows.get.mockResolvedValueOnce({ state: 'minimized' });
  }
  const result = await clickTool.execute({ tabId: 72, coordinates: { x: 8, y: 9 }, settle: false });
  expect(prevented).toBe(true);
  expect(api.tabs.create).not.toHaveBeenCalled();
  expect(result.isError).toBe(false);
  expect(JSON.parse((result.content[0] as any).text).message).toContain('link did not open');
  const messages = api.runtime.onMessage;
  expect(messages.removeListener).toHaveBeenCalledWith(messages.addListener.mock.calls.at(-1)[0]);
});

it.each(['window check', 'creation', 'fallback'])('keeps the click if %s fails', async (step) => {
  const failure = new Error('Window closed');
  if (step === 'window check') {
    tab.active = true;
    api.windows.get.mockResolvedValueOnce({ state: 'minimized' }).mockRejectedValueOnce(failure);
  } else {
    if (step === 'fallback') {
      api.tabs.create.mockImplementationOnce(async () => {
        fails();
        return { id: 88 };
      });
    }
    api.tabs.create.mockRejectedValueOnce(failure);
  }
  const result = await clickTool.execute({ tabId: 72, coordinates: { x: 8, y: 9 }, settle: false });
  expect(prevented).toBe(true);
  expect(result.isError).toBe(false);
  const reply = JSON.parse((result.content[0] as any).text);
  expect(reply.success).toBe(true);
  expect(reply.message).toContain('Do not click again');
  expect(reply.message).toContain(link.href);
  expect(result.opened_tab_ids).toBeUndefined();
});

it('hears a late interception when collection rejects after navigation', async () => {
  const execute = api.scripting.executeScript;
  api.scripting.executeScript = async (call: any) => {
    if (!call.target.documentIds) return execute(call);
    const [message] = api.runtime.sendMessage.mock.calls.at(-1);
    setTimeout(() => tell(api.runtime.onMessage, message, { tab, documentId: 'doc' }), 20);
    throw new Error('Document gone');
  };
  vi.useFakeTimers();
  try {
    const pending = clickTool.execute({ tabId: 72, coordinates: { x: 8, y: 9 }, settle: false });
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(prevented).toBe(true);
    expect(api.tabs.create).not.toHaveBeenCalled();
    expect(result.isError).toBe(false);
    expect(JSON.parse((result.content[0] as any).text).message).toContain('Do not click again');
  } finally {
    vi.useRealTimers();
  }
});

it('does not report a lost link just because the page changed', async () => {
  link.removeAttribute('target');
  const execute = api.scripting.executeScript;
  api.scripting.executeScript = async (call: any) => (call.target.documentIds ? [] : execute(call));
  const result = await clickTool.execute({ tabId: 72, coordinates: { x: 8, y: 9 }, settle: false });
  expect(prevented).toBe(false);
  expect(JSON.parse((result.content[0] as any).text).message).toBe('Element clicked successfully');
});

it('makes the step on the way in the clicked frame, not in the top document', async () => {
  Object.defineProperty(win, 'origin', { value: 'https://frame.test' });
  await clickTool.execute({ tabId: 72, coordinates: { x: 8, y: 9 }, frameId: 9 });
  expect(api.tabs.create.mock.calls[0][0].url).toBe('blob:https://frame.test/0');
  expect(api.scripting.executeScript.mock.calls[0][0].target).toEqual({ tabId: 72, frameIds: [9] });
});

// Chrome sends Strict cookies along with an address that an extension opens,
// even to another site at the end of a redirect.
it.each([
  'https://example.com/go?to=https://other.test/',
  'https://other.test/a?q=one&n=2&quot;=%22"\'<b>#end',
])('never opens the address of a link itself: %s', async (href) => {
  link.href = href;
  await click();
  expect(api.tabs.create.mock.calls[0][0].url).toMatch(/^blob:https:\/\/example\.com\//);
  expect(goal()).toBe(link.href);
});

it.each(['before', 'after'])(
  'opens the link without Strict cookies when the clicked page is gone (told %s the tab)',
  async (when) => {
    api.tabs.create
      .mockImplementationOnce(async () => {
        if (when === 'before') fails();
        else setTimeout(fails, 5);
        return { id: 88 };
      })
      .mockImplementationOnce(async () => {
        arrives(89);
        return { id: 89 };
      });
    expect((await click()).opened_tab_ids).toEqual([89]);
    expect(api.tabs.remove.mock.calls).toEqual([[88]]);
    const { url, ...rest } = api.tabs.create.mock.calls[1][0];
    expect(rest).toEqual({ windowId: 20, openerTabId: 72, active: false });
    expect(decodeURIComponent(url)).toBe(
      `data:text/html,<script>location.replace(${JSON.stringify(link.href)})</script>`,
    );
  },
);

it('opens the link once when Chrome calls the hop aborted that the tab has left', async () => {
  api.tabs.create.mockImplementationOnce(async () => {
    const hop = { tabId: 88, frameId: 0, url: 'blob:https://example.com/0' };
    tell(api.webNavigation.onErrorOccurred, { ...hop, error: 'net::ERR_ABORTED' });
    setTimeout(arrives, 5);
    return { id: 88 };
  });
  expect((await click()).opened_tab_ids).toEqual([88]);
  expect(api.tabs.create).toHaveBeenCalledOnce();
});

it('waits for the real page and reports only that', async () => {
  let arrived = false;
  api.tabs.create.mockImplementationOnce(async () => {
    setTimeout(() => {
      arrived = true;
      arrives();
    }, 10);
    return { id: 88, url: 'blob:https://example.com/0' };
  });
  const result = await click();
  expect(arrived).toBe(true);
  expect(JSON.parse((result.content[0] as any).text).page.new_tabs).toEqual([
    { tabId: 88, url: link.href },
  ]);
});

it.each(['inactive', 'active', 'consumed'])(
  'checks user activation when taking the DOM snapshot click: %s',
  async (state) => {
    const activation = { isActive: state !== 'inactive' };
    Object.defineProperty(win.navigator, 'userActivation', { value: activation });
    if (state === 'consumed') win.addEventListener('click', () => (activation.isActive = false));
    await withBackgroundLink(72, { x: 8, y: 9, dom: true }, async () => {
      link.dispatchEvent(new win.MouseEvent('mouseup', { bubbles: true, clientX: 8, clientY: 9 }));
      link.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(prevented).toBe(activation.isActive);
    expect(api.tabs.create).toHaveBeenCalledTimes(activation.isActive ? 1 : 0);
  },
);

it('uses the base target for an empty link target', async () => {
  link.target = '';
  win.document.head.innerHTML = '<base target="_blank">';
  await click();
  expect(api.tabs.create).toHaveBeenCalledOnce();
});

it('leaves oversized URLs to Chrome', async () => {
  link.href = `https://example.com/${'x'.repeat(500_000)}`;
  await click();
  expect(prevented).toBe(false);
  expect(api.tabs.create).not.toHaveBeenCalled();
});

it.each(['closes', 'stays on the hop'])('stops waiting when the tab %s', async (what) => {
  vi.useFakeTimers();
  try {
    api.tabs.create.mockImplementationOnce(async () => {
      if (what === 'closes') setTimeout(() => tell(api.tabs.onRemoved, 88), 50);
      return { id: 88 };
    });
    const done = vi.fn();
    const pending = clickTool
      .execute({ tabId: 72, coordinates: { x: 8, y: 9 }, settle: false })
      .then(done);
    const limit = what === 'closes' ? 50 : 1000;
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledOnce();
    await pending;
    for (const event of [api.tabs.onUpdated, api.tabs.onRemoved, api.webNavigation.onErrorOccurred])
      expect(event.removeListener).toHaveBeenCalledWith(event.addListener.mock.calls.at(-1)[0]);
  } finally {
    vi.useRealTimers();
  }
});
