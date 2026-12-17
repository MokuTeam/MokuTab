import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetAgentTabRegistryForTest,
  isAgentOwnedTab,
  isAgentOwnedTabSync,
  registerAgentTab,
  setAgentWindowId,
} from '@/entrypoints/background/agent-tab-registry';
import { clearHeldTabs, markTabHeld } from '@/entrypoints/background/held-tabs';
import { closeAgentTab, navigateAgentTab, openAgentTab } from '@/entrypoints/background/agent-tabs';
import {
  __resetBeforeUnloadStateForTest,
  BEFOREUNLOAD_GUARD_SCRIPT,
  checkAndClearBeforeUnloadInPage,
  clearDialog,
  consumeBeforeUnloadAccepted,
  ensureDialogWatch,
  handleDebuggerEvent,
  handleTabRemoved,
  prepareAgentTabForUnload,
} from '@/entrypoints/background/tools/browser/dialog-tracker';
import {
  assertNoOpenDialog,
  formatPageReport,
  openDialog,
  runWithSettle,
} from '@/entrypoints/background/tools/browser/settle';
import { closeTabsTool, navigateTool } from '@/entrypoints/background/tools/browser/common';
import { cdpSessionManager } from '@/utils/cdp-session-manager';

const chromeAny = globalThis.chrome as any;

describe('BEFOREUNLOAD_GUARD_SCRIPT (in-page behavior)', () => {
  const origAdd = window.addEventListener;
  const origRemove = window.removeEventListener;

  afterEach(() => {
    Object.defineProperty(window, 'addEventListener', {
      configurable: true,
      writable: true,
      value: origAdd,
    });
    Object.defineProperty(window, 'removeEventListener', {
      configurable: true,
      writable: true,
      value: origRemove,
    });
    window.onbeforeunload = null;
    delete (window as any).__mokutabBeforeUnloadGuard;
    delete (window as any).__mokutabCheckAndClearBeforeUnload;
  });

  it('suppresses addEventListener(beforeunload) and detects dirty vs clean composer', () => {
    // Install guard before page scripts run.
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);

    let dirty = true;
    const slackHandler = (e: Event) => {
      if (dirty) {
        e.preventDefault();
        (e as any).returnValue = '';
      }
    };
    window.addEventListener('beforeunload', slackHandler);

    // Fire a real beforeunload event: real event must NOT be defaultPrevented.
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);

    // Pre-unload check accurately detects dirty vs clean state.
    dirty = false;
    expect(checkAndClearBeforeUnloadInPage()).toBe(false);

    // Re-register handler with dirty composer and verify pre-unload check detects it and clears.
    dirty = true;
    window.addEventListener('beforeunload', slackHandler);
    expect(checkAndClearBeforeUnloadInPage()).toBe(true);
    expect(checkAndClearBeforeUnloadInPage()).toBe(false);

    // Removing the handler stops it from being probed.
    window.addEventListener('beforeunload', slackHandler);
    window.removeEventListener('beforeunload', slackHandler);
    expect(checkAndClearBeforeUnloadInPage()).toBe(false);
  });

  it('clears window.onbeforeunload and detects unsaved input via checkAndClearBeforeUnloadInPage', () => {
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);

    window.onbeforeunload = () => 'Unsaved changes';
    expect(checkAndClearBeforeUnloadInPage()).toBe(true);
    expect(window.onbeforeunload).toBeNull();
    // Second check sees cleared state.
    expect(checkAndClearBeforeUnloadInPage()).toBe(false);
  });

  it('checkAndClearBeforeUnloadInPage also clears window.onbeforeunload when guard was not installed', () => {
    window.onbeforeunload = () => 'Leave?';
    expect(checkAndClearBeforeUnloadInPage()).toBe(true);
    expect(window.onbeforeunload).toBeNull();
  });
});

