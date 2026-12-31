import { beforeEach, describe, expect, test, vi } from 'vitest';
import { handleCallTool } from '@/entrypoints/background/tools';
import { networkCaptureStartTool } from '@/entrypoints/background/tools/browser/network-capture-web-request';
import { networkDebuggerStartTool } from '@/entrypoints/background/tools/browser/network-capture-debugger';
import { navigateTool } from '@/entrypoints/background/tools/browser/common';
import { agentTabInfo, closeAgentTab } from '@/entrypoints/background/agent-tabs';
import { releaseAgentTabOwnership } from '@/entrypoints/background/agent-tab-registry';

import { consoleTool } from '@/entrypoints/background/tools/browser/console';
import { webFetcherTool } from '@/entrypoints/background/tools/browser/web-fetcher';
import * as workatoDispatch from '@/entrypoints/background/modules/workato/tools/workato/tab-dispatch';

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

  test('the bridge receives only ids still owned by the session after a handoff', async () => {
    (chrome.windows.create as any).mockResolvedValueOnce({
      id: 20,
      tabs: [{ id: 402 }, { id: 403 }],
    });
    releaseAgentTabOwnership(403);
    const result = await handleCallTool({
      name: '__mokutab_conditional_tab_tool',
      args: { url: 'https://example.com/new', newWindow: true, settle: false },
      tabAdmission: { name: 'chrome_navigate' },
    });
    expect(result).toMatchObject({
      isError: false,
      opened_tab_ids: [402],
      admitted_tab_ids: [402],
    });
  });

  test.each([false, true])(
    'capture body %s refuses creation, permits reuse, and reports opens',
    async (needResponseBody) => {
      const refusal = 'TabLimit: Nothing was opened.';
      const backend = needResponseBody ? networkDebuggerStartTool : networkCaptureStartTool;
      // Keep the genuine tab selection and creation, without installing capture listeners.
      const start = vi.spyOn(backend as any, 'startCaptureForTab').mockResolvedValue(undefined);
      try {
        const call = (deny?: string) =>
          handleCallTool({
            name: '__mokutab_conditional_tab_tool',
            args: { action: 'start', url: 'https://example.com/new', needResponseBody },
            tabAdmission: { name: 'chrome_network_capture', refusal: deny },
          });
        expect(await call(refusal)).toMatchObject({ isError: true, content: [{ text: refusal }] });
        expect(chrome.tabs.create).not.toHaveBeenCalled();

        vi.mocked(chrome.tabs.query).mockResolvedValue([
          { id: 99, windowId: 10 } as chrome.tabs.Tab,
        ]);
        const reused = await call(refusal);
        expect(reused.isError).toBe(false);
        expect(reused).not.toHaveProperty('admitted_tab_ids');
        expect(chrome.tabs.create).not.toHaveBeenCalled();

        vi.mocked(chrome.tabs.query).mockResolvedValue([]);
        expect(await call()).toMatchObject({ isError: false, admitted_tab_ids: [401] });
      } finally {
        start.mockRestore();
      }
    },
  );

  test.each([
    ['chrome_console', { url: 'https://example.com/new' }],
    ['chrome_get_web_content', { url: 'https://example.com/new' }],
    ['workato_lcap_page_validate', { page_id: 1 }],
    ['workato_lcap_page_save', { page_id: 1, content: {} }],
    [
      'workato_lcap_widget_patch',
      { page_id: 1, widget_id: '1234abcd', props: { label: 'Example' } },
    ],
  ])('the wrapper refuses a new tab for %s', async (name, args) => {
    const refusal = 'LowMemory: Nothing was opened.';
    expect(
      await handleCallTool({
        name: '__mokutab_conditional_tab_tool',
        args,
        tabAdmission: { name, refusal },
      }),
    ).toMatchObject({ isError: true, content: [{ text: refusal }] });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  test.each([
    ['chrome_console', consoleTool, 'captureConsoleMessages'],
    ['chrome_get_web_content', webFetcherTool, 'injectContentScript'],
  ])('%s reports a new tab even when the subsequent read fails', async (name, tool, method) => {
    vi.useFakeTimers();
    const read = vi.spyOn(tool as any, method).mockRejectedValue(new Error('fake read failure'));
    try {
      const result = handleCallTool({
        name: '__mokutab_conditional_tab_tool',
        args: { url: 'https://example.com/new', background: true },
        tabAdmission: { name },
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(await result).toMatchObject({ isError: true, admitted_tab_ids: [401] });
      expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalled();
    } finally {
      read.mockRestore();
      vi.useRealTimers();
    }
  });

  test.each([true, false])(
    'the page check reports its probe only if it remains open (%s)',
    async (staysOpen) => {
      const findTab = vi.spyOn(workatoDispatch, 'findWorkatoTab').mockResolvedValue({
        tabId: 99,
        origin: 'https://example.com',
      } as Awaited<ReturnType<typeof workatoDispatch.findWorkatoTab>>);
      const run = vi
        .spyOn(workatoDispatch, 'runInWorkatoTab')
        .mockResolvedValueOnce({ ok: true, page: { content: { layout: [1] } } })
        .mockResolvedValueOnce([]);
      const remove = vi.spyOn(chrome.tabs, 'remove').mockImplementation(async () => {
        if (staysOpen) throw new Error('fake close failure');
      });
      try {
        const result = await handleCallTool({
          name: '__mokutab_conditional_tab_tool',
          args: { page_id: 1, tabId: 99 },
          tabAdmission: { name: 'workato_lcap_page_validate' },
        });
        expect(result.isError).toBe(false);
        expect(chrome.tabs.create).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledWith(401);
        if (staysOpen) expect(result).toHaveProperty('admitted_tab_ids', [401]);
        else expect(result).not.toHaveProperty('admitted_tab_ids');
      } finally {
        findTab.mockRestore();
        run.mockRestore();
        remove.mockRestore();
      }
    },
  );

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
