/**
 * The agent tab registry across service-worker restarts, extension reloads and
 * browser restarts. Each test loads a fresh copy of the module, the way a new
 * service worker does, so the listeners it registers (chrome.runtime.onStartup
 * among them) are the real ones.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_TAB_IDS_KEY,
  AGENT_WINDOW_KEY,
  AGENT_WINDOW_PLACEHOLDER_URL,
  REGISTRY_INSTANCE_KEY,
  RELEASED_TAB_IDS_KEY,
} from '@/entrypoints/background/agent-tab-registry';

type Registry = typeof import('@/entrypoints/background/agent-tab-registry');

const chromeAny = globalThis.chrome as any;
const saved = {
  runtime: chromeAny.runtime,
  storage: chromeAny.storage,
  windows: chromeAny.windows,
  tabs: chromeAny.tabs,
};

afterEach(() => {
  chromeAny.runtime = saved.runtime;
  chromeAny.storage = saved.storage;
  chromeAny.windows = saved.windows;
  chromeAny.tabs = saved.tabs;
});

interface Setup {
  local?: Record<string, unknown>;
  session?: Record<string, unknown>;
  /** Hold storage.local.get until the test answers it. */
  holdLocalGet?: boolean;
  /** Hold storage.local.set until the test answers it. */
  holdLocalSet?: boolean;
  /** storage.local.set fails (quota). */
  failLocalSet?: boolean;
  windows?: Record<number, unknown>;
  tabWindows?: Record<number, number>;
}

async function loadRegistry(setup: Setup = {}) {
  vi.resetModules();
  const local: Record<string, unknown> = { ...(setup.local ?? {}) };
  const session: Record<string, unknown> = { ...(setup.session ?? {}) };
  const startup: Array<() => void> = [];
  const removed: Array<(tabId: number) => void> = [];
  let answerLocalGet: ((v: Record<string, unknown>) => void) | undefined;
  let answerLocalSet: (() => void) | undefined;
  const pick = (store: Record<string, unknown>, keys: unknown) => {
    const list =
      typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(store);
    return Object.fromEntries(list.map((k: string) => [k, store[k]]));
  };
  chromeAny.runtime = {
    ...saved.runtime,
    onStartup: { addListener: vi.fn((cb: () => void) => startup.push(cb)) },
  };
  chromeAny.storage = {
    local: {
      get: vi.fn((keys: unknown) =>
        setup.holdLocalGet
          ? new Promise((resolve) => {
              answerLocalGet = resolve;
            })
          : Promise.resolve(pick(local, keys)),
      ),
      set: vi.fn((obj: Record<string, unknown>) => {
        if (setup.failLocalSet) return Promise.reject(new Error('QUOTA_BYTES quota exceeded'));
        Object.assign(local, obj);
        return setup.holdLocalSet
          ? new Promise<void>((resolve) => {
              answerLocalSet = resolve;
            })
          : Promise.resolve();
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete local[k];
      }),
    },
    session: {
      get: vi.fn(async (keys: unknown) => pick(session, keys)),
      set: vi.fn(async (obj: Record<string, unknown>) => {
        Object.assign(session, obj);
      }),
    },
    onChanged: { addListener: vi.fn() },
  };
  chromeAny.windows = {
    get: vi.fn(async (id: number) => {
      const win = setup.windows?.[id];
      if (!win) throw new Error(`No window with id: ${id}`);
      return win;
    }),
  };
  chromeAny.tabs = {
    ...saved.tabs,
    get: vi.fn(async (id: number) => {
      const windowId = setup.tabWindows?.[id];
      if (windowId === undefined) throw new Error(`No tab with id: ${id}`);
      return { id, windowId };
    }),
    onRemoved: { addListener: vi.fn((cb: (tabId: number) => void) => removed.push(cb)) },
    onCreated: { addListener: vi.fn() },
  };
  const registry: Registry = await import('@/entrypoints/background/agent-tab-registry');
  return {
    registry,
    local,
    session,
    browserStartup: () => startup.forEach((cb) => cb()),
    tabRemoved: (tabId: number) => removed.forEach((cb) => cb(tabId)),
    answerLocalGet: (value: Record<string, unknown>) => answerLocalGet?.(value),
    answerLocalSet: () => answerLocalSet?.(),
  };
}

