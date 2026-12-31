import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const focusListeners = vi.hoisted(() => {
  const listeners: Array<(windowId: number) => void> = [];
  (globalThis as any).chrome.windows = {
    onFocusChanged: { addListener: (listener: any) => listeners.push(listener) },
  };
  return listeners;
});

import { __resetAgentWindowForTest, openAgentTab } from '@/entrypoints/background/agent-tabs';
import {
  __resetAgentTabRegistryForTest,
  AGENT_WINDOW_KEY,
  AGENT_WINDOW_PLACEHOLDER_URL,
  isReleasedAgentTab,
  listAgentTabIds,
  registerAgentTab,
  releaseAgentTabOwnership,
} from '@/entrypoints/background/agent-tab-registry';
import {
  __resetBeforeUnloadStateForTest,
  isTakenByPerson,
} from '@/entrypoints/background/tools/browser/dialog-tracker';
import { appendPageReport, runWithSettle } from '@/entrypoints/background/tools/browser/settle';

/**
 * Chrome on macOS opens a link from another app in the minimized agents window,
 * and unfolds that window, when it has no other window on the screen or when the
 * app opens the link in the background.
 */

const chromeAny = globalThis.chrome as any;
const listenersOf = (event: any) =>
  event.addListener.mock.calls.map(([listener]: any[]) => listener);
const created = listenersOf(chromeAny.tabs.onCreated);
const detached = listenersOf(chromeAny.tabs.onDetached);
const removed = listenersOf(chromeAny.tabs.onRemoved);

const AGENTS = 900;
const FIRST = 10;
const LAST = 20;
const LINK = 950;

let windows: Map<number, any>;
let moves: string[];

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
const focus = (id: number) => focusListeners.forEach((listener) => listener(id));

/** Chrome puts a link from another app into the agents window. */
async function openLink(extra = {}, listeners = created) {
  windows.get(AGENTS).state = 'normal';
  const tab = {
    id: LINK,
    windowId: AGENTS,
    active: true,
    openerTabId: 901,
    pendingUrl: 'https://example.com/',
    url: '',
    ...extra,
  };
  for (const listener of listeners) listener(tab);
  await flush();
}

beforeEach(async () => {
  moves = [];
  windows = new Map<number, any>([
    [FIRST, { id: FIRST, type: 'normal', state: 'minimized', incognito: false }],
    [LAST, { id: LAST, type: 'normal', state: 'minimized', incognito: false }],
  ]);
  const session = {};
  chromeAny.storage.session = {
    get: vi.fn(async () => ({ ...session })),
    set: vi.fn(async (values: object) => void Object.assign(session, values)),
  };
  chromeAny.storage.local.get.mockResolvedValue({});
  chromeAny.scripting = { executeScript: vi.fn().mockResolvedValue([]) };
  Object.assign(chromeAny.windows, {
    create: vi.fn(async (options: any) => {
      if (options.tabId !== undefined) {
        moves.push(`tab ${options.tabId} to a new window`);
        return { id: 30, state: 'normal' };
      }
      windows.set(AGENTS, {
        id: AGENTS,
        type: 'normal',
        state: 'minimized',
        focused: true,
        incognito: false,
        tabs: [{ id: 901, url: AGENT_WINDOW_PLACEHOLDER_URL }, { id: 902 }],
      });
      return { id: AGENTS, state: 'minimized', tabs: [{ id: 901 }] };
    }),
    get: vi.fn(async (id: number) => {
      if (!windows.has(id)) throw new Error('No window with id');
      return { ...windows.get(id) };
    }),
    getAll: vi.fn(async () => [...windows.values()]),
    update: vi.fn(async (id: number, change: any) => {
      moves.push(`window ${id} ${JSON.stringify(change)}`);
      Object.assign(windows.get(id), change.state ? { state: change.state } : {});
    }),
  });
  chromeAny.tabs.create = vi.fn().mockResolvedValue({ id: 902 });
  chromeAny.tabs.get = vi.fn(async (id: number) => ({ id, windowId: AGENTS }));
  chromeAny.tabs.update = vi.fn(async (id: number) => void moves.push(`tab ${id} in front`));
  chromeAny.tabs.move = vi.fn(async (id: number, { windowId }: any) => {
    moves.push(`tab ${id} to window ${windowId}`);
    for (const listener of detached) listener(id, { oldWindowId: AGENTS });
  });
  chromeAny.debugger.getTargets = vi.fn().mockResolvedValue([]);
  chromeAny.debugger.attach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.detach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.sendCommand = vi.fn().mockResolvedValue({});
  await openAgentTab({ url: 'https://agent.example/' });
  moves = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await __resetBeforeUnloadStateForTest();
  __resetAgentWindowForTest();
  __resetAgentTabRegistryForTest();
});

