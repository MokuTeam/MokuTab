import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_KEEP_PATTERNS,
  MAX_KEEP_PATTERN_LENGTH,
  matchesKeepPattern,
  normalizeKeepPatterns,
} from '@mokuhub/mokutab-shared';
import { STORAGE_KEYS } from '@/common/constants';
import { readTabKeepPatterns, writeTabKeepPatterns } from '@/common/tab-hygiene';
import { agentTabInfo, closeAgentTab } from '@/entrypoints/background/agent-tabs';

describe('normalizeKeepPatterns', () => {
  it('splits text into trimmed lines and drops blanks and comments', () => {
    expect(
      normalizeKeepPatterns('  mail.example.com/*  \n\n# a note\n   \r\n*.example.com/reports/*'),
    ).toEqual(['mail.example.com/*', '*.example.com/reports/*']);
  });

  it('takes a stored array and ignores non-strings', () => {
    expect(normalizeKeepPatterns(['a.example.com/*', 3, null, ' # x', ''])).toEqual([
      'a.example.com/*',
    ]);
    expect(normalizeKeepPatterns(undefined)).toEqual([]);
    expect(normalizeKeepPatterns(42)).toEqual([]);
  });

  it('drops patterns over 200 characters and keeps at most 50', () => {
    const long = 'a.example.com/' + 'x'.repeat(MAX_KEEP_PATTERN_LENGTH);
    const exact = 'a.example.com/' + 'x'.repeat(MAX_KEEP_PATTERN_LENGTH - 'a.example.com/'.length);
    expect(normalizeKeepPatterns([long, exact])).toEqual([exact]);
    const many = Array.from({ length: 80 }, (_, i) => `h${i}.example.com/*`);
    const kept = normalizeKeepPatterns(many.join('\n'));
    expect(kept).toHaveLength(MAX_KEEP_PATTERNS);
    expect(kept[0]).toBe('h0.example.com/*');
    expect(kept[49]).toBe('h49.example.com/*');
  });
});

describe('matchesKeepPattern', () => {
  const match = (url: unknown, ...patterns: string[]) => matchesKeepPattern(url, patterns);

  it('ignores the scheme and matches the whole rest of the URL', () => {
    expect(match('https://mail.example.com/inbox', 'mail.example.com/*')).toBe(true);
    expect(match('http://mail.example.com/inbox', 'mail.example.com/*')).toBe(true);
    expect(match('https://mail.example.com/inbox', 'mail.example.com/inbox')).toBe(true);
    expect(match('https://mail.example.com/inbox/more', 'mail.example.com/inbox')).toBe(false);
    expect(match('https://other.example.com/inbox', 'mail.example.com/*')).toBe(false);
  });

  it('lets * match any run of characters, including none and across slashes', () => {
    expect(match('https://a.example.com/reports/2026/q1?x=1#top', '*.example.com/reports/*')).toBe(
      true,
    );
    expect(match('https://example.com/reports/x', '*.example.com/reports/*')).toBe(false);
    expect(match('https://example.com/reports/', 'example.com/reports/*')).toBe(true);
    expect(match('https://example.com/a?id=7#frag', 'example.com/a?id=*#frag')).toBe(true);
    expect(match('https://example.com/anything', '*')).toBe(true);
  });

  it('treats everything but * literally, regex characters included', () => {
    expect(match('https://exampleXcom/a', 'example.com/a')).toBe(false);
    expect(match('https://example.com/a+b', 'example.com/a+b')).toBe(true);
    expect(match('https://example.com/aab', 'example.com/a+b')).toBe(false);
    expect(match('https://example.com/(x)', 'example.com/(x)')).toBe(true);
  });

  it('compares the host case-insensitively and the rest exactly', () => {
    expect(match('https://MAIL.Example.COM/Inbox', 'mail.example.com/Inbox')).toBe(true);
    expect(match('https://mail.example.com/Inbox', 'MAIL.EXAMPLE.COM/Inbox')).toBe(true);
    expect(match('https://mail.example.com/Inbox', 'mail.example.com/inbox')).toBe(false);
  });

  it('accepts a pattern written with a scheme, and ignores a bad url or empty list', () => {
    expect(match('https://mail.example.com/inbox', 'https://mail.example.com/*')).toBe(true);
    expect(match(undefined, '*')).toBe(false);
    expect(match('', '*')).toBe(false);
    expect(matchesKeepPattern('https://example.com/', [])).toBe(false);
  });

  it('stays fast on a hostile pattern', () => {
    const started = Date.now();
    const pattern = Array.from({ length: 60 }, () => 'a*').join('') + 'b';
    expect(match('https://example.com/' + 'a'.repeat(2000), pattern)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

function memoryStorage(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  return {
    store,
    storage: {
      get: vi.fn(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]]));
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        Object.assign(store, items);
      }),
    },
  };
}