describe('dialog-tracker beforeunload handling (agent tabs vs owner tabs)', () => {
  beforeEach(async () => {
    __resetAgentTabRegistryForTest();
    await __resetBeforeUnloadStateForTest();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    clearHeldTabs();
    clearDialog(401);
    clearDialog(402);
  });

  it('auto-accepts beforeunload on agent-owned tabs and reports it without blocking', () => {
    registerAgentTab(401);
    const sendSpy = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue(undefined);

    handleDebuggerEvent({ tabId: 401 }, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: 'Leave site?',
    });

    expect(sendSpy).toHaveBeenCalledWith(401, 'Page.handleJavaScriptDialog', { accept: true });
    expect(openDialog(401)).toBeNull();
    expect(() => assertNoOpenDialog(401)).not.toThrow();
    expect(consumeBeforeUnloadAccepted(401)).toBe(true);
    // Consumed once.
    expect(consumeBeforeUnloadAccepted(401)).toBe(false);
  });

  it('keeps normal beforeunload prompt on owner tabs (never auto-accepts)', () => {
    const sendSpy = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue(undefined);

    handleDebuggerEvent({ tabId: 402 }, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: 'Leave site?',
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(openDialog(402)).toEqual({ type: 'beforeunload', message: 'Leave site?' });
    expect(() => assertNoOpenDialog(402)).toThrow();
    expect(consumeBeforeUnloadAccepted(402)).toBe(false);
  });

  it('does not auto-accept beforeunload when a person holds the tab via viewer', () => {
    registerAgentTab(401);
    markTabHeld(401, true);
    const sendSpy = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue(undefined);

    expect(isAgentOwnedTabSync(401)).toBe(false);
    handleDebuggerEvent({ tabId: 401 }, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: 'Leave site?',
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(openDialog(401)).toEqual({ type: 'beforeunload', message: 'Leave site?' });
  });

  it('does not auto-accept non-beforeunload dialogs (confirm/alert) on agent tabs', () => {
    registerAgentTab(401);
    const sendSpy = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue(undefined);

    handleDebuggerEvent({ tabId: 401 }, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Delete item?',
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(openDialog(401)).toEqual({ type: 'confirm', message: 'Delete item?' });
  });

  it('installs Page.addScriptToEvaluateOnNewDocument only on agent tabs in ensureDialogWatch', async () => {
    const attachSpy = vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    const sendSpy = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue(undefined);

    // Owner tab: Page.enable only, NO addScriptToEvaluateOnNewDocument.
    await ensureDialogWatch(502);
    expect(attachSpy).toHaveBeenCalledWith(502, 'dialog-watch');
    expect(sendSpy).toHaveBeenCalledWith(502, 'Page.enable', undefined, expect.any(Object));
    expect(sendSpy).not.toHaveBeenCalledWith(
      502,
      'Page.addScriptToEvaluateOnNewDocument',
      expect.anything(),
      expect.anything(),
    );

    sendSpy.mockClear();
    registerAgentTab(501);

    // Agent tab: installs Page.addScriptToEvaluateOnNewDocument only (never Runtime.enable).
    await ensureDialogWatch(501);
    expect(sendSpy).toHaveBeenCalledWith(
      501,
      'Page.addScriptToEvaluateOnNewDocument',
      { source: BEFOREUNLOAD_GUARD_SCRIPT },
      expect.any(Object),
    );
    expect(sendSpy).not.toHaveBeenCalledWith(
      501,
      'Runtime.enable',
      expect.anything(),
      expect.anything(),
    );
    expect(sendSpy).not.toHaveBeenCalledWith(
      501,
      'Runtime.addBinding',
      expect.anything(),
      expect.anything(),
    );
  });

  it('recognizes tabs inside the shared agents window as agent-owned', async () => {
    setAgentWindowId(880);
    chromeAny.tabs.get = vi.fn(async (id: number) => ({
      id,
      windowId: id === 881 ? 880 : 100,
    }));

    expect(await isAgentOwnedTab(881)).toBe(true);
    expect(await isAgentOwnedTab(882)).toBe(false);
  });

  it('cancels watch release timer when a watched tab is removed', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
      vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue(undefined);
      const detachSpy = vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);

      await ensureDialogWatch(605);
      handleTabRemoved(605);

      await vi.advanceTimersByTimeAsync(70_000);
      expect(detachSpy).not.toHaveBeenCalledWith(605, 'dialog-watch');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('end-to-end navigation and close reporting without focusing agents window', () => {
  let originalScripting: any;
  let originalWindows: any;

  beforeEach(async () => {
    __resetAgentTabRegistryForTest();
    await __resetBeforeUnloadStateForTest();
    vi.restoreAllMocks();
    originalScripting = chromeAny.scripting;
    originalWindows = chromeAny.windows;
    chromeAny.windows = {
      create: vi.fn(),
      get: vi.fn(),
      update: vi.fn(),
      getLastFocused: vi.fn(),
    };
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue(undefined);
  });

  afterEach(() => {
    chromeAny.scripting = originalScripting;
    chromeAny.windows = originalWindows;
  });

  it('formatPageReport includes dialog: beforeunload accepted when flagged', () => {
    expect(
      formatPageReport({
        url: 'https://example.com/',
        title: 'Example',
        navigated: true,
        dialog: null,
        beforeunload_accepted: true,
        settled_ms: 10,
      }),
    ).toBe('page: navigated to https://example.com/ (Example); dialog: beforeunload accepted');
  });

  it('runWithSettle prepares agent tab on navigation and reports beforeunload_accepted', async () => {
    const tabId = 701;
    registerAgentTab(tabId);
    chromeAny.scripting = {
      executeScript: vi.fn(async ({ func }: any) => {
        if (func === checkAndClearBeforeUnloadInPage) return [{ result: true }];
        return [{ result: true }];
      }),
    };
    chromeAny.tabs.get = vi.fn(async () => ({
      id: tabId,
      windowId: 900,
      url: 'https://after.example/',
      title: 'After',
      status: 'complete',
    }));
    chromeAny.windows.update = vi.fn();

    const { page } = await runWithSettle(tabId, async () => undefined, {
      expectNavigation: true,
      settleTimeoutMs: 200,
    });

    expect(page?.beforeunload_accepted).toBe(true);
    expect(page?.dialog).toBeNull();
    expect(chromeAny.windows.update).not.toHaveBeenCalled();
  });

  it('prepareAgentTabForUnload is a no-op for owner tabs', async () => {
    chromeAny.scripting = {
      executeScript: vi.fn(async () => [{ result: true }]),
    };
    const prompted = await prepareAgentTabForUnload(799);
    expect(prompted).toBe(false);
    expect(chromeAny.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('openAgentTab, navigateAgentTab, and closeAgentTab suppress beforeunload and keep window unfocused', async () => {
    const tabId = 710;
    const windowId = 910;
    let exists = true;

    chromeAny.windows.create = vi.fn(async () => ({
      id: windowId,
      focused: false,
      tabs: [{ id: tabId, windowId, url: 'https://app.slack.com/' }],
    }));
    chromeAny.windows.get = vi.fn(async () => ({ id: windowId, focused: false }));
    chromeAny.windows.update = vi.fn();
    chromeAny.tabs.get = vi.fn(async () =>
      exists
        ? { id: tabId, windowId, url: 'https://app.slack.com/', status: 'complete' }
        : Promise.reject(new Error('gone')),
    );
    chromeAny.tabs.update = vi.fn(async () => ({ id: tabId, windowId }));
    chromeAny.tabs.remove = vi.fn(async () => {
      exists = false;
    });
    chromeAny.scripting = {
      executeScript: vi.fn(async () => [{ result: true }]),
    };

    const opened = await openAgentTab({ url: 'https://app.slack.com/', own_window: true });
    expect(opened.tabId).toBe(tabId);
    expect(isAgentOwnedTabSync(tabId)).toBe(true);

    const navResult = await navigateAgentTab({
      tabId,
      url: 'https://example.com/',
      timeout_ms: 50,
    });
    expect(navResult.dialog).toBe('beforeunload accepted');
    expect(chromeAny.windows.update).not.toHaveBeenCalled();

    const closeResult = await closeAgentTab(tabId);
    expect(closeResult).toEqual({
      closed: true,
      gone: true,
      dialog: 'beforeunload accepted',
    });
    expect(chromeAny.windows.update).not.toHaveBeenCalled();
  });

  it('CloseTabsTool prepares agent tabs and reports dialog: beforeunload accepted', async () => {
    const tabId = 720;
    registerAgentTab(tabId);
    chromeAny.tabs.get = vi.fn(async () => ({ id: tabId, windowId: 920 }));
    chromeAny.tabs.remove = vi.fn(async () => undefined);
    chromeAny.windows.update = vi.fn();
    chromeAny.scripting = {
      executeScript: vi.fn(async () => [{ result: true }]),
    };

    const res = await closeTabsTool.execute({ tabIds: [tabId] });
    const parsed = JSON.parse((res.content[0] as any).text);
    expect(parsed.success).toBe(true);
    expect(parsed.dialog).toBe('beforeunload accepted');
    expect(chromeAny.windows.update).not.toHaveBeenCalled();
  });

  it('NavigateTool refuses about: fragment URLs without calling chrome.tabs.update', async () => {
    chromeAny.tabs.update = vi.fn();
    const res = await navigateTool.execute({
      tabId: 730,
      url: 'about:blank#mokutab-agents',
    });
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/about: URL/i);
    expect(chromeAny.tabs.update).not.toHaveBeenCalled();
  });
});