describe('a link from another app that lands in the agents window', () => {
  it('goes to the window the person used last, and the agents window is minimized again', async () => {
    focus(FIRST);
    focus(LAST);
    focus(-1);
    await openLink();
    expect(moves).toEqual([
      `tab ${LINK} to window ${LAST}`,
      `tab ${LINK} in front`,
      `window ${LAST} {"focused":true}`,
      `window ${AGENTS} {"state":"minimized"}`,
    ]);
  });

  it('is the tab of the person, not of an agent', async () => {
    await openLink();
    expect(listAgentTabIds()).not.toContain(LINK);
    expect(isReleasedAgentTab(LINK)).toBe(true);
    // The mark of a tab that a person took from an agent would keep agents out.
    expect(await isTakenByPerson(LINK)).toBe(false);
  });

  it.each([0, 500])('reports only the popup even if the link check takes %i ms', async (ms) => {
    vi.useFakeTimers();
    const popup = LINK + 1;
    const action = runWithSettle(901, async () => {
      const listeners = [...created, ...listenersOf(chromeAny.tabs.onCreated)];
      chromeAny.windows.get.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return windows.get(AGENTS);
      });
      await openLink({}, listeners);
      await openLink({ id: popup, pendingUrl: undefined }, listeners);
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(isReleasedAgentTab(LINK)).toBe(ms === 0);
    await vi.advanceTimersByTimeAsync(500);
    const { page } = await action;
    expect(isReleasedAgentTab(LINK)).toBe(true);
    const reply = appendPageReport(
      { content: [{ type: 'text', text: '{}' }], isError: false },
      page,
    );
    expect.soft(page?.new_tabs).toEqual([{ tabId: popup, url: '' }]);
    expect(reply.opened_tab_ids).toEqual([popup]);
  });

  it('omits a link the person closes before the action reports its popup', async () => {
    const popup = LINK + 1;
    const { page } = await runWithSettle(901, async () => {
      const listeners = [...created, ...listenersOf(chromeAny.tabs.onCreated)];
      await openLink({}, listeners);
      expect(isReleasedAgentTab(LINK)).toBe(true);
      for (const listener of removed) listener(LINK, { windowId: FIRST, isWindowClosing: false });
      expect(isReleasedAgentTab(LINK)).toBe(false);
      await openLink({ id: popup, pendingUrl: undefined }, listeners);
    });
    const reply = appendPageReport(
      { content: [{ type: 'text', text: '{}' }], isError: false },
      page,
    );
    expect.soft(page?.new_tabs).toEqual([{ tabId: popup, url: '' }]);
    expect(reply.opened_tab_ids).toEqual([popup]);
  });

  it('omits a popup handed to the person while the page settles', async () => {
    const { page } = await runWithSettle(901, async () => {
      const listeners = [...created, ...listenersOf(chromeAny.tabs.onCreated)];
      await openLink({ pendingUrl: undefined }, listeners);
      await openLink({ id: LINK + 1, pendingUrl: undefined }, listeners);
      chromeAny.scripting.executeScript.mockImplementationOnce(async () => {
        releaseAgentTabOwnership(LINK);
        return [];
      });
    });
    expect(isReleasedAgentTab(LINK)).toBe(true);
    expect(page?.new_tabs).toEqual([{ tabId: LINK + 1, url: '' }]);
  });

  it('gets a window of its own when the person has none', async () => {
    windows.delete(FIRST);
    windows.get(LAST).incognito = true;
    await openLink();
    expect(moves).toEqual([
      `tab ${LINK} to a new window`,
      `window ${AGENTS} {"state":"minimized"}`,
    ]);
  });

  it('activates a background link without focusing the window', async () => {
    windows.get(AGENTS).focused = false;
    await openLink();
    expect(moves).toEqual([
      `tab ${LINK} to window ${FIRST}`,
      `tab ${LINK} in front`,
      `window ${AGENTS} {"state":"minimized"}`,
    ]);
  });

  it('creates a window without taking focus for a background link', async () => {
    windows.get(AGENTS).focused = false;
    windows.delete(FIRST);
    windows.delete(LAST);
    await openLink();
    expect(chromeAny.windows.create).toHaveBeenCalledWith({ tabId: LINK, focused: false });
  });

  it('leaves an active tool tab with no opener registered to the agent', async () => {
    await openLink({ openerTabId: undefined });
    expect(moves).toEqual([]);
    expect(listAgentTabIds()).toContain(LINK);
    expect(isReleasedAgentTab(LINK)).toBe(false);
  });

  it('skips the last focused window if it was opened for an agent', async () => {
    windows.get(LAST).tabs = [{ id: 903 }, { id: 904 }];
    registerAgentTab(903);
    registerAgentTab(904);
    focus(LAST);
    await openLink();
    expect(moves[0]).toBe(`tab ${LINK} to window ${FIRST}`);
  });

  it("still goes to the person's window when an agent works in one tab of it", async () => {
    windows.get(LAST).tabs = [{ id: 21 }, { id: 902 }];
    focus(LAST);
    await openLink();
    expect(moves[0]).toBe(`tab ${LINK} to window ${LAST}`);
  });

  it('folds after each of two links while Chrome reports the unfolded window', async () => {
    const first = openLink();
    focus(AGENTS);
    for (let turn = 0; turn < 3; turn++) await Promise.resolve();
    await Promise.all([first, openLink({ id: LINK + 1 })]);
    expect(moves.filter((move) => move === `window ${AGENTS} {"state":"minimized"}`)).toHaveLength(
      2,
    );
  });

  it('does not fall back to an agent window when no personal window remains', async () => {
    windows.delete(LAST);
    windows.get(FIRST).tabs = [{ id: 903 }];
    registerAgentTab(903);
    await openLink();
    expect(chromeAny.windows.create).toHaveBeenCalledWith({ tabId: LINK, focused: true });
  });

  it('folds again when focus changes before the first minimize animation ends', async () => {
    await openLink();
    windows.get(AGENTS).state = 'normal';
    focus(FIRST);
    await flush();
    moves = [];
    await openLink({ id: LINK + 1 });
    expect(moves).toContain(`tab ${LINK + 1} to window ${FIRST}`);
    expect(moves).toContain(`window ${AGENTS} {"state":"minimized"}`);
  });

  it('remembers a window the person unfolded across a worker restart', async () => {
    windows.get(AGENTS).state = 'normal';
    focus(-1);
    await flush();
    chromeAny.storage.local.get.mockResolvedValue({ [AGENT_WINDOW_KEY]: AGENTS });
    __resetAgentWindowForTest();
    await openLink();
    expect(moves).toContain(`tab ${LINK} to window ${FIRST}`);
    expect(moves).not.toContain(`window ${AGENTS} {"state":"minimized"}`);
  });

  it('prefers a visible window when the worker forgot the last one', async () => {
    windows.get(LAST).state = 'normal';
    chromeAny.storage.local.get.mockResolvedValue({ [AGENT_WINDOW_KEY]: AGENTS });
    __resetAgentWindowForTest();
    await openLink();
    expect(moves[0]).toBe(`tab ${LINK} to window ${LAST}`);
  });

  it('finds the marked window when the link wakes the worker', async () => {
    chromeAny.storage.local.get.mockResolvedValue({ [AGENT_WINDOW_KEY]: AGENTS });
    __resetAgentWindowForTest();
    await openLink();
    expect(moves).toContain(`tab ${LINK} to window ${FIRST}`);
    expect(moves).toContain(`window ${AGENTS} {"state":"minimized"}`);
  });

  it('moves a file link to the person', async () => {
    await openLink({ pendingUrl: 'file:///example.html' });
    expect(moves).toContain(`tab ${LINK} to window ${FIRST}`);
    expect(isReleasedAgentTab(LINK)).toBe(true);
  });

  it('leaves the agents window open when the person unfolded it before', async () => {
    windows.get(AGENTS).state = 'normal';
    // Chrome may report only that the person went on to another app.
    focus(-1);
    await flush();
    await openLink();
    expect(moves).toContain(`tab ${LINK} to window ${FIRST}`);
    expect(moves).not.toContain(`window ${AGENTS} {"state":"minimized"}`);
  });

  it('minimizes a new agents window that still said normal as it opened', async () => {
    vi.useFakeTimers();
    windows.get(AGENTS).state = 'normal';
    focus(AGENTS);
    await vi.advanceTimersByTimeAsync(100);
    windows.get(AGENTS).state = 'minimized';
    await vi.advanceTimersByTimeAsync(1_500);
    vi.useRealTimers();
    await openLink();
    expect(moves).toContain(`window ${AGENTS} {"state":"minimized"}`);
  });

  it.each([
    ["an agent's page opened", { pendingUrl: undefined }],
    ['was opened behind the others', { active: false }],
    ['shows a page of the browser', { pendingUrl: 'chrome://newtab/' }],
    ['is in another window', { windowId: FIRST }],
  ])('does not touch a tab that %s', async (_name, extra) => {
    await openLink(extra);
    expect(moves).toEqual([]);
  });
});