describe('the keep list setting', () => {
  it('is empty by default and round-trips through storage, normalized', async () => {
    const mem = memoryStorage();
    expect(await readTabKeepPatterns(mem.storage)).toEqual([]);

    const saved = await writeTabKeepPatterns(mem.storage, '# inbox\nmail.example.com/*\n\n');
    expect(saved).toEqual(['mail.example.com/*']);
    expect(mem.store[STORAGE_KEYS.TAB_KEEP_PATTERNS]).toEqual(['mail.example.com/*']);
    expect(await readTabKeepPatterns(mem.storage)).toEqual(['mail.example.com/*']);
  });

  it('reads an empty list when storage fails or holds junk', async () => {
    expect(
      await readTabKeepPatterns({
        get: async () => {
          throw new Error('unavailable');
        },
      }),
    ).toEqual([]);
    const junk = memoryStorage({ [STORAGE_KEYS.TAB_KEEP_PATTERNS]: { a: 1 } });
    expect(await readTabKeepPatterns(junk.storage)).toEqual([]);
  });
});

describe('agentTabInfo and closeAgentTab with a keep list', () => {
  let patterns: string[];
  let tabs: Record<number, Record<string, unknown>>;

  beforeEach(() => {
    patterns = [];
    tabs = {};
    (chrome.storage.local as any) = {
      get: vi.fn(async () => ({ [STORAGE_KEYS.TAB_KEEP_PATTERNS]: patterns })),
    };
    (chrome.tabs.get as any) = vi.fn(async (id: number) => {
      if (!tabs[id]) throw new Error('No tab with id');
      return tabs[id];
    });
    (chrome.tabs.remove as any) = vi.fn(async (id: number) => {
      delete tabs[id];
    });
    (chrome as any).windows = { get: vi.fn(async () => ({ focused: false })) };
  });

  const tab = (id: number, extra: Record<string, unknown> = {}) => {
    tabs[id] = {
      id,
      windowId: 1,
      url: `https://site${id}.example.com/page`,
      active: false,
      ...extra,
    };
  };

  it('previews only the origin of a settled tab', async () => {
    const url = 'https://1234567-sb1.app.netsuite.com/path?q=example#part';
    tab(1, { status: 'complete', url, title: 'private' });
    expect(await agentTabInfo({ tabId: 1, origin_only: true })).toEqual({
      tabId: 1,
      exists: true,
      origin: 'https://1234567-sb1.app.netsuite.com',
    });
    for (const extra of [
      { pendingUrl: 'https://1234567.app.netsuite.com/' },
      { status: 'loading' },
      { discarded: true },
      { url: 'about:blank' },
      { url: 'invalid' },
      { url: '' },
    ]) {
      tab(1, { status: 'complete', url, ...extra });
      expect(await agentTabInfo({ tabId: 1, origin_only: true })).toEqual({
        tabId: 1,
        exists: true,
      });
    }
    expect(await agentTabInfo({ tabId: 2, origin_only: true })).toEqual({
      tabId: 2,
      exists: false,
    });
  });

  it('reports pinned and keep: pinned for a pinned tab', async () => {
    tab(1, { pinned: true });
    const info = await agentTabInfo({ tabId: 1 });
    expect(info).toMatchObject({ exists: true, pinned: true, keep: 'pinned' });
  });

  it('reports keep: url_pattern for a matched tab, and nothing for the rest', async () => {
    patterns = ['site2.example.com/*'];
    tab(2);
    tab(3);
    const matched = await agentTabInfo({ tabId: 2 });
    expect(matched).toMatchObject({ pinned: false, keep: 'url_pattern' });
    const plain = await agentTabInfo({ tabId: 3 });
    expect(plain.pinned).toBe(false);
    expect(plain).not.toHaveProperty('keep');
  });

  it('matches against the pending URL while a tab loads', async () => {
    patterns = ['site4.example.com/*'];
    tab(4, { url: '', pendingUrl: 'https://site4.example.com/page' });
    expect(await agentTabInfo({ tabId: 4 })).toMatchObject({ keep: 'url_pattern' });
  });

  it('skip_if_kept leaves a pinned and a matched tab open, and answers skipped: kept', async () => {
    patterns = ['site6.example.com/*'];
    tab(5, { pinned: true });
    tab(6);
    await expect(closeAgentTab(5, { skipIfKept: true })).resolves.toEqual({
      closed: false,
      gone: false,
      skipped: 'kept',
    });
    await expect(closeAgentTab(6, { skipIfKept: true })).resolves.toEqual({
      closed: false,
      gone: false,
      skipped: 'kept',
    });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('skip_if_kept closes a tab that is neither pinned nor matched', async () => {
    patterns = ['site6.example.com/*'];
    tab(7);
    await expect(closeAgentTab(7, { skipIfKept: true })).resolves.toEqual({
      closed: true,
      gone: true,
    });
  });

  it('skip_if_kept on a tab that is already gone reports gone', async () => {
    await expect(closeAgentTab(99, { skipIfKept: true })).resolves.toEqual({
      closed: false,
      gone: true,
    });
  });

  it('without skip_if_kept an explicit close still closes a pinned and a matched tab', async () => {
    patterns = ['site9.example.com/*'];
    tab(8, { pinned: true });
    tab(9);
    await expect(closeAgentTab(8)).resolves.toEqual({ closed: true, gone: true });
    await expect(closeAgentTab(9)).resolves.toEqual({ closed: true, gone: true });
  });

  it('keeps a pending URL match, and reads the list once then follows storage changes', async () => {
    let onChanged: any;
    (chrome.storage as any).onChanged = {
      addListener: vi.fn((fn: any) => (onChanged = fn)),
    };
    patterns = [];
    tab(11, { url: 'https://old.example.com/', pendingUrl: 'https://kept.example.com/x' });
    // First call installs the listener and reads once (or the cache was made by an earlier test).
    await agentTabInfo({ tabId: 11 });
    const reads = (chrome.storage.local.get as any).mock.calls.length;
    await agentTabInfo({ tabId: 11 });
    await agentTabInfo({ tabId: 11 });
    expect((chrome.storage.local.get as any).mock.calls.length).toBe(reads);
    if (onChanged) {
      onChanged(
        { [STORAGE_KEYS.TAB_KEEP_PATTERNS]: { newValue: ['kept.example.com/*'] } },
        'local',
      );
      expect(await agentTabInfo({ tabId: 11 })).toMatchObject({ keep: 'url_pattern' });
    }
  });

  it('the pin is re-checked at close time: pinned after the info call is still kept', async () => {
    tab(10);
    expect((await agentTabInfo({ tabId: 10 })).keep).toBeUndefined();
    tabs[10].pinned = true;
    await expect(
      closeAgentTab(10, { skipIfKept: true, skipIfFocused: true }),
    ).resolves.toMatchObject({
      skipped: 'kept',
    });
  });
});

describe('keep matching details', () => {
  it('ignores user@, keeps the port, and lowercases only the host part of a pattern', () => {
    expect(matchesKeepPattern('https://user@mail.example.com/x', ['mail.example.com/*'])).toBe(
      true,
    );
    expect(matchesKeepPattern('https://mail.example.com:8443/', ['mail.example.com/*'])).toBe(
      false,
    );
    expect(matchesKeepPattern('https://mail.example.com:8443/', ['mail.example.com:8443/*'])).toBe(
      true,
    );
    expect(matchesKeepPattern('https://example.com/Reports', ['example.com*Reports'])).toBe(true);
  });

  it('bounds the work on a huge URL', () => {
    const started = Date.now();
    const url = 'data:text/plain,' + 'a'.repeat(3_000_000);
    expect(matchesKeepPattern(url, ['*b'])).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
