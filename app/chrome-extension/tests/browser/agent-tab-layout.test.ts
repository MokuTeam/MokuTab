import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetAgentWindowForTest,
  layOutAgentTab,
  openAgentTab,
} from '@/entrypoints/background/agent-tabs';
import { __resetAgentTabRegistryForTest } from '@/entrypoints/background/agent-tab-registry';
import {
  __resetBeforeUnloadStateForTest,
  clearDialog,
} from '@/entrypoints/background/tools/browser/dialog-tracker';
import { screenshotTool } from '@/entrypoints/background/tools/browser/screenshot';

/**
 * Chrome on Windows: a window that was created minimized is never laid out. Its
 * tabs are 0 pixels wide until they were in front in a window on the screen.
 */

const chromeAny = globalThis.chrome as any;
const WINDOW = 900;
const PLACEHOLDER = 901;

let state: string;
let front: number;
let widths: Map<number, number>;
/** What a person at the screen would notice. */
let seen: string[];

const tabOf = (id: number) => ({
  id,
  windowId: WINDOW,
  active: id === front,
  width: widths.get(id),
  url: 'https://example.com/',
  status: 'complete',
});
const layOut = () => {
  if (state === 'normal') widths.set(front, 988);
};
const capture = (tabId: number) =>
  screenshotTool.execute({ name: 's', tabId, savePng: false } as any);

beforeEach(() => {
  state = 'minimized';
  front = PLACEHOLDER;
  widths = new Map([[PLACEHOLDER, 0]]);
  seen = [];
  chromeAny.storage.session = {
    get: vi.fn().mockResolvedValue({}),
    set: vi.fn().mockResolvedValue(undefined),
  };
  chromeAny.scripting = { executeScript: vi.fn().mockResolvedValue([]) };
  chromeAny.windows = {
    create: vi.fn().mockResolvedValue({ id: WINDOW, state, tabs: [{ id: PLACEHOLDER }] }),
    get: vi.fn(async () => ({
      id: WINDOW,
      type: 'normal',
      state,
      tabs: [...widths.keys()].map(tabOf),
    })),
    getAll: vi.fn().mockResolvedValue([]),
    update: vi.fn(async (_id: number, change: any) => {
      state = change.state;
      seen.push(`${state}${change.focused === false ? ', no focus' : ''}`);
      layOut();
    }),
  };
  let next = PLACEHOLDER;
  chromeAny.tabs.create = vi.fn(async () => {
    next += 1;
    // A new tab takes the size of the one in front.
    widths.set(next, widths.get(front)!);
    return { id: next };
  });
  chromeAny.tabs.get = vi.fn(async (id: number) => tabOf(id));
  chromeAny.tabs.update = vi.fn(async (id: number) => {
    front = id;
    layOut();
  });
  chromeAny.debugger.getTargets = vi.fn().mockResolvedValue([]);
  chromeAny.debugger.attach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.detach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.sendCommand = vi.fn(async ({ tabId }: any, method: string) => {
    if (method !== 'Page.captureScreenshot') return {};
    return widths.get(tabId) ? { data: 'UE5H' } : new Promise(() => undefined);
  });
  chromeAny.downloads = { download: vi.fn().mockResolvedValue(1), search: vi.fn() };
});

afterEach(async () => {
  for (const id of widths.keys()) clearDialog(id);
  await __resetBeforeUnloadStateForTest();
  __resetAgentWindowForTest();
  __resetAgentTabRegistryForTest();
});

describe('an agent tab without a size', () => {
  it('is laid out before its first capture, once, and without the focus', async () => {
    const { tabId } = await openAgentTab({ url: 'https://example.com/' });
    expect(seen).toEqual([]);

    expect((await capture(tabId)).isError).toBe(false);
    expect((await capture(tabId)).isError).toBe(false);

    expect(seen).toEqual(['normal, no focus', 'minimized']);
    expect(front).toBe(PLACEHOLDER);
  });

  it('is laid out one after the other when two captures start together', async () => {
    const a = await openAgentTab({ url: 'https://a.example/' });
    const b = await openAgentTab({ url: 'https://b.example/' });

    await Promise.all([layOutAgentTab(a.tabId), layOutAgentTab(b.tabId)]);

    expect([widths.get(a.tabId), widths.get(b.tabId)]).toEqual([988, 988]);
    expect([state, front]).toEqual(['minimized', PLACEHOLDER]);
  });

  it('stays in a window that the person opened', async () => {
    const { tabId } = await openAgentTab({ url: 'https://example.com/' });
    state = 'normal';

    await layOutAgentTab(tabId);

    expect(widths.get(tabId)).toBe(988);
    expect(seen).toEqual([]);
    expect(front).toBe(PLACEHOLDER);
  });

  it('leaves the window minimized when Chrome refuses to show it', async () => {
    const { tabId } = await openAgentTab({ url: 'https://example.com/' });
    chromeAny.windows.update = vi.fn(async (_id: number, change: any) => {
      if (change.state === 'normal') throw new Error('refused');
      seen.push(change.state);
    });

    await layOutAgentTab(tabId);

    expect(seen).toEqual(['minimized']);
    expect(front).toBe(PLACEHOLDER);
  });

  it.each([
    ['show the window', 'normal'],
    ['minimize it', 'minimized'],
  ])('does not hold the next one when Chrome never answers to %s', async (_name, stuck) => {
    const a = await openAgentTab({ url: 'https://a.example/' });
    const b = await openAgentTab({ url: 'https://b.example/' });
    const update = chromeAny.windows.update;
    let stuckOnce = false;
    chromeAny.windows.update = vi.fn((id: number, change: any) => {
      if (stuckOnce || change.state !== stuck) return update(id, change);
      stuckOnce = true;
      return new Promise(() => undefined);
    });
    vi.useFakeTimers();
    try {
      const both = Promise.all([layOutAgentTab(a.tabId), layOutAgentTab(b.tabId)]);
      // The outer 10 s limit alone would let the second tab minimize the window.
      await vi.advanceTimersByTimeAsync(5_000);
      const updates = chromeAny.windows.update.mock.calls.map(([, change]: any[]) => change.state);
      await vi.advanceTimersByTimeAsync(5_000);
      await both;
      if (stuck === 'normal') expect(updates.slice(0, 2)).toEqual(['normal', 'minimized']);
    } finally {
      vi.useRealTimers();
    }

    expect(widths.get(b.tabId)).toBe(988);
    expect(chromeAny.windows.update).toHaveBeenCalledWith(WINDOW, { state: 'minimized' });
  });

  it('is left alone when it has a size', async () => {
    widths.set(PLACEHOLDER, 988);
    const { tabId } = await openAgentTab({ url: 'https://example.com/' });

    expect((await capture(tabId)).isError).toBe(false);

    expect(seen).toEqual([]);
    expect(chromeAny.tabs.update).not.toHaveBeenCalled();
  });
});
