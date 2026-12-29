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
let win: any;
let link: HTMLAnchorElement;
let prevented: boolean;

beforeEach(() => {
  __resetAgentTabRegistryForTest();
  setAgentWindowId(20);
  registerAgentTab(72);
  tab.active = false;
  api.tabs.get = vi.fn(async () => tab);
  api.windows = { get: vi.fn(async () => ({ focused: true })) };
  api.tabs.create = vi.fn(async () => ({ id: 88 }));
  api.debugger.getTargets = vi.fn().mockResolvedValue([]);
  const frame = document.createElement('iframe');
  document.body.append(frame);
  win = frame.contentWindow;
  win.chrome = api;
  Object.defineProperty(win, 'origin', { value: 'https://example.com', configurable: true });
  api.cookies = { getAll: vi.fn().mockResolvedValue([]) };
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
    url: 'https://example.com/changed',
  });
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

it('takes a same-origin link directly in the clicked frame, not the top document', async () => {
  Object.defineProperty(win, 'origin', { value: 'https://frame.test' });
  link.href = 'https://frame.test/next';
  await clickTool.execute({ tabId: 72, coordinates: { x: 8, y: 9 }, frameId: 9 });
  expect(api.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ url: link.href }));
  expect(api.cookies.getAll).not.toHaveBeenCalled();
  expect(api.scripting.executeScript.mock.calls[0][0].target).toEqual({ tabId: 72, frameIds: [9] });
});

it('opens an HTTPS sibling directly only with a shared domain cookie', async () => {
  link.href = 'https://sub.example.com/next';
  api.cookies.getAll.mockResolvedValue([{ domain: '.example.com', hostOnly: false }]);
  await click();
  expect(api.cookies.getAll).toHaveBeenCalledWith({ url: link.href });
  expect(api.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ url: link.href }));
});

it.each(['unproven', 'host only', 'different domain', 'non HTTPS', 'lookup failed'])(
  'uses a cross-site hop (%s), waits for commit and reports only the destination',
  async (kind) => {
    link.href = 'https://sub.example.com/next?q=one&n=2#end';
    if (kind === 'host only')
      api.cookies.getAll.mockResolvedValue([{ domain: 'example.com', hostOnly: true }]);
    if (kind === 'different domain') {
      Object.defineProperty(win, 'origin', { value: 'https://notexample.com' });
      api.cookies.getAll.mockResolvedValue([{ domain: '.example.com', hostOnly: false }]);
    }
    if (kind === 'non HTTPS') {
      Object.defineProperty(win, 'origin', { value: 'http://example.com' });
      api.cookies.getAll.mockResolvedValue([{ domain: '.example.com', hostOnly: false }]);
    }
    if (kind === 'lookup failed') api.cookies.getAll.mockRejectedValue(new Error('unavailable'));
    let committed = false;
    api.tabs.get.mockImplementation(async (id: number) => {
      if (id !== 88) return tab;
      const update = api.tabs.onUpdated.addListener.mock.calls.at(-1)[0];
      setTimeout(() => {
        committed = true;
        update(id, { url: link.href });
      }, 10);
      return { id, url: 'data:text/html,wait', pendingUrl: link.href };
    });
    const result = await click();
    const { url } = api.tabs.create.mock.calls[0][0];
    expect(decodeURIComponent(url)).toBe(
      `data:text/html,<script>location.replace(${JSON.stringify(link.href)})</script>`,
    );
    expect(committed).toBe(true);
    expect(JSON.parse((result.content[0] as any).text).page.new_tabs).toEqual([
      { tabId: 88, url: link.href },
    ]);
  },
);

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

it('stops waiting for an uncommitted hop at one second', async () => {
  vi.useFakeTimers();
  try {
    link.href = 'https://other.test/next';
    api.tabs.get.mockImplementation((id: number) =>
      id === 88 ? new Promise(() => {}) : Promise.resolve(tab),
    );
    const done = vi.fn();
    const pending = clickTool
      .execute({ tabId: 72, coordinates: { x: 8, y: 9 }, settle: false })
      .then(done);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledOnce();
    await pending;
    expect(api.tabs.onUpdated.removeListener).toHaveBeenCalledWith(
      api.tabs.onUpdated.addListener.mock.calls.at(-1)[0],
    );
  } finally {
    vi.useRealTimers();
  }
});
