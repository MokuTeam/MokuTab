import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_HIGHLIGHT_ELEMENTS,
  OWNER_TABS_KEY,
  OWNER_TAB_DONE_MESSAGE,
  closeOwnerSet,
  installOwnerTabListeners,
  listOwnerTabs,
  noteOwnerTab,
  openOwnerTabs,
} from '@/entrypoints/background/owner-tabs';
import { ownerTabsTool } from '@/entrypoints/background/tools/browser/owner-tabs';

const chromeAny = globalThis.chrome as any;

let store: Record<string, unknown>;
/** Live tabs: id -> { windowId, url }. */
let tabs: Map<number, { windowId: number; url: string; title?: string }>;
let windows: Set<number>;
let nextTab: number;
let nextWindow: number;
let groupCalls: Array<{ tabIds: number[]; title?: string }>;
let injectFails: Set<number>;
let updated: Array<(id: number, change: any) => void>;
let removed: Array<(id: number) => void>;
let messages: Array<(message: any, sender: any) => void>;
let startups: Array<() => void>;

/** The shadow root of the last banner (the page script closes it, so capture it at creation). */
let lastRoot: ShadowRoot | null = null;

/** Banner root hosts the page script created, by tab (the jsdom document stands in for every tab). */
function bannerHost(): HTMLElement | null {
  return document.getElementById('__mokutab_owner_banner');
}

beforeEach(() => {
  store = {};
  tabs = new Map();
  windows = new Set();
  nextTab = 100;
  nextWindow = 10;
  groupCalls = [];
  injectFails = new Set();
  updated = [];
  removed = [];
  messages = [];
  startups = [];
  document.body.innerHTML = '';
  bannerHost()?.remove();
  lastRoot = null;
  vi.restoreAllMocks();
  const attach = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
    lastRoot = attach.call(this, init);
    return lastRoot;
  });

  chromeAny.storage = {
    ...chromeAny.storage,
    local: {
      get: vi.fn(async (key: string) =>
        key in store ? { [key]: JSON.parse(JSON.stringify(store[key])) } : {},
      ),
      set: vi.fn(async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) store[k] = JSON.parse(JSON.stringify(v));
      }),
    },
  };
  chromeAny.i18n = { getMessage: (key: string) => (key === 'ownerTabDone' ? 'Done' : '') };
  chromeAny.runtime = {
    ...chromeAny.runtime,
    id: 'ownextension',
    sendMessage: vi.fn(),
    onMessage: { addListener: (fn: any) => messages.push(fn) },
    onStartup: { addListener: (fn: any) => startups.push(fn) },
  };
  chromeAny.windows = {
    get: vi.fn(async (id: number) => {
      if (!windows.has(id)) throw new Error('No window');
      return { id, type: 'normal' };
    }),
    create: vi.fn(async (opts: any) => {
      const id = nextWindow++;
      windows.add(id);
      const tabId = nextTab++;
      tabs.set(tabId, { windowId: id, url: opts.url });
      return { id, tabs: [{ id: tabId }] };
    }),
    update: vi.fn(async () => ({})),
  };
  chromeAny.tabs = {
    ...chromeAny.tabs,
    get: vi.fn(async (id: number) => {
      const tab = tabs.get(id);
      if (!tab) throw new Error('No tab');
      return {
        id,
        windowId: tab.windowId,
        url: tab.url,
        title: tab.title,
        status: 'complete',
        pinned: false,
      };
    }),
    create: vi.fn(async (opts: any) => {
      const id = nextTab++;
      tabs.set(id, { windowId: opts.windowId, url: opts.url });
      return { id };
    }),
    remove: vi.fn(async (id: number) => {
      tabs.delete(id);
    }),
    onUpdated: {
      addListener: (fn: any) => updated.push(fn),
      removeListener: (fn: any) => {
        updated = updated.filter((f) => f !== fn);
      },
    },
    onRemoved: { addListener: (fn: any) => removed.push(fn) },
    group: vi.fn(async (options: any) => {
      groupCalls.push({ tabIds: options.tabIds });
      return 700;
    }),
  };
  chromeAny.tabGroups = {
    query: vi.fn(async () => []),
    update: vi.fn(async (_id: number, props: { title: string }) => {
      groupCalls[groupCalls.length - 1].title = props.title;
    }),
  };
  chromeAny.scripting = {
    executeScript: vi.fn(async (injection: any) => {
      if (injectFails.has(injection.target.tabId)) throw new Error('Cannot access a chrome:// URL');
      return [{ result: injection.func(...injection.args) }];
    }),
  };
});

