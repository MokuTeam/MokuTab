import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (...args: any[]) => void;

/** An event of Chrome that can fire. */
function event() {
  const listeners = new Set<Listener>();
  return {
    addListener: vi.fn((listener: Listener) => void listeners.add(listener)),
    removeListener: vi.fn((listener: Listener) => void listeners.delete(listener)),
    fire: (...args: any[]) => [...listeners].forEach((listener) => listener(...args)),
  };
}

const TURN = 7;
const OTHER = 8;
const tab = (id: number, active = false) => ({ id, active, windowId: 1, url: `https://x/${id}` });

let api: any;
let script: () => Promise<unknown>;
let turn: typeof import('@/entrypoints/background/closed-tabs');
let history: typeof import('@/entrypoints/background/turn-history');

beforeEach(async () => {
  vi.resetModules();
  script = async () => [{ result: 'secret' }];
  const stored: Record<string, unknown> = {};
  api = {
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
        set: vi.fn(async (items: object) => void Object.assign(stored, items)),
        remove: vi.fn(async (key: string) => void delete stored[key]),
      },
    },
    tabs: {
      query: vi.fn(async (what: { active?: boolean }) =>
        [tab(TURN, true), tab(OTHER)].filter(({ active }) => !what.active || active),
      ),
      get: vi.fn(async (id: number) => tab(id)),
      remove: vi.fn(async () => undefined),
      update: vi.fn(async () => undefined),
      captureVisibleTab: vi.fn(async () => 'data:'),
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event(),
    },
    windows: {
      get: vi.fn(async () => ({ id: 1, tabs: [tab(TURN, true), tab(OTHER)] })),
      getAll: vi.fn(async () => [
        { id: 1, tabs: [tab(TURN, true), tab(OTHER)] },
        { id: 2, tabs: [tab(TURN)] },
      ]),
      remove: vi.fn(async () => undefined),
    },
    scripting: { executeScript: () => script() },
    debugger: {
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      sendCommand: vi.fn(async () => ({ data: 'secret' })),
      getTargets: vi.fn(async () => [{ tabId: TURN }, { tabId: OTHER }, { url: 'a frame' }]),
      onEvent: event(),
      onDetach: event(),
    },
    webNavigation: { getFrame: vi.fn(async () => ({ url: 'secret' })), onCommitted: event() },
    webRequest: { onBeforeRequest: event() },
    history: {
      search: vi.fn(async () => [{ url: 'https://x/code=1' }, { url: 'https://x/open' }]),
      getVisits: vi.fn(async () => [{ id: '1' }]),
    },
    downloads: {
      search: vi.fn(async () => [{ url: 'https://x/a', referrer: 'https://x/code=1' }]),
      onCreated: event(),
    },
    runtime: { onMessage: event(), onConnect: event() },
  };
  vi.stubGlobal('chrome', api);
  turn = await import('@/entrypoints/background/closed-tabs');
  history = await import('@/entrypoints/background/turn-history');
  await import('@/entrypoints/background/closed-tabs-install');
});

