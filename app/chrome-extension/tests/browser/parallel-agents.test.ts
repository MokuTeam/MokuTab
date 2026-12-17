import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import {
  busyTabs,
  runExclusiveForTab,
  runSharedForTab,
} from '@/entrypoints/background/tools/tab-queue';
import {
  __resetUidStoreForTest,
  assignUid,
  beginSnapshot,
  getTabUids,
  lookupUid,
} from '@/entrypoints/background/tools/browser/snapshot/uid-store';
import {
  __resetAgentWindowForTest,
  closeAgentTab,
  navigateAgentTab,
  openAgentTab,
  promoteToOwnWindow,
  syncBridgeRun,
} from '@/entrypoints/background/agent-tabs';
import {
  clearTakenMark,
  isTakenByPerson,
} from '@/entrypoints/background/tools/browser/dialog-tracker';
import {
  __resetAgentTabRegistryForTest,
  AGENT_WINDOW_KEY,
  AGENT_WINDOW_PLACEHOLDER_URL,
  clearPersistedAgentState,
  isAgentOwnedTabSync,
  registerAgentTab,
} from '@/entrypoints/background/agent-tab-registry';

// The tab listeners the modules registered on load (vitest clears mock calls
// before each test, so they are read here, once).
const tabRemovedListeners: Array<(tabId: number, info: unknown) => void> = (
  chrome.tabs.onRemoved.addListener as any
).mock.calls.map((call: any[]) => call[0]);

function fireTabRemoved(tabId: number, info: { windowId: number; isWindowClosing: boolean }) {
  for (const listener of tabRemovedListeners) listener(tabId, info);
}

const tabDetachedListeners: Array<(tabId: number, info: unknown) => void> = (
  chrome.tabs.onDetached.addListener as any
).mock.calls.map((call: any[]) => call[0]);

const tabAttachedListeners: Array<(tabId: number, info: unknown) => void> = (
  chrome.tabs.onAttached.addListener as any
).mock.calls.map((call: any[]) => call[0]);

function fireTabAttached(tabId: number, info: { newWindowId: number; newPosition: number }) {
  for (const listener of tabAttachedListeners) listener(tabId, info);
}

