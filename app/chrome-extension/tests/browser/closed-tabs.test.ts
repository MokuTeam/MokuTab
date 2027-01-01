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
/** The functions of Chrome, as they were before they got wrapped. */
let own: Record<string, ReturnType<typeof vi.fn>>;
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
      search: vi.fn(async () => [{ url: 'https://x/a', finalUrl: 'https://x/code=1' }]),
      onCreated: event(),
      onChanged: event(),
    },
    runtime: { onMessage: event(), onConnect: event() },
  };
  own = { ...api.tabs, windowsRemove: api.windows.remove, downloadsSearch: api.downloads.search };
  vi.stubGlobal('chrome', api);
  turn = await import('@/entrypoints/background/closed-tabs');
  history = await import('@/entrypoints/background/turn-history');
  await import('@/entrypoints/background/closed-tabs-install');
});

describe('before the first turn', () => {
  it('hands every call on in the same tick and asks Chrome nothing else', () => {
    const calls: [string, () => unknown][] = [
      ['get', () => chrome.tabs.get(TURN)],
      ['update', () => chrome.tabs.update({ url: 'https://x' })],
      ['query', () => chrome.tabs.query({})],
    ];
    for (const [name, call] of calls) {
      own[name].mockClear();
      void call();
      expect(own[name], name).toHaveBeenCalledTimes(1);
    }
    own.query.mockClear();
    void chrome.tabs.captureVisibleTab();
    void chrome.windows.remove(1);
    expect(own.captureVisibleTab).toHaveBeenCalledTimes(1);
    expect(own.windowsRemove).toHaveBeenCalledTimes(1);
    expect(own.query).not.toHaveBeenCalled();
  });

  it('gives back what Chrome gives back', () => {
    own.update.mockReturnValueOnce('not a promise');
    expect(chrome.tabs.update(OTHER, {})).toBe('not a promise');
    own.update.mockImplementationOnce(() => {
      throw new TypeError('Error in invocation');
    });
    expect(() => chrome.tabs.update(OTHER, {})).toThrow('Error in invocation');
  });

  it('hands events on at once, new tabs and downloads too', () => {
    const heard = vi.fn();
    chrome.tabs.onCreated.addListener(heard);
    chrome.downloads.onCreated.addListener(heard);
    api.tabs.onCreated.fire(tab(20));
    api.downloads.onCreated.fire({ id: 1, url: 'https://x/a' });
    expect(heard).toHaveBeenCalledTimes(2);
    expect(api.storage.local.get).not.toHaveBeenCalled();
  });

  it('looks into no storage for the history', async () => {
    expect(await chrome.history.search({ text: '' })).toHaveLength(2);
    expect(await chrome.downloads.search({})).toHaveLength(1);
    expect(api.storage.local.get).not.toHaveBeenCalled();
  });

  it.each([
    ['a tab by its id', 'get', () => chrome.tabs.get(TURN)],
    ['the visible tab', 'captureVisibleTab', () => chrome.tabs.captureVisibleTab()],
  ])('gives no result for %s when the first turn opens meanwhile', async (_what, name, call) => {
    let answer!: (value: unknown) => void;
    own[name].mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const refused = expect(call()).rejects.toThrow(`No tab with id: ${TURN}.`);
    turn.closeTabToAgents(TURN);
    answer('secret');
    await refused;
  });

  it('gives no picture even when another tab is in front by the time of the answer', async () => {
    let answer!: (value: unknown) => void;
    own.captureVisibleTab.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const refused = expect(chrome.tabs.captureVisibleTab()).rejects.toThrow('No tab with id');
    turn.closeTabToAgents(TURN);
    own.query.mockImplementation(async () => [tab(OTHER, true)]);
    answer('secret');
    await refused;
  });

  it('gives a list without the tab when the first turn opens meanwhile', async () => {
    const list = chrome.tabs.query({});
    turn.closeTabToAgents(TURN);
    expect((await list).map(({ id }) => id)).toEqual([OTHER]);
  });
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

  it('loses no download of another tab that completes before its late news', async () => {
    const { waitForDownload } = await import('@/entrypoints/background/tools/browser/download');
    vi.useFakeTimers();
    try {
      turn.closeTabToAgents(TURN);
      let state = 'in_progress';
      const item = () => ({ id: 3, filename: 'small.csv', url: 'https://x/small.csv', state });
      own.downloadsSearch.mockImplementation(async ({ id }: { id?: number }) =>
        id === 3 ? [item()] : [],
      );
      const wait = waitForDownload({ waitForComplete: true, timeoutMs: 5_000 });
      const done = expect(wait).resolves.toMatchObject({ id: 3, state: 'complete' });
      api.downloads.onCreated.fire(item());
      state = 'complete';
      api.downloads.onChanged.fire({ id: 3, state: { current: 'complete' } });
      await vi.advanceTimersByTimeAsync(150);
      vi.advanceTimersByTime(5_000);
      await done;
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
    api.downloads.onCreated.fire({ id: 1, url: 'https://x/a', finalUrl: 'https://x/code=1' });
    api.downloads.onCreated.fire({ id: 2, url: 'https://x/b' });
    // An agent can work on a page that the person has seen too.
    api.downloads.onCreated.fire({ id: 3, url: 'https://x/c', referrer: 'https://x/code=1' });
    await vi.waitFor(() => expect(created).toHaveBeenCalledTimes(2));
    // Each waits for its own look, so they can come in another order.
    expect(created.mock.calls.map(([{ id }]) => id).sort()).toEqual([2, 3]);
  });

  it('are known to a new worker from its one look into the storage', async () => {
    const read = Promise.resolve({ turnPages: { salt: 's', pages: ['x'] } });
    expect(history.hasTurnPages()).toBe(false);
    await history.findTurnPages(read);
    expect(history.hasTurnPages()).toBe(true);
    await history.forgetTurnPages();
    expect(history.hasTurnPages()).toBe(false);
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