const agentsWindow = (id: number, tabIds: number[]) => ({
  id,
  type: 'normal',
  state: 'minimized',
  tabs: [{ id: id + 1, url: AGENT_WINDOW_PLACEHOLDER_URL }, ...tabIds.map((t) => ({ id: t }))],
});

describe('agent tab registry persistence', () => {
  it('after an extension reload, stored agent tabs outside the agents window are named for disarming', async () => {
    const env = await loadRegistry({
      local: { [AGENT_TAB_IDS_KEY]: [57, 58], [AGENT_WINDOW_KEY]: 300 },
      windows: { 300: agentsWindow(300, [58]) },
    });
    await env.registry.hydrateAgentTabRegistry();
    const dropped: number[][] = [];
    env.registry.onUntrustedAgentTabsDropped((ids) => dropped.push(ids));
    expect(dropped).toEqual([[57]]);
    expect(env.registry.isAgentOwnedTabSync(58)).toBe(true);
  });

  it('no instance marker when the pruned lists could not be stored', async () => {
    const env = await loadRegistry({
      failLocalSet: true,
      local: { [AGENT_TAB_IDS_KEY]: [57, 58], [AGENT_WINDOW_KEY]: 300 },
      windows: { 300: agentsWindow(300, [58]) },
    });
    await env.registry.hydrateAgentTabRegistry();
    await new Promise((r) => setTimeout(r, 0));
    expect(chromeAny.storage.local.set).toHaveBeenCalled();
    expect(env.session[REGISTRY_INSTANCE_KEY]).toBeUndefined();
  });

  it('a service-worker restart drops nothing', async () => {
    const env = await loadRegistry({
      local: { [AGENT_TAB_IDS_KEY]: [57, 58] },
      session: { [REGISTRY_INSTANCE_KEY]: true },
    });
    await env.registry.hydrateAgentTabRegistry();
    const dropped: number[][] = [];
    env.registry.onUntrustedAgentTabsDropped((ids) => dropped.push(ids));
    expect(dropped).toEqual([]);
  });

  it('the pruned lists are stored before the marker that makes them trusted', async () => {
    const env = await loadRegistry({
      holdLocalSet: true,
      local: { [AGENT_TAB_IDS_KEY]: [57, 58], [AGENT_WINDOW_KEY]: 300 },
      windows: { 300: agentsWindow(300, [58]) },
    });
    const hydrating = env.registry.hydrateAgentTabRegistry();
    await vi.waitFor(() => expect(chromeAny.storage.local.set).toHaveBeenCalled());
    // A worker killed here leaves no marker over the previous run's ids.
    expect(chromeAny.storage.session.set).not.toHaveBeenCalled();

    env.answerLocalSet();
    await hydrating;
    await vi.waitFor(() => expect(env.session[REGISTRY_INSTANCE_KEY]).toBe(true));
    expect(env.local[AGENT_TAB_IDS_KEY]).toEqual([58]);
  });

  it("a storage read the browser startup clear overtook is dropped (recycled ids stay the person's)", async () => {
    const env = await loadRegistry({
      holdLocalGet: true,
      session: { [REGISTRY_INSTANCE_KEY]: true },
    });
    // The hydrate the module started on load is still waiting for storage.
    expect(chromeAny.storage.local.get).toHaveBeenCalled();

    env.browserStartup();
    env.answerLocalGet({ [AGENT_TAB_IDS_KEY]: [57] });
    await env.registry.hydrateAgentTabRegistry();
    await new Promise((r) => setTimeout(r, 0));

    expect(env.registry.isAgentOwnedTabSync(57)).toBe(false);
    expect(await env.registry.isAgentOwnedTab(57)).toBe(false);
    expect(chromeAny.storage.local.remove).toHaveBeenCalledWith([
      AGENT_WINDOW_KEY,
      AGENT_TAB_IDS_KEY,
      RELEASED_TAB_IDS_KEY,
    ]);
  });

  it('the startup clear marks the instance, so ids registered after it survive a service-worker restart', async () => {
    const env = await loadRegistry();
    env.browserStartup();
    env.registry.registerAgentTab(57);
    await new Promise((r) => setTimeout(r, 0));
    expect(env.session[REGISTRY_INSTANCE_KEY]).toBe(true);

    // Service-worker restart: same extension instance, same browser run.
    const restarted = await loadRegistry({ local: env.local, session: env.session });
    await restarted.registry.hydrateAgentTabRegistry();
    expect(restarted.registry.isAgentOwnedTabSync(57)).toBe(true);
  });

  it('without the instance marker only tabs inside the validated agents window are trusted', async () => {
    const env = await loadRegistry({
      local: { [AGENT_TAB_IDS_KEY]: [57, 58], [AGENT_WINDOW_KEY]: 900 },
      windows: { 900: agentsWindow(900, [58]) },
    });
    await env.registry.hydrateAgentTabRegistry();

    expect(env.registry.isAgentOwnedTabSync(57)).toBe(false);
    expect(env.registry.isAgentOwnedTabSync(58)).toBe(true);
    // The untrusted id is gone from storage too.
    expect(env.local[AGENT_TAB_IDS_KEY]).toEqual([58]);
    expect(env.session[REGISTRY_INSTANCE_KEY]).toBe(true);
  });

  it('a recycled window id without the placeholder tab trusts nothing', async () => {
    const env = await loadRegistry({
      local: { [AGENT_TAB_IDS_KEY]: [57], [AGENT_WINDOW_KEY]: 900 },
      windows: {
        900: { id: 900, type: 'normal', tabs: [{ id: 57, url: 'https://mail.example/' }] },
      },
      tabWindows: { 57: 900 },
    });
    await env.registry.hydrateAgentTabRegistry();
    expect(env.registry.isAgentOwnedTabSync(57)).toBe(false);
    expect(await env.registry.isAgentOwnedTab(57)).toBe(false);
    expect(env.registry.getCachedAgentWindowId()).toBeNull();
  });

  it("a released tab stays the person's across a service-worker restart, agents window or not", async () => {
    const env = await loadRegistry({
      session: { [REGISTRY_INSTANCE_KEY]: true },
      tabWindows: { 58: 100 },
    });
    env.registry.registerAgentTab(58);
    env.registry.releaseAgentTabOwnership(58);
    await new Promise((r) => setTimeout(r, 0));

    const restarted = await loadRegistry({
      local: { ...env.local, [AGENT_WINDOW_KEY]: 900 },
      session: env.session,
      windows: { 900: agentsWindow(900, [58]) },
      tabWindows: { 58: 900 },
    });
    await restarted.registry.hydrateAgentTabRegistry();
    expect(restarted.registry.isReleasedAgentTab(58)).toBe(true);
    expect(restarted.registry.isAgentOwnedTabSync(58)).toBe(false);
    expect(await restarted.registry.isAgentOwnedTab(58)).toBe(false);
  });

  it('a tab that closed is not kept as released; a released tab is never registered again', async () => {
    const env = await loadRegistry({
      session: { [REGISTRY_INSTANCE_KEY]: true },
      tabWindows: { 62: 100 },
    });
    env.registry.registerAgentTab(61);
    env.registry.releaseAgentTabOwnership(61); // 61 is not open any more
    env.registry.releaseAgentTabOwnership(62);
    await new Promise((r) => setTimeout(r, 0));
    expect(env.registry.isReleasedAgentTab(61)).toBe(false);
    expect(env.registry.isReleasedAgentTab(62)).toBe(true);
    env.registry.registerAgentTab(62);
    expect(env.registry.isAgentOwnedTabSync(62)).toBe(false);
  });

  it('once hydrated, the registry keeps no forgotten ids', async () => {
    const env = await loadRegistry({ session: { [REGISTRY_INSTANCE_KEY]: true } });
    await env.registry.hydrateAgentTabRegistry();
    env.registry.registerAgentTab(63);
    env.registry.unregisterAgentTab(63);
    env.registry.releaseAgentTabOwnership(64);
    env.tabRemoved(65);
    expect(env.registry.__forgottenTabCountForTest()).toBe(0);
  });

  it('a tab released or closed while the hydrate read was in flight does not come back', async () => {
    const env = await loadRegistry({
      holdLocalGet: true,
      session: { [REGISTRY_INSTANCE_KEY]: true },
    });
    env.registry.releaseAgentTabOwnership(57);
    env.tabRemoved(59);
    env.answerLocalGet({ [AGENT_TAB_IDS_KEY]: [57, 58, 59] });
    await env.registry.hydrateAgentTabRegistry();

    expect(env.registry.isAgentOwnedTabSync(57)).toBe(false);
    expect(env.registry.isAgentOwnedTabSync(58)).toBe(true);
    expect(env.registry.isAgentOwnedTabSync(59)).toBe(false);
  });
});