function fireTabDetached(tabId: number, info: { oldWindowId: number; oldPosition: number }) {
  for (const listener of tabDetachedListeners) listener(tabId, info);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('runExclusiveForTab', () => {
  it('runs calls on one tab one at a time, and other tabs in parallel', async () => {
    const order: string[] = [];
    const gate = deferred();
    const first = runExclusiveForTab(1, async () => {
      order.push('a:start');
      await gate.promise;
      order.push('a:end');
    });
    const second = runExclusiveForTab(1, async () => {
      order.push('b');
    });
    const otherTab = runExclusiveForTab(2, async () => {
      order.push('other');
    });
    await otherTab;
    expect(order).toEqual(['a:start', 'other']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['a:start', 'other', 'a:end', 'b']);
  });

  it('a failed call does not block the next one and the queue drains', async () => {
    const failed = runExclusiveForTab(7, async () => {
      throw new Error('boom');
    });
    const next = runExclusiveForTab(7, async () => 'ok');
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
    await new Promise((r) => setTimeout(r, 0));
    expect(busyTabs()).not.toContain(7);
  });
});

describe('runExclusiveForTab hold bound', () => {
  it('lets the next call run when one holds the tab past the bound, and the stuck call still answers', async () => {
    let releaseStuck: (v: string) => void = () => undefined;
    const stuck = runExclusiveForTab(
      21,
      () => new Promise<string>((resolve) => (releaseStuck = resolve)),
      30,
    );
    const next = runExclusiveForTab(21, async () => 'next ran', 30);
    await expect(next).resolves.toBe('next ran');
    releaseStuck('stuck finished');
    await expect(stuck).resolves.toBe('stuck finished');
  });
});

describe('runSharedForTab', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('lets fetch-only calls overlap, behind the driving call ahead of them and ahead of the next one', async () => {
    const order: string[] = [];
    const drive = deferred();
    const readA = deferred();
    const readB = deferred();
    const first = runExclusiveForTab(31, async () => {
      order.push('drive:start');
      await drive.promise;
      order.push('drive:end');
    });
    const a = runSharedForTab(31, async () => {
      order.push('a:start');
      await readA.promise;
      order.push('a:end');
    });
    const b = runSharedForTab(31, async () => {
      order.push('b:start');
      await readB.promise;
      order.push('b:end');
    });
    const last = runExclusiveForTab(31, async () => {
      order.push('last');
    });

    await tick();
    expect(order).toEqual(['drive:start']);
    drive.resolve();
    await first;
    await tick();
    // Both reads are in the page at once.
    expect(order).toEqual(['drive:start', 'drive:end', 'a:start', 'b:start']);
    readB.resolve();
    await b;
    await tick();
    // The next driving call waits for the read still running.
    expect(order).not.toContain('last');
    readA.resolve();
    await Promise.all([a, last]);
    expect(order.slice(4)).toEqual(['b:end', 'a:end', 'last']);
    await tick();
    expect(busyTabs()).not.toContain(31);
  });

  it('a read that arrives behind a queued driving call waits for it, not for earlier reads', async () => {
    const order: string[] = [];
    const slowRead = deferred();
    const early = runSharedForTab(32, async () => {
      await slowRead.promise;
      order.push('early read');
    });
    const drive = runExclusiveForTab(32, async () => {
      order.push('drive');
    });
    const late = runSharedForTab(32, async () => {
      order.push('late read');
    });
    await tick();
    expect(order).toEqual([]);
    slowRead.resolve();
    await Promise.all([early, drive, late]);
    expect(order).toEqual(['early read', 'drive', 'late read']);
  });

  it('a failed read does not hold the tab', async () => {
    const failed = runSharedForTab(33, async () => {
      throw new Error('fetch failed');
    });
    const next = runExclusiveForTab(33, async () => 'ok');
    await expect(failed).rejects.toThrow('fetch failed');
    await expect(next).resolves.toBe('ok');
  });
});

describe('snapshot uids across snapshots of one tab', () => {
  beforeEach(() => __resetUidStoreForTest());

  it('keeps a node on its uid, never reuses a uid, and refuses a uid whose page navigated', async () => {
    const tabId = 4242;
    const state = await getTabUids(tabId);
    beginSnapshot(state, new Map([['F', 'L1']]));
    const one = assignUid(state, 'F', 'L1', 11);
    const two = assignUid(state, 'F', 'L1', 12);

    beginSnapshot(state, new Map([['F', 'L1']]));
    // Same node, second snapshot: same uid. A new node gets a new number.
    expect(assignUid(state, 'F', 'L1', 11)).toBe(one);
    const three = assignUid(state, 'F', 'L1', 13);
    expect(three).toBeGreaterThan(two);
    await expect(lookupUid(tabId, two)).resolves.toMatchObject({ backendNodeId: 12 });

    // The frame navigated: every uid of the old document is gone, numbers go on.
    beginSnapshot(state, new Map([['F', 'L2']]));
    await expect(lookupUid(tabId, one)).rejects.toThrow('no longer exists');
    expect(assignUid(state, 'F', 'L2', 11)).toBeGreaterThan(three);
    await expect(lookupUid(tabId, 999)).rejects.toThrow('never issued');
  });
});