describe('a closed tab', () => {
  const uses: [string, () => Promise<unknown>][] = [
    ['tabs.get', () => chrome.tabs.get(TURN)],
    ['tabs.remove', () => chrome.tabs.remove([OTHER, TURN])],
    ['tabs.update of the active tab', () => chrome.tabs.update({ url: 'https://x' })],
    ['tabs.captureVisibleTab', () => chrome.tabs.captureVisibleTab()],
    ['windows.remove', () => chrome.windows.remove(1)],
    ['scripting', () => chrome.scripting.executeScript({ target: { tabId: TURN }, files: [] })],
    ['debugger.attach', () => chrome.debugger.attach({ tabId: TURN }, '1.3')],
    ['debugger.detach', () => chrome.debugger.detach({ tabId: TURN })],
    ['debugger.sendCommand', () => chrome.debugger.sendCommand({ tabId: TURN }, 'Page.enable')],
  ];

  it.each(uses)('is not there for %s', async (_name, use) => {
    await expect(use()).resolves.not.toThrow();
    turn.closeTabToAgents(TURN);
    await expect(use()).rejects.toThrow(`No tab with id: ${TURN}.`);
    turn.openTabToAgents(TURN);
    await expect(use()).resolves.not.toThrow();
  });

  it('is in no list', async () => {
    turn.closeTabToAgents(TURN);
    expect((await chrome.tabs.query({})).map(({ id }) => id)).toEqual([OTHER]);
    expect(await chrome.tabs.query({ active: true })).toEqual([]);
    expect((await chrome.windows.get(1)).tabs?.map(({ id }) => id)).toEqual([OTHER]);
    expect((await chrome.windows.getAll()).map(({ id }) => id)).toEqual([1]);
    expect(await chrome.debugger.getTargets()).toEqual([{ tabId: OTHER }]);
    expect(await chrome.webNavigation.getFrame({ tabId: TURN, frameId: 0 })).toBeNull();
  });

  it('leaves the other tabs alone', async () => {
    turn.closeTabToAgents(TURN);
    await expect(chrome.tabs.get(OTHER)).resolves.toMatchObject({ id: OTHER });
    await expect(chrome.tabs.remove(OTHER)).resolves.toBeUndefined();
  });

  it('gives no result to a call that began before, even when it answers after the turn', async () => {
    let answer: ((value: unknown) => void) | undefined;
    script = () => new Promise((resolve) => (answer = resolve));
    const call = chrome.scripting.executeScript({ target: { tabId: TURN }, files: [] });
    const refused = expect(call).rejects.toThrow('No tab');
    await vi.waitFor(() => expect(answer).toBeDefined());
    turn.closeTabToAgents(TURN);
    turn.openTabToAgents(TURN);
    answer!([{ result: 'secret' }]);
    await refused;
  });

  it('is not heard of, except by its turn', async () => {
    const heard = vi.fn();
    const own = vi.fn();
    chrome.tabs.onUpdated.addListener(heard);
    chrome.debugger.onEvent.addListener(heard);
    chrome.webRequest.onBeforeRequest.addListener(heard, { urls: ['<all_urls>'] });
    chrome.webNavigation.onCommitted.addListener(heard);
    chrome.runtime.onMessage.addListener(heard);
    turn.listen(chrome.debugger.onEvent, own);
    const fire = (id: number) => {
      api.tabs.onUpdated.fire(id, {}, tab(id));
      api.debugger.onEvent.fire({ tabId: id }, 'Network.requestWillBeSent', {});
      api.webRequest.onBeforeRequest.fire({ tabId: id });
      api.webNavigation.onCommitted.fire({ tabId: id });
      api.runtime.onMessage.fire({}, { tab: tab(id) });
    };
    turn.closeTabToAgents(TURN);
    fire(TURN);
    expect(heard).not.toHaveBeenCalled();
    expect(own).toHaveBeenCalledTimes(1);
    fire(OTHER);
    expect(heard).toHaveBeenCalledTimes(5);
    chrome.tabs.onUpdated.removeListener(heard);
    api.tabs.onUpdated.fire(OTHER, {}, tab(OTHER));
    expect(heard).toHaveBeenCalledTimes(5);
  });

  it('goes away for whoever works on it already', () => {
    const detached = vi.fn();
    chrome.debugger.onDetach.addListener(detached);
    turn.closeTabToAgents(TURN);
    turn.closeTabToAgents(TURN);
    expect(detached.mock.calls).toEqual([[{ tabId: TURN }, 'target_closed']]);
  });

  it('keeps a new tab back until Chrome has said to whom it belongs', async () => {
    vi.useFakeTimers();
    try {
      const created = vi.fn();
      chrome.tabs.onCreated.addListener(created);
      turn.closeTabToAgents(TURN);
      api.tabs.onCreated.fire(tab(20));
      api.tabs.onCreated.fire(tab(21));
      turn.closeTabToAgents(20);
      await vi.advanceTimersByTimeAsync(150);
      expect(created.mock.calls.map(([{ id }]) => id)).toEqual([21]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not read before a new worker knows the closed tabs', async () => {
    let known!: () => void;
    turn.waitWith(new Promise<void>((resolve) => (known = resolve)));
    const call = chrome.tabs.get(TURN);
    const refused = expect(call).rejects.toThrow('No tab');
    turn.closeTabToAgents(TURN);
    known();
    await refused;
  });
});

describe('the addresses of a turn', () => {
  it('are in no news of a download, also when it begins after the end', async () => {
    const created = vi.fn();
    chrome.downloads.onCreated.addListener(created);
    await history.hideFromHistory('https://x/code=1');
    api.downloads.onCreated.fire({ id: 1, url: 'https://x/a', referrer: 'https://x/code=1' });
    api.downloads.onCreated.fire({ id: 2, url: 'https://x/b' });
    await vi.waitFor(() => expect(created).toHaveBeenCalled());
    expect(created.mock.calls.map(([{ id }]) => id)).toEqual([2]);
  });

  it('are in no history and in no list of downloads until Chrome is closed', async () => {
    await history.hideFromHistory('https://x/code=1');
    expect(await chrome.history.search({ text: '' })).toEqual([{ url: 'https://x/open' }]);
    expect(await chrome.history.getVisits({ url: 'https://x/code=1' })).toEqual([]);
    expect(await chrome.downloads.search({})).toEqual([]);
    expect(JSON.stringify(api.storage.local.set.mock.calls)).not.toContain('code=1');
    await history.forgetTurnPages();
    expect(await chrome.history.search({ text: '' })).toHaveLength(2);
  });
});