const url = (path: string) => `https://example.com/${path}`;

describe('chrome_owner_tabs open', () => {
  it('opens the tabs in one new unfocused window, grouped under the set name', async () => {
    const result = await openOwnerTabs({
      set: 'acme/invoice-check',
      tabs: [{ url: url('a'), note: 'check the total' }, { url: url('b') }],
    });
    expect(result.set).toBe('acme/invoice-check');
    expect(result.window_id).toBe(10);
    expect(result.tabs.map((t) => t.url)).toEqual([url('a'), url('b')]);
    expect(chromeAny.windows.create).toHaveBeenCalledWith({ url: url('a'), focused: false });
    expect(groupCalls).toEqual([{ tabIds: [100, 101], title: 'acme/invoice-check' }]);
    const listed = await listOwnerTabs({});
    expect(listed.sets[0].tabs.map((t) => t.note)).toEqual(['check the total', undefined]);
  });

  it('focus:true focuses the window', async () => {
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a') }], focus: true });
    expect(chromeAny.windows.create).toHaveBeenCalledWith({ url: url('a'), focused: true });
  });

  it('opening a set that exists adds to its window; a gone window opens a new one', async () => {
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a') }] });
    const added = await openOwnerTabs({ set: 's', tabs: [{ url: url('b') }] });
    expect(added.window_id).toBe(10);
    expect(chromeAny.windows.create).toHaveBeenCalledTimes(1);
    expect(chromeAny.tabs.create).toHaveBeenCalledWith({
      windowId: 10,
      url: url('b'),
      active: false,
    });
    expect((await listOwnerTabs({ set: 's' })).sets[0].tabs).toHaveLength(2);

    windows.delete(10);
    const again = await openOwnerTabs({ set: 's', tabs: [{ url: url('c') }] });
    expect(again.window_id).toBe(11);
  });

  it('refuses more than 20 tabs, a bad set name and bad URLs, opening nothing', async () => {
    const many = Array.from({ length: 21 }, (_, i) => ({ url: url(String(i)) }));
    await expect(openOwnerTabs({ set: 's', tabs: many })).rejects.toThrow(/At most 20/);
    await expect(openOwnerTabs({ set: '', tabs: [{ url: url('a') }] })).rejects.toThrow(
      /set must be/,
    );
    await expect(openOwnerTabs({ set: 'x'.repeat(41), tabs: [{ url: url('a') }] })).rejects.toThrow(
      /set must be/,
    );
    await expect(
      openOwnerTabs({ set: 's', tabs: [{ url: 'javascript:alert(1)' }] }),
    ).rejects.toThrow(/url/);
    await expect(openOwnerTabs({ set: 's', tabs: [{ url: 'nope' }] })).rejects.toThrow(/url/);
    const twenty = Array.from({ length: 20 }, (_, i) => ({ url: url(String(i)) }));
    await expect(openOwnerTabs({ set: 's', tabs: twenty })).resolves.toBeDefined();
    expect(chromeAny.windows.create).toHaveBeenCalledTimes(1);
  });

  it('a tab where injection is impossible still opens, with banner:false', async () => {
    injectFails.add(100);
    const result = await openOwnerTabs({
      set: 's',
      tabs: [{ url: 'chrome://version' }, { url: url('b') }],
    });
    expect(result.tabs.map((t) => t.banner)).toEqual([false, true]);
    expect(tabs.has(100)).toBe(true);
  });
});