describe('agent tabs', () => {
  beforeEach(() => {
    __resetAgentWindowForTest();
    __resetAgentTabRegistryForTest();
    (chrome as any).windows = {
      create: vi.fn().mockResolvedValue({
        id: 900,
        type: 'normal',
        state: 'minimized',
        tabs: [{ id: 901, url: AGENT_WINDOW_PLACEHOLDER_URL }],
      }),
      get: vi.fn().mockResolvedValue({
        id: 900,
        type: 'normal',
        state: 'minimized',
        tabs: [{ id: 901, url: AGENT_WINDOW_PLACEHOLDER_URL }],
      }),
      getAll: vi.fn().mockResolvedValue([]),
    };
    const localStore: Record<string, unknown> = {};
    (chrome as any).storage.local = {
      get: vi.fn(async (keys?: unknown) => {
        if (typeof keys === 'string') return { [keys]: localStore[keys] };
        if (Array.isArray(keys)) {
          const out: Record<string, unknown> = {};
          for (const k of keys) out[k] = localStore[k];
          return out;
        }
        return { ...localStore };
      }),
      set: vi.fn(async (obj: Record<string, unknown>) => {
        Object.assign(localStore, obj);
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete localStore[k];
      }),
    };
    (chrome as any).storage.session = {
      get: vi.fn().mockResolvedValue({}),
      set: vi.fn().mockResolvedValue(undefined),
    };
    (chrome.tabs.create as any) = vi
      .fn()
      .mockResolvedValueOnce({ id: 902 })
      .mockResolvedValue({ id: 903 });
  });

  it('opens shared agents window minimized with marker tab, reuses it across tabs, and own_window gets its own', async () => {
    const first = await openAgentTab({ url: 'https://example.com' });
    const second = await openAgentTab({});
    expect(chrome.windows.create).toHaveBeenCalledWith({
      url: AGENT_WINDOW_PLACEHOLDER_URL,
      state: 'minimized',
    });
    expect(chrome.tabs.create).toHaveBeenNthCalledWith(1, {
      windowId: 900,
      url: 'https://example.com',
      active: false,
    });
    expect(chrome.tabs.create).toHaveBeenNthCalledWith(2, {
      windowId: first.windowId,
      url: 'about:blank',
      active: false,
    });
    expect(first).toEqual({ tabId: 902, windowId: 900 });
    expect(second).toEqual({ tabId: 903, windowId: 900 });

    await openAgentTab({ own_window: true });
    expect(chrome.windows.create).toHaveBeenCalledTimes(2);
    expect(chrome.windows.create).toHaveBeenLastCalledWith({
      url: 'about:blank',
      focused: false,
    });
  });

  it('re-adopts the existing minimized agents window from storage.local after an extension reload', async () => {
    const first = await openAgentTab({ url: 'https://first.example' });
    expect(first.windowId).toBe(900);
    expect(chrome.windows.create).toHaveBeenCalledTimes(1);

    // Simulate extension reload: in-memory state cleared, storage.local preserved.
    __resetAgentWindowForTest();
    __resetAgentTabRegistryForTest();
    (chrome.windows.create as any).mockClear();

    const afterReload = await openAgentTab({ url: 'https://second.example' });
    expect(afterReload.windowId).toBe(900);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.windows.get).toHaveBeenCalledWith(900, { populate: true });
  });

  it('does not trust a stale window id from a previous browser run without the marker tab', async () => {
    await chrome.storage.local.set({ [AGENT_WINDOW_KEY]: 777 });
    (chrome.windows.get as any).mockImplementation(async (id: number) => {
      if (id === 777) {
        // Recycled window id belonging to the owner (no marker tab).
        return {
          id: 777,
          type: 'normal',
          tabs: [{ id: 1, url: 'https://mail.google.com/' }],
        };
      }
      return {
        id,
        type: 'normal',
        state: 'minimized',
        tabs: [{ id: 901, url: AGENT_WINDOW_PLACEHOLDER_URL }],
      };
    });

    const opened = await openAgentTab({ url: 'https://agent.example' });
    expect(opened.windowId).toBe(900);
    expect(chrome.windows.create).toHaveBeenCalledWith({
      url: AGENT_WINDOW_PLACEHOLDER_URL,
      state: 'minimized',
    });
  });

  it('clears persisted agents window and tab ids on browser startup reset', async () => {
    await openAgentTab({ url: 'https://before-restart.example' });
    clearPersistedAgentState();
    expect(chrome.storage.local.remove).toHaveBeenCalled();
  });

  it('parallel first opens on a cold profile share one agents window', async () => {
    let nextTab = 910;
    (chrome.tabs.create as any) = vi.fn(async ({ windowId }: { windowId: number }) => ({
      id: nextTab++,
      windowId,
    }));

    const opened = await Promise.all([openAgentTab({}), openAgentTab({}), openAgentTab({})]);

    expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    expect(opened.map((t) => t.windowId)).toEqual([900, 900, 900]);
    expect(new Set(opened.map((t) => t.tabId)).size).toBe(3);
  });

  describe('agents window lifetime', () => {
    let windowTabs: Array<{ id: number; url?: string }>;

    beforeEach(() => {
      windowTabs = [{ id: 901, url: AGENT_WINDOW_PLACEHOLDER_URL }];
      const win = () => ({ id: 900, type: 'normal', state: 'minimized', tabs: [...windowTabs] });
      (chrome.windows.get as any).mockImplementation(async () => win());
      (chrome.windows.create as any).mockImplementation(async () => win());
      (chrome.windows as any).remove = vi.fn().mockResolvedValue(undefined);
      (chrome.tabs as any).remove = vi.fn().mockResolvedValue(undefined);
      let nextTab = 920;
      (chrome.tabs.create as any) = vi.fn(async ({ windowId }: { windowId: number }) => {
        const tab = { id: nextTab++, windowId };
        windowTabs.push({ id: tab.id, url: 'https://agent.example/' });
        return tab;
      });
    });

    const removeTab = (id: number) => {
      windowTabs = windowTabs.filter((t) => t.id !== id);
      fireTabRemoved(id, { windowId: 900, isWindowClosing: false });
    };

    it('closes the agents window when its last agent tab closes, not before', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      const b = await openAgentTab({ url: 'https://b.example/' });

      removeTab(a.tabId);
      await flush();
      expect((chrome.windows as any).remove).not.toHaveBeenCalled();

      removeTab(b.tabId);
      // Its placeholder goes, and Chrome closes the window with its last tab.
      await vi.waitFor(() => expect(chrome.tabs.remove).toHaveBeenCalledWith([901]));
      expect((chrome.windows as any).remove).not.toHaveBeenCalled();
      expect(chrome.storage.local.remove).toHaveBeenCalledWith(AGENT_WINDOW_KEY);

      // The next agent tab gets a new minimized window.
      (chrome.windows.create as any).mockClear();
      await openAgentTab({ url: 'https://c.example/' });
      expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    });

    it('never closes the agents window under an open in flight', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      let finishCreate!: () => void;
      (chrome.tabs.create as any) = vi.fn(
        ({ windowId }: { windowId: number }) =>
          new Promise((resolve) => {
            finishCreate = () => {
              windowTabs.push({ id: 930, url: 'https://late.example/' });
              resolve({ id: 930, windowId });
            };
          }),
      );
      const opening = openAgentTab({ url: 'https://late.example/' });
      await vi.waitFor(() => expect(finishCreate).toBeDefined());

      removeTab(a.tabId);
      await flush();
      expect((chrome.windows as any).remove).not.toHaveBeenCalled();

      finishCreate();
      await expect(opening).resolves.toEqual({ tabId: 930, windowId: 900 });
      await flush();
      expect((chrome.windows as any).remove).not.toHaveBeenCalled();
    });

    it('never closes the window itself when it reads no tab in it', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      windowTabs = [];
      fireTabRemoved(a.tabId, { windowId: 900, isWindowClosing: false });
      await flush();
      await flush();
      expect((chrome.windows as any).remove).not.toHaveBeenCalled();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    it('a window closing with all its tabs needs no extra close', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      windowTabs = [];
      fireTabRemoved(a.tabId, { windowId: 900, isWindowClosing: true });
      await flush();
      expect((chrome.windows as any).remove).not.toHaveBeenCalled();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
    });

    it('tabs that close while a check reads the window still close it', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      const b = await openAgentTab({ url: 'https://b.example/' });
      const get = chrome.windows.get as any;
      const read = get.getMockImplementation();
      const gate = deferred();
      get.mockImplementationOnce(async (...args: unknown[]) => {
        const snapshot = await read(...args);
        await gate.promise;
        return snapshot;
      });

      removeTab(a.tabId); // the check reads the window while b is still in it
      await flush();
      removeTab(b.tabId); // b goes before that read answers
      gate.resolve();

      await vi.waitFor(() => expect(chrome.tabs.remove).toHaveBeenCalledWith([901]));
    });

    it('a close that hangs does not hold up the next open', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      (chrome.tabs as any).remove = vi.fn(() => new Promise(() => undefined));
      vi.useFakeTimers();
      try {
        removeTab(a.tabId); // only the placeholder is left: the close never finishes
        await vi.advanceTimersByTimeAsync(0);
        expect(chrome.tabs.remove).toHaveBeenCalledWith([901]);

        const opening = openAgentTab({ url: 'https://b.example/' });
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(opening).resolves.toMatchObject({ windowId: 900 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('closes the agents window after the agent closes its last tab even when no tab event arrives', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      let gone = false;
      (chrome.tabs as any).remove = vi.fn(async (ids: unknown) => {
        if (ids === a.tabId) {
          windowTabs = windowTabs.filter((t) => t.id !== a.tabId);
          gone = true;
        }
      });
      (chrome.tabs.get as any) = vi.fn(async (id: number) => {
        if (id === a.tabId && gone) throw new Error(`No tab with id: ${id}`);
        return { id, windowId: 900 };
      });
      await expect(closeAgentTab(a.tabId)).resolves.toMatchObject({ closed: true, gone: true });
      await vi.waitFor(() => expect(chrome.tabs.remove).toHaveBeenCalledWith([901]));
    });

    it('closes a placeholder Chrome refused to close during a drag once the drag ends', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      let refuse = true;
      (chrome.tabs as any).remove = vi.fn(async (ids: unknown) => {
        if (Array.isArray(ids) && refuse) {
          throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
        }
      });
      // The person drags the agent's tab out: it leaves, the placeholder stays.
      windowTabs = windowTabs.filter((t) => t.id !== a.tabId);
      fireTabDetached(a.tabId, { oldWindowId: 900, oldPosition: 1 });
      await vi.waitFor(() => expect(chrome.tabs.remove).toHaveBeenCalledWith([901]));
      await new Promise((r) => setTimeout(r, 20));

      refuse = false;
      (chrome.tabs.remove as any).mockClear();
      fireTabAttached(a.tabId, { newWindowId: 960, newPosition: 0 });
      // Right away, not on the slower retry timer.
      await vi.waitFor(() => expect(chrome.tabs.remove).toHaveBeenCalledWith([901]), {
        timeout: 300,
      });
    });

    it('never closes a window whose tabs it could not read', async () => {
      const a = await openAgentTab({ url: 'https://a.example/' });
      (chrome.windows.get as any).mockImplementation(async () => ({ id: 900, type: 'normal' }));
      removeTab(a.tabId);
      await flush();
      await flush();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
      expect((chrome.windows as any).remove).not.toHaveBeenCalled();
    });

    it('a tab a person drags out of the agents window gets its prompts back; a capture moving it does not', async () => {
      const exec = vi.fn(async () => []);
      const savedScripting = (chrome as any).scripting;
      (chrome as any).scripting = { executeScript: exec };
      try {
        const a = await openAgentTab({ url: 'https://a.example/' });
        const b = await openAgentTab({ url: 'https://b.example/' });
        await openAgentTab({ url: 'https://c.example/' }); // keeps the agents window open
        (chrome.tabs.get as any) = vi.fn(async (id: number) => ({ id, windowId: 900 }));
        (chrome.windows.create as any).mockImplementationOnce(
          async ({ tabId }: { tabId: number }) => {
            windowTabs = windowTabs.filter((t) => t.id !== tabId);
            fireTabDetached(tabId, { oldWindowId: 900, oldPosition: 2 });
            return { id: 960, type: 'normal' };
          },
        );
        await expect(promoteToOwnWindow(b.tabId)).resolves.toBe(960);
        await flush();
        expect(exec).not.toHaveBeenCalled();

        windowTabs = windowTabs.filter((t) => t.id !== a.tabId);
        fireTabDetached(a.tabId, { oldWindowId: 900, oldPosition: 1 });
        await vi.waitFor(() =>
          expect(exec).toHaveBeenCalledWith(
            expect.objectContaining({ target: { tabId: a.tabId, allFrames: true }, world: 'MAIN' }),
          ),
        );
        // Still the agent's, but taken: the person's dialogs are theirs.
        expect(isAgentOwnedTabSync(a.tabId)).toBe(true);
        expect(await isTakenByPerson(a.tabId)).toBe(true);

        // Dragged back into the agents window, it is the agent's again.
        fireTabAttached(a.tabId, { newWindowId: 900, newPosition: 1 });
        await vi.waitFor(async () => expect(await isTakenByPerson(a.tabId)).toBe(false));
      } finally {
        (chrome as any).scripting = savedScripting;
      }
    });

    it('a worker woken by a drag still finds its agents window: prompts back, placeholder closed', async () => {
      const exec = vi.fn(async () => []);
      const savedScripting = (chrome as any).scripting;
      (chrome as any).scripting = { executeScript: exec };
      const localGet = chrome.storage.local.get as any;
      const savedLocalGet = localGet.getMockImplementation();
      let taken = -1;
      try {
        const a = await openAgentTab({ url: 'https://a.example/' });
        taken = a.tabId;
        (chrome.tabs.get as any) = vi.fn(async (id: number) => ({ id, windowId: 900 }));
        // The worker restarts: nothing in memory, only the stored window id.
        __resetAgentWindowForTest();
        localGet.mockImplementation(async () => ({ [AGENT_WINDOW_KEY]: 900 }));
        let refuse = true;
        (chrome.tabs as any).remove = vi.fn(async (ids: unknown) => {
          if (Array.isArray(ids) && refuse) {
            throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
          }
        });
        windowTabs = windowTabs.filter((t) => t.id !== a.tabId);
        fireTabDetached(a.tabId, { oldWindowId: 900, oldPosition: 1 });
        await vi.waitFor(() =>
          expect(exec).toHaveBeenCalledWith(
            expect.objectContaining({ target: { tabId: a.tabId, allFrames: true }, world: 'MAIN' }),
          ),
        );
        expect(await isTakenByPerson(a.tabId)).toBe(true);
        await vi.waitFor(() => expect(chrome.tabs.remove).toHaveBeenCalledWith([901]));
        await new Promise((r) => setTimeout(r, 20));

        // The drag ends in a worker that restarted again: the placeholder goes now.
        __resetAgentWindowForTest();
        refuse = false;
        (chrome.tabs.remove as any).mockClear();
        fireTabAttached(a.tabId, { newWindowId: 960, newPosition: 0 });
        await vi.waitFor(() => expect(chrome.tabs.remove).toHaveBeenCalledWith([901]), {
          timeout: 300,
        });
      } finally {
        (chrome as any).scripting = savedScripting;
        if (savedLocalGet) localGet.mockImplementation(savedLocalGet);
        else localGet.mockReset();
        await clearTakenMark(taken);
      }
    });
  });

  describe('bridge restart', () => {
    let session: Record<string, unknown>;
    let exec: ReturnType<typeof vi.fn>;
    let savedScripting: unknown;

    beforeEach(() => {
      const win = () => ({
        id: 900,
        type: 'normal',
        state: 'minimized',
        tabs: [{ id: 901, url: AGENT_WINDOW_PLACEHOLDER_URL }],
      });
      (chrome.windows.get as any).mockImplementation(async () => win());
      (chrome.windows.create as any).mockImplementation(async () => win());
      (chrome.tabs.create as any) = vi.fn(async ({ windowId }: { windowId: number }) => ({
        id: 920,
        windowId,
      }));
      // The placeholder and 920 sit in the agents window; every other tab in a window of its own.
      (chrome.tabs.get as any) = vi.fn(async (id: number) => ({
        id,
        windowId: id === 901 || id === 920 ? 900 : 5,
      }));
      session = {};
      (chrome as any).storage.session = {
        get: vi.fn(async (key: string) => (key in session ? { [key]: session[key] } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(session, items);
        }),
      };
      exec = vi.fn(async () => []);
      savedScripting = (chrome as any).scripting;
      (chrome as any).scripting = { executeScript: exec };
    });

    afterEach(() => {
      (chrome as any).scripting = savedScripting;
    });

    const bridgeAnswers = (run: string) => async () => ({
      idle_close_minutes: 30,
      bridge_run_id: run,
    });

    it('a bridge that restarted gets the person back every agent tab outside the agents window', async () => {
      await openAgentTab({ url: 'https://in-window.example/' });
      registerAgentTab(77);
      registerAgentTab(79); // closed meanwhile
      const get = chrome.tabs.get as any;
      const answer = get.getMockImplementation();
      get.mockImplementation(async (id: number) => {
        if (id === 79) throw new Error('No tab with id: 79');
        return answer(id);
      });

      // First connect in this browser run, then a reconnect to the same bridge.
      await expect(syncBridgeRun(bridgeAnswers('run-1'))).resolves.toEqual([]);
      await expect(syncBridgeRun(bridgeAnswers('run-1'))).resolves.toEqual([]);
      expect(exec).not.toHaveBeenCalled();
      expect(isAgentOwnedTabSync(77)).toBe(true);

      // A new bridge: a tab registered while it answers is already its own.
      const restarted = async () => {
        registerAgentTab(78);
        return bridgeAnswers('run-2')();
      };
      await expect(syncBridgeRun(restarted)).resolves.toEqual([77]);
      expect(isAgentOwnedTabSync(77)).toBe(false);
      expect(exec).toHaveBeenCalledWith(
        expect.objectContaining({ target: { tabId: 77, allFrames: true }, world: 'MAIN' }),
      );
      expect(isAgentOwnedTabSync(78)).toBe(true);
      expect(isAgentOwnedTabSync(920)).toBe(true);
    });

    it('an older bridge (no run id) or a failed push changes nothing', async () => {
      registerAgentTab(77);
      session.agentBridgeRunId = 'run-1';
      await expect(syncBridgeRun(async () => ({ idle_close_minutes: 30 }))).resolves.toEqual([]);
      await expect(syncBridgeRun(async () => undefined)).resolves.toEqual([]);
      expect(isAgentOwnedTabSync(77)).toBe(true);
      expect(exec).not.toHaveBeenCalled();
    });
  });

  it('calls windows.update({ state: minimized }) if macOS windows.create ignores initial state', async () => {
    (chrome.windows as any).update = vi.fn().mockResolvedValue({ id: 900, state: 'minimized' });
    (chrome.windows.create as any).mockResolvedValueOnce({
      id: 900,
      type: 'normal',
      state: 'normal',
      tabs: [{ id: 901, url: AGENT_WINDOW_PLACEHOLDER_URL }],
    });

    const opened = await openAgentTab({ url: 'https://macos.example' });
    expect(opened.windowId).toBe(900);
    expect(chrome.windows.update).toHaveBeenCalledWith(900, { state: 'minimized' });
  });

  it('closing a tab that is already gone is not an error', async () => {
    (chrome.tabs.remove as any) = vi.fn().mockRejectedValue(new Error('No tab with id'));
    (chrome.tabs.get as any) = vi.fn().mockRejectedValue(new Error('No tab with id'));
    await expect(closeAgentTab(5)).resolves.toEqual({ closed: false, gone: true });
  });

  describe('navigateAgentTab', () => {
    type Listener = (id: number, change: { status?: string; url?: string }, tab: any) => void;
    let listeners: Listener[];

    beforeEach(() => {
      listeners = [];
      (chrome.tabs as any).onUpdated = {
        addListener: vi.fn((fn: Listener) => listeners.push(fn)),
        removeListener: vi.fn((fn: Listener) => (listeners = listeners.filter((l) => l !== fn))),
      };
      (chrome.tabs as any).onRemoved = { addListener: vi.fn(), removeListener: vi.fn() };
      (chrome.tabs.get as any) = vi
        .fn()
        .mockResolvedValue({ id: 7, url: 'https://a.example/old', status: 'complete' });
    });

    it('waits for the new page: the old page finishing its load does not count', async () => {
      const emit = (change: { status?: string; url?: string }, url: string) =>
        listeners.forEach((l) => l(7, change, { id: 7, url, status: change.status, title: 'T' }));
      (chrome.tabs.update as any) = vi.fn(async () => {
        // The page being replaced reports complete first, then the new load runs.
        emit({ status: 'complete' }, 'https://a.example/old');
        setTimeout(() => {
          emit({ status: 'loading', url: 'https://a.example/new' }, 'https://a.example/new');
          emit({ status: 'complete' }, 'https://a.example/new');
        }, 5);
      });
      const info = await navigateAgentTab({
        tabId: 7,
        url: 'https://a.example/new',
        timeout_ms: 1000,
      });
      expect(info).toMatchObject({ exists: true, url: 'https://a.example/new' });
      expect(listeners).toHaveLength(0);
    });

    it('a hash-only change returns at once instead of waiting for a load that never comes', async () => {
      (chrome.tabs.update as any) = vi.fn().mockResolvedValue({});
      const started = Date.now();
      const info = await navigateAgentTab({
        tabId: 7,
        url: 'https://a.example/old#x',
        timeout_ms: 5000,
      });
      expect(info.exists).toBe(true);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(chrome.tabs.update).toHaveBeenCalledWith(7, { url: 'https://a.example/old#x' });
    });
  });

  it('a tab that survives its close (a leave-page prompt) is reported as not gone', async () => {
    (chrome.tabs.remove as any) = vi.fn().mockResolvedValue(undefined);
    (chrome.tabs.get as any) = vi.fn().mockResolvedValue({ id: 5 });
    await expect(closeAgentTab(5)).resolves.toEqual({ closed: true, gone: false });
  });

  it('moves a tab of the agents window to an unfocused window of its own', async () => {
    const opened = await openAgentTab({});
    (chrome.tabs.get as any) = vi.fn().mockResolvedValue({ id: 902, windowId: opened.windowId });
    (chrome.windows.create as any).mockResolvedValue({ id: 950 });
    await expect(promoteToOwnWindow(902)).resolves.toBe(950);
    expect(chrome.windows.create).toHaveBeenLastCalledWith({ tabId: 902, focused: false });
  });

  it('never moves a tab outside the agents window', async () => {
    await openAgentTab({});
    (chrome.tabs.get as any) = vi.fn().mockResolvedValue({ id: 5, windowId: 1 });
    (chrome.windows.create as any).mockClear();
    await expect(promoteToOwnWindow(5)).resolves.toBeNull();
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('moves nothing when the agents window is gone', async () => {
    (chrome.windows.get as any).mockRejectedValue(new Error('No window with id'));
    (chrome.tabs.get as any) = vi.fn().mockResolvedValue({ id: 902, windowId: 900 });
    await expect(promoteToOwnWindow(902)).resolves.toBeNull();
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });
});
