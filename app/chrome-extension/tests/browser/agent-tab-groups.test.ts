import { beforeEach, describe, expect, it, vi } from 'vitest';
import { groupAgentTabs, groupColorFor } from '@/entrypoints/background/agent-tabs';

const chromeAny = globalThis.chrome as any;

/** Tabs by id, with the window each lives in; groups per window with a title. */
let windowOf: Record<number, number>;
let groups: Array<{ id: number; windowId: number; title: string }>;
let nextGroup: number;

beforeEach(() => {
  windowOf = { 1: 10, 2: 10, 3: 20, 4: 10 };
  groups = [];
  nextGroup = 500;
  chromeAny.tabs.get = vi.fn(async (id: number) => {
    if (!(id in windowOf)) throw new Error('No tab with id');
    return { id, windowId: windowOf[id], pinned: id === 5 };
  });
  windowOf[5] = 10;
  windowOf[6] = 30;
  chromeAny.windows = { ...chromeAny.windows };
  chromeAny.windows.get = vi.fn(async (id: number) => ({
    id,
    type: id === 30 ? 'popup' : 'normal',
  }));
  chromeAny.tabs.group = vi.fn(async (options: any) => {
    if (typeof options.groupId === 'number') return options.groupId;
    const id = nextGroup++;
    groups.push({ id, windowId: options.createProperties.windowId, title: '' });
    return id;
  });
  chromeAny.tabGroups = {
    query: vi.fn(async (q: { windowId: number; title: string }) =>
      groups.filter((g) => g.windowId === q.windowId && g.title === q.title),
    ),
    update: vi.fn(async (id: number, props: { title: string }) => {
      groups.find((g) => g.id === id)!.title = props.title;
    }),
  };
});

describe('groupAgentTabs', () => {
  it('makes one group per window, titled and colored by name', async () => {
    const result = await groupAgentTabs({ tabIds: [1, 2, 3], title: 'acme/invoice-check' });
    expect(result.grouped).toEqual([1, 2, 3]);
    expect(chromeAny.tabs.group).toHaveBeenCalledTimes(2);
    expect(chromeAny.tabs.group).toHaveBeenCalledWith({
      tabIds: [1, 2],
      createProperties: { windowId: 10 },
    });
    expect(chromeAny.tabs.group).toHaveBeenCalledWith({
      tabIds: [3],
      createProperties: { windowId: 20 },
    });
    expect(groups.map((g) => g.title)).toEqual(['acme/invoice-check', 'acme/invoice-check']);
    expect(chromeAny.tabGroups.update).toHaveBeenCalledWith(500, {
      title: 'acme/invoice-check',
      color: groupColorFor('acme/invoice-check'),
    });
  });

  it('adds later tabs to the window group with that title', async () => {
    await groupAgentTabs({ tabIds: [1], title: 'acme' });
    await groupAgentTabs({ tabIds: [2], title: 'acme' });
    expect(chromeAny.tabs.group).toHaveBeenLastCalledWith({ tabIds: [2], groupId: 500 });
    expect(groups).toHaveLength(1);
  });

  it("retitles by moving only the named tabs, never another session's", async () => {
    await groupAgentTabs({ tabIds: [1, 2], title: 'old name' });
    // Tab 4 belongs to another session and sits in its own group in the same window.
    await groupAgentTabs({ tabIds: [4], title: 'other session' });
    await groupAgentTabs({ tabIds: [1, 2], title: 'new name' });
    const moved = chromeAny.tabs.group.mock.calls.map((c: any[]) => c[0].tabIds).flat();
    expect(moved.filter((id: number) => id === 4)).toHaveLength(1);
    expect(groups.find((g) => g.title === 'other session')).toBeDefined();
    expect(groups.find((g) => g.title === 'new name')).toBeDefined();
  });

  it("keeps the color stable per name and within Chrome's palette", () => {
    expect(groupColorFor('acme')).toBe(groupColorFor('acme'));
    const palette = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
    for (const name of ['a', 'acme/one', 'x'.repeat(40)]) {
      expect(palette).toContain(groupColorFor(name));
    }
  });

  it('skips a tab that is gone and reports a failing window', async () => {
    const gone = await groupAgentTabs({ tabIds: [1, 99], title: 'acme' });
    expect(gone.grouped).toEqual([1]);
    expect(gone.skipped).toEqual([{ tabId: 99, reason: 'tab is gone' }]);

    chromeAny.tabs.group = vi.fn(async () => {
      throw new Error('Tabs cannot be edited right now');
    });
    const failed = await groupAgentTabs({ tabIds: [3], title: 'acme' });
    expect(failed.grouped).toEqual([]);
    expect(failed.skipped[0]).toEqual({ tabId: 3, reason: 'Tabs cannot be edited right now' });
  });

  it('leaves pinned tabs and popup windows alone', async () => {
    const result = await groupAgentTabs({ tabIds: [1, 5, 6], title: 'acme' });
    expect(result.grouped).toEqual([1]);
    expect(result.skipped).toEqual([
      { tabId: 5, reason: 'tab is pinned' },
      { tabId: 6, reason: 'tab is not in a normal window' },
    ]);
  });

  it('never joins a group whose title only matches as a pattern', async () => {
    groups.push({ id: 900, windowId: 10, title: 'acme/x' });
    chromeAny.tabGroups.query = vi.fn(async (q: any) =>
      groups.filter((g) => g.windowId === q.windowId),
    );
    await groupAgentTabs({ tabIds: [1], title: 'acme/*' });
    expect(chromeAny.tabs.group).toHaveBeenCalledWith({
      tabIds: [1],
      createProperties: { windowId: 10 },
    });
  });

  it('rejects a missing title or bad tab ids', async () => {
    await expect(groupAgentTabs({ tabIds: [1], title: '  ' })).rejects.toThrow(/title/);
    await expect(groupAgentTabs({ tabIds: ['x'], title: 'a' })).rejects.toThrow(/tabIds/);
    expect(chromeAny.tabs.group).not.toHaveBeenCalled();
  });
});
