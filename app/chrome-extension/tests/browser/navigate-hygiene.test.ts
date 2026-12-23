import { beforeEach, describe, expect, test, vi } from 'vitest';
import { handleCallTool } from '@/entrypoints/background/tools';
import { navigateTool } from '@/entrypoints/background/tools/browser/common';
import { agentTabInfo, closeAgentTab } from '@/entrypoints/background/agent-tabs';

describe('navigate reporting for tab hygiene', () => {
  beforeEach(() => {
    (chrome.tabs.query as any) = vi.fn().mockResolvedValue([]);
    (chrome.tabs.get as any) = vi.fn(async (id: number) => ({
      id,
      windowId: 10,
      url: 'https://example.com',
      title: 'Example',
      status: 'complete',
    }));
    (chrome.tabs.create as any) = vi.fn(async (opts: any) => ({
      id: 401,
      windowId: opts.windowId ?? 10,
      url: opts.url,
      status: 'complete',
    }));
    (chrome.tabs.update as any) = vi.fn(async (id: number, opts: any) => ({
      id,
      windowId: 10,
      url: opts.url,
    }));
    (chrome as any).windows = {
      get: vi.fn(async (id: number) => ({ id, focused: true })),
      getLastFocused: vi.fn(async () => ({ id: 10, focused: true })),
      update: vi.fn(async () => ({})),
      create: vi.fn(async (opts: any) => ({
        id: 20,
        tabs: [{ id: 402, windowId: 20, url: opts.url }],
      })),
    };
  });

  test('the bridge admission wrapper blocks creation but permits reuse at the cap', async () => {
    const refusal = 'TabLimit: 1 open or pending, limit 1. Nothing was opened.';
    const call = (deny?: string) =>
      handleCallTool({
        name: '__mokutab_conditional_tab_tool',
        args: { url: 'https://example.com/new', settle: false, background: true },
        tabAdmission: { name: 'chrome_navigate', refusal: deny },
      });
    const denied = await call(refusal);
    expect(denied).toMatchObject({ isError: true, content: [{ text: refusal }] });
    expect(chrome.tabs.create).not.toHaveBeenCalled();

    (chrome.tabs.query as any).mockResolvedValue([
      { id: 99, windowId: 10, url: 'https://example.com/new' },
    ]);
    const reused = await call(refusal);
    expect(reused.isError).toBe(false);
    expect(reused).not.toHaveProperty('admitted_tab_ids');
    expect(chrome.tabs.create).not.toHaveBeenCalled();

    (chrome.tabs.query as any).mockResolvedValue([]);
    const opened = await call();
    expect(opened).toMatchObject({ isError: false, admitted_tab_ids: [401] });
  });

  test('opening a new tab in an existing window reports tabId, opened_new_tab, opened_tab_ids, and note', async () => {
    const res = await navigateTool.execute({
      url: 'https://example.com/new',
      settle: false,
      background: true,
    });
    expect(res.isError).toBe(false);
    expect(res.opened_tab_ids).toEqual([401]);
    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload).toMatchObject({
      success: true,
      tabId: 401,
      windowId: 10,
      opened_new_tab: true,
    });
    expect(payload.note).toContain(
      'close after 30 min idle unless leased with chrome_lease_tab adopt_tab_id. Pinned tabs and tabs matching the profile keep list are never closed.',
    );
  });

  test('opening a new window reports top-level tabId, tabs, opened_new_tab, and opened_tab_ids', async () => {
    const res = await navigateTool.execute({
      url: 'https://example.com/win',
      newWindow: true,
      settle: false,
      background: true,
    });
    expect(res.isError).toBe(false);
    expect(res.opened_tab_ids).toEqual([402]);
    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload).toMatchObject({
      success: true,
      windowId: 20,
      tabId: 402,
      opened_new_tab: true,
      tabs: [{ tabId: 402, url: 'https://example.com/win' }],
    });
    expect(payload.note).toContain(
      'close after 30 min idle unless leased with chrome_lease_tab adopt_tab_id. Pinned tabs and tabs matching the profile keep list are never closed.',
    );
  });

  test('reusing an existing tab does not report opened_new_tab or opened_tab_ids', async () => {
    (chrome.tabs.query as any) = vi
      .fn()
      .mockResolvedValue([
        { id: 99, windowId: 10, url: 'https://example.com/already', active: false },
      ]);
    const res = await navigateTool.execute({
      url: 'https://example.com/already',
      settle: false,
      background: true,
    });
    expect(res.isError).toBe(false);
    expect(res.opened_tab_ids).toBeUndefined();
    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload.tabId).toBe(99);
    expect(payload.opened_new_tab).toBeUndefined();
  });
});

describe('agentTabInfo and safe closeAgentTab', () => {
  test('skips closing when the tab is active in a focused window and reports last_accessed', async () => {
    (chrome.tabs.get as any) = vi.fn().mockResolvedValue({
      id: 55,
      windowId: 1,
      url: 'https://x.test',
      active: true,
      lastAccessed: 1_700_000_000_000,
    });
    (chrome as any).windows = {
      get: vi.fn().mockResolvedValue({ id: 1, focused: true }),
    };
    (chrome.tabs.remove as any) = vi.fn();

    await expect(agentTabInfo({ tabId: 55 })).resolves.toMatchObject({
      exists: true,
      tabId: 55,
      active: true,
      window_focused: true,
      last_accessed: 1_700_000_000_000,
    });

    await expect(closeAgentTab(55, { skipIfFocused: true })).resolves.toEqual({
      closed: false,
      gone: false,
      skipped: 'active_focused',
    });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();

    // Unfocused window: closes normally.
    (chrome as any).windows.get = vi.fn().mockResolvedValue({ id: 1, focused: false });
    (chrome.tabs.get as any) = vi
      .fn()
      .mockResolvedValueOnce({ id: 55, windowId: 1, active: true })
      .mockRejectedValueOnce(new Error('No tab'));
    await expect(closeAgentTab(55, { skipIfFocused: true })).resolves.toEqual({
      closed: true,
      gone: true,
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(55);
  });
});