describe('banner and highlight', () => {
  it('shows a note with markup literally, as text', async () => {
    const note = '<img src=x onerror=alert(1)> <b>bold</b>';
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a'), note }] });
    expect(bannerHost()).not.toBeNull();
    expect(lastRoot!.querySelector('img')).toBeNull();
    expect(lastRoot!.querySelector('b')).toBeNull();
    expect(lastRoot!.textContent).toContain(note);
  });

  it('caps a note at 500 characters', async () => {
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a'), note: 'n'.repeat(900) }] });
    const listed = await listOwnerTabs({});
    expect(listed.sets[0].tabs[0].note).toHaveLength(500);
  });

  it('outlines at most 20 matches and survives an invalid selector', async () => {
    document.body.innerHTML = Array.from({ length: 30 }, () => '<p class="row">x</p>').join('');
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a'), highlight: '.row' }] });
    expect(document.querySelectorAll('[data-mokutab-owner-hl]')).toHaveLength(
      MAX_HIGHLIGHT_ELEMENTS,
    );
    const first = document.querySelector('.row') as HTMLElement;
    expect(first.style.getPropertyValue('outline')).toContain('solid');

    await noteOwnerTab({ set: 's', tab_id: 100, highlight: '[[[bad' });
    expect(document.querySelectorAll('[data-mokutab-owner-hl]')).toHaveLength(0);
    expect(bannerHost()).not.toBeNull();
  });

  it('is a fixed, high z-index host that does not touch the page layout', async () => {
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a') }] });
    const host = bannerHost()!;
    expect(host.style.getPropertyValue('position')).toBe('fixed');
    expect(Number(host.style.getPropertyValue('z-index'))).toBeGreaterThan(1_000_000);
    expect(host.parentElement).toBe(document.documentElement);
  });

  it('shows again after a reload, until the owner presses Done', async () => {
    installOwnerTabListeners();
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a'), note: 'look' }] });
    bannerHost()!.remove();
    updated.forEach((fn) => fn(100, { status: 'complete' }));
    await vi.waitFor(() => expect(bannerHost()).not.toBeNull());

    // The Done button sends the message the background marks the tab done with.
    const sent = vi.spyOn(chromeAny.runtime, 'sendMessage');
    const done = clickDone();
    expect(done).toBe(true);
    expect(sent).toHaveBeenCalledWith({ type: OWNER_TAB_DONE_MESSAGE });
    expect(bannerHost()).toBeNull();
    messages.forEach((fn) =>
      fn({ type: OWNER_TAB_DONE_MESSAGE }, { id: 'ownextension', tab: { id: 100 } }),
    );
    await vi.waitFor(async () => expect((await listOwnerTabs({})).sets[0].tabs[0].done).toBe(true));

    updated.forEach((fn) => fn(100, { status: 'complete' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(bannerHost()).toBeNull();
  });

  it('ignores a done message from a page or another extension', async () => {
    installOwnerTabListeners();
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a') }] });
    messages.forEach((fn) =>
      fn({ type: OWNER_TAB_DONE_MESSAGE }, { id: 'someone-else', tab: { id: 100 } }),
    );
    messages.forEach((fn) => fn({ type: OWNER_TAB_DONE_MESSAGE }, { id: 'ownextension' }));
    await new Promise((r) => setTimeout(r, 20));
    expect((await listOwnerTabs({})).sets[0].tabs[0].done).toBe(false);
  });
});

/** Press the banner's Done button (the last button of the banner). */
function clickDone(): boolean {
  if (!bannerHost()) return false;
  const buttons = lastRoot?.querySelectorAll('button');
  const done = buttons ? buttons[buttons.length - 1] : null;
  done?.dispatchEvent(new Event('click'));
  return Boolean(done);
}

describe('note, list and close', () => {
  it('note changes the banner and clears with an empty string', async () => {
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a'), note: 'one' }] });
    const changed = await noteOwnerTab({ set: 's', tab_id: 100, note: 'two', highlight: 'h1' });
    expect(changed).toEqual({ set: 's', tab_id: 100, banner: true });
    let tab = (await listOwnerTabs({})).sets[0].tabs[0];
    expect([tab.note, tab.highlight]).toEqual(['two', 'h1']);
    await noteOwnerTab({ set: 's', tab_id: 100, note: '', highlight: '' });
    tab = (await listOwnerTabs({})).sets[0].tabs[0];
    expect([tab.note, tab.highlight]).toEqual([undefined, undefined]);
    await expect(noteOwnerTab({ set: 's', tab_id: 999, note: 'x' })).rejects.toThrow(/not in set/);
  });

  it('a tab that closes leaves its set, and an empty set disappears', async () => {
    installOwnerTabListeners();
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a') }, { url: url('b') }] });
    tabs.delete(100);
    removed.forEach((fn) => fn(100));
    await vi.waitFor(async () => expect((await listOwnerTabs({})).sets[0].tabs).toHaveLength(1));
    tabs.delete(101);
    removed.forEach((fn) => fn(101));
    await vi.waitFor(async () => expect((await listOwnerTabs({})).sets).toEqual([]));
    expect(store[OWNER_TABS_KEY] as object).toEqual({});
  });

  it('list prunes tabs that vanished without an event (a browser restart)', async () => {
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a') }, { url: url('b') }] });
    tabs.delete(101);
    const listed = await listOwnerTabs({ set: 's' });
    expect(listed.sets[0].tabs.map((t) => t.tab_id)).toEqual([100]);
  });

  it('close closes only the tabs still in that set', async () => {
    await openOwnerTabs({ set: 'one', tabs: [{ url: url('a') }, { url: url('b') }] });
    await openOwnerTabs({ set: 'two', tabs: [{ url: url('c') }] });
    tabs.delete(101); // the user closed it already
    tabs.set(500, { windowId: 10, url: url('mine') }); // a tab that was never in a set
    const closed = await closeOwnerSet({ set: 'one' });
    expect(closed).toEqual({ set: 'one', closed: [100] });
    expect(tabs.has(500)).toBe(true);
    expect([...tabs.keys()].sort()).toEqual([102, 500]);
    expect((await listOwnerTabs({})).sets.map((s) => s.set)).toEqual(['two']);
  });
});

describe('robustness', () => {
  it("forgets every set when the browser starts: old tab ids may name the user's tabs", async () => {
    installOwnerTabListeners();
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a'), note: 'look' }] });
    // After the restart tab 100 is one of the user's tabs.
    startups.forEach((fn) => fn());
    bannerHost()?.remove();
    updated.forEach((fn) => fn(100, { status: 'complete' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(bannerHost()).toBeNull();
    expect((await listOwnerTabs({})).sets).toEqual([]);
    expect((await closeOwnerSet({ set: 's' })).closed).toEqual([]);
    expect(tabs.has(100)).toBe(true);
  });

  it('keeps the tabs already opened registered when a later one fails', async () => {
    let calls = 0;
    chromeAny.tabs.create = vi.fn(async (opts: any) => {
      if (++calls === 2) throw new Error('window closed');
      const id = nextTab++;
      tabs.set(id, { windowId: opts.windowId, url: opts.url });
      return { id };
    });
    await expect(
      openOwnerTabs({ set: 's', tabs: [{ url: url('a') }, { url: url('b') }, { url: url('c') }] }),
    ).rejects.toThrow(/window closed.*2 tab\(s\) were opened/);
    const listed = await listOwnerTabs({});
    expect(listed.sets[0].tabs.map((t) => t.tab_id)).toEqual([100, 101]);
    expect((await closeOwnerSet({ set: 's' })).closed).toEqual([100, 101]);
  });

  it('add on an unknown set is an error and opens nothing', async () => {
    await expect(openOwnerTabs({ set: 'typo', tabs: [{ url: url('a') }] }, 'add')).rejects.toThrow(
      /Unknown set/,
    );
    expect(chromeAny.windows.create).not.toHaveBeenCalled();
    await openOwnerTabs({ set: 's', tabs: [{ url: url('a') }] });
    await expect(
      openOwnerTabs({ set: 's', tabs: [{ url: url('b') }] }, 'add'),
    ).resolves.toBeDefined();
  });
});

describe('set names that are also Object.prototype keys', () => {
  const NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];

  for (const name of NAMES) {
    it(`"${name}" is an ordinary set: opened, listed, noted and closed, and nothing leaks onto objects`, async () => {
      const opened = await openOwnerTabs({ set: name, tabs: [{ url: url('a'), note: 'look' }] });
      expect(opened.set).toBe(name);
      expect(opened.tabs).toHaveLength(1);
      // The window and tab are registered, not orphaned.
      const listed = (await listOwnerTabs({})).sets as any[];
      expect(listed.map((s) => s.set)).toEqual([name]);
      expect(listed[0].tabs.map((t: any) => t.tab_id)).toEqual([opened.tabs[0].tab_id]);
      // No plain object gained the set's fields.
      expect(({} as any).windowId).toBeUndefined();
      expect(({} as any).tabs).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'windowId')).toBe(false);

      await noteOwnerTab({ set: name, tab_id: opened.tabs[0].tab_id, note: 'again' });
      const added = await openOwnerTabs({ set: name, tabs: [{ url: url('b') }] }, 'add');
      expect(added.window_id).toBe(opened.window_id);

      const closed = await closeOwnerSet({ set: name });
      expect(closed.closed.sort()).toEqual([opened.tabs[0].tab_id, added.tabs[0].tab_id].sort());
      expect((await listOwnerTabs({})).sets).toEqual([]);
    });
  }

  it('add, note and close on such a name that was never opened do not find a set', async () => {
    await expect(
      openOwnerTabs({ set: 'constructor', tabs: [{ url: url('a') }] }, 'add'),
    ).rejects.toThrow(/Unknown set/);
    await expect(noteOwnerTab({ set: '__proto__', tab_id: 100, note: 'x' })).rejects.toThrow(
      /not in set/,
    );
    expect((await closeOwnerSet({ set: 'toString' })).closed).toEqual([]);
    expect(tabs.size).toBe(0);
  });

  it('the removed listener drops a tab of such a set from the stored registry', async () => {
    installOwnerTabListeners();
    const opened = await openOwnerTabs({ set: '__proto__', tabs: [{ url: url('a') }] });
    const tabId = opened.tabs[0].tab_id;
    // The tab stays in the mock, so list's own pruning cannot hide a listener that does nothing.
    expect(Object.keys(store[OWNER_TABS_KEY] as object)).toEqual(['__proto__']);
    removed.forEach((fn) => fn(tabId));
    await vi.waitFor(() => expect(store[OWNER_TABS_KEY] as object).toEqual({}));
    expect(tabs.has(tabId)).toBe(true);
    expect(({} as any).windowId).toBeUndefined();
  });

  it('the done message marks a tab of such a set done in the stored registry', async () => {
    installOwnerTabListeners();
    const opened = await openOwnerTabs({ set: '__proto__', tabs: [{ url: url('a') }] });
    const tabId = opened.tabs[0].tab_id;
    const stored = () => Object.entries(store[OWNER_TABS_KEY] as any)[0][1] as any;
    expect(stored().tabs[tabId].done).toBeFalsy();
    messages.forEach((fn) =>
      fn({ type: OWNER_TAB_DONE_MESSAGE }, { id: 'ownextension', tab: { id: tabId } }),
    );
    await vi.waitFor(() => expect(stored().tabs[tabId].done).toBe(true));
  });

  // A guard: JSON.parse makes an own key, so this passes on master as well.
  it('reads a store that already holds a literal __proto__ key as an ordinary set', async () => {
    store[OWNER_TABS_KEY] = JSON.parse(
      '{"__proto__":{"windowId":10,"tabs":{"100":{"url":"https://example.com/a"}}}}',
    );
    windows.add(10);
    tabs.set(100, { windowId: 10, url: 'https://example.com/a' });
    const listed = (await listOwnerTabs({})).sets as any[];
    expect(listed.map((s) => s.set)).toEqual(['__proto__']);
    expect((await closeOwnerSet({ set: '__proto__' })).closed).toEqual([100]);
  });

  it('a set stored under such a name survives the storage round trip', async () => {
    await openOwnerTabs({ set: '__proto__', tabs: [{ url: url('a') }] });
    await openOwnerTabs({ set: 'plain', tabs: [{ url: url('b') }] });
    const names = ((await listOwnerTabs({})).sets as any[]).map((s) => s.set).sort();
    expect(names).toEqual(['__proto__', 'plain']);
  });
});

describe('the tool', () => {
  it('replies with JSON and never reports opened_tab_ids', async () => {
    const result = await ownerTabsTool.execute({
      action: 'open',
      set: 's',
      tabs: [{ url: url('a') }],
    });
    expect(result.isError).toBe(false);
    const body = JSON.parse((result.content[0] as any).text);
    expect(body.tabs[0].tab_id).toBe(100);
    expect('opened_tab_ids' in (result as object)).toBe(false);
    expect(JSON.stringify(body)).not.toContain('opened_tab_ids');
  });

  it('answers errors as tool errors', async () => {
    const result = await ownerTabsTool.execute({ action: 'open', set: 's', tabs: [] });
    expect(result.isError).toBe(true);
    const bad = await ownerTabsTool.execute({ action: 'zap' });
    expect(bad.isError).toBe(true);
  });
});
