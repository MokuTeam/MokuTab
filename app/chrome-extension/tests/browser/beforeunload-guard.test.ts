import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  __notifyUntrustedTabsDroppedForTest,
  __resetAgentTabRegistryForTest,
  AGENT_TAB_IDS_KEY,
  REGISTRY_INSTANCE_KEY,
  isAgentOwnedTab,
  isAgentOwnedTabSync,
  isReleasedAgentTab,
  registerAgentTab,
  setAgentWindowId,
} from '@/entrypoints/background/agent-tab-registry';
import { clearHeldTabs, markTabHeld, setHeldTabs } from '@/entrypoints/background/held-tabs';
import {
  closeAgentTab,
  navigateAgentTab,
  openAgentTab,
  releaseAgentTab,
  syncBridgeRun,
} from '@/entrypoints/background/agent-tabs';
import {
  __resetBeforeUnloadStateForTest,
  BEFOREUNLOAD_GUARD_SCRIPT,
  checkAndClearBeforeUnloadInPage,
  clearDialog,
  consumeBeforeUnloadAccepted,
  disarmBeforeUnloadGuardInPage,
  ensureDialogWatch,
  handAgentTabToPersonForNow,
  handleDebuggerEvent,
  handleTabRemoved,
  isDialogWatched,
  isTakenByPerson,
  prepareAgentTabForUnload,
  setBridgeHandsTabsBack,
} from '@/entrypoints/background/tools/browser/dialog-tracker';
import {
  assertNoOpenDialog,
  formatPageReport,
  openDialog,
  runWithSettle,
} from '@/entrypoints/background/tools/browser/settle';
import {
  closeTabsTool,
  isAboutFragmentUrl,
  navigateTool,
} from '@/entrypoints/background/tools/browser/common';
import { cdpSessionManager } from '@/utils/cdp-session-manager';

const chromeAny = globalThis.chrome as any;

// Listeners the modules registered on load (clearMocks empties mock.calls before each test).
const debuggerDetachListeners: Array<(source: { tabId?: number }, reason: string) => void> =
  chromeAny.debugger.onDetach.addListener.mock.calls.map((call: any[]) => call[0]);
const committedListeners: Array<
  (details: { tabId: number; frameId: number; url: string }) => void
> = chromeAny.webNavigation.onCommitted.addListener.mock.calls.map((call: any[]) => call[0]);

// The page's own methods before any guard (an own property of window under
// vitest's jsdom, inherited from EventTarget.prototype in Chrome).
const pageAdd = window.addEventListener;
const pageRemove = window.removeEventListener;
const pageAddDesc = Object.getOwnPropertyDescriptor(window, 'addEventListener');
const pageRemoveDesc = Object.getOwnPropertyDescriptor(window, 'removeEventListener');

/** Put window.addEventListener / removeEventListener back as they were before the test. */
function restorePageListenerMethods(): void {
  for (const [name, desc] of [
    ['addEventListener', pageAddDesc],
    ['removeEventListener', pageRemoveDesc],
  ] as const) {
    if (desc) Object.defineProperty(window, name, desc);
    else delete (window as any)[name];
  }
}

/** Dispatch a real beforeunload at window, the way a navigation or close does. */
function fireBeforeUnload(): Event {
  const ev = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(ev);
  return ev;
}

describe('BEFOREUNLOAD_GUARD_SCRIPT (in-page behavior)', () => {
  const realListeners: Array<[EventListenerOrEventListenerObject, boolean]> = [];

  /** A page listener that prompts while `dirty()`; removed natively after the test. */
  function promptingListener(dirty: () => boolean, calls: { n: number }) {
    const listener = (e: Event) => {
      calls.n += 1;
      if (dirty()) {
        e.preventDefault();
        (e as any).returnValue = '';
      }
    };
    realListeners.push([listener, false]);
    return listener;
  }

  afterEach(() => {
    (window as any).__mokutabDisarmBeforeUnloadGuard?.();
    for (const [listener, capture] of realListeners.splice(0)) {
      pageRemove.call(window, 'beforeunload', listener, capture);
    }
    restorePageListenerMethods();
    window.onbeforeunload = null;
    delete (window as any).__mokutabBeforeUnloadGuard;
    delete (window as any).__mokutabCheckAndClearBeforeUnload;
    delete (window as any).__mokutabDisarmBeforeUnloadGuard;
    delete (window as any).__mokutabStashedOnBeforeUnload;
  });

  it('swallows real beforeunload events and probes dirty vs clean without clearing', () => {
    // Install guard before page scripts run.
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);

    let dirty = true;
    const calls = { n: 0 };
    const slackHandler = promptingListener(() => dirty, calls);
    window.addEventListener('beforeunload', slackHandler);

    // A real beforeunload reaches no page handler, so nothing prompts.
    const ev = fireBeforeUnload();
    expect(ev.defaultPrevented).toBe(false);
    expect(calls.n).toBe(0);

    // The probe reads the state and changes nothing: asking twice answers twice.
    expect(checkAndClearBeforeUnloadInPage()).toBe(true);
    expect(checkAndClearBeforeUnloadInPage()).toBe(true);
    dirty = false;
    expect(checkAndClearBeforeUnloadInPage()).toBe(false);

    // Removing the handler stops it from being probed.
    dirty = true;
    window.removeEventListener('beforeunload', slackHandler);
    expect(checkAndClearBeforeUnloadInPage()).toBe(false);
  });

  it('probes window.onbeforeunload under the guard and leaves it in place', () => {
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);

    let called = 0;
    const handler = () => {
      called += 1;
      return 'Unsaved changes';
    };
    window.onbeforeunload = handler;
    expect(checkAndClearBeforeUnloadInPage()).toBe(true);
    expect(called).toBe(1);
    expect(window.onbeforeunload).toBe(handler);
  });

  it('without a guard, clears window.onbeforeunload and a disarm puts it back', () => {
    const handler = () => 'Leave?';
    window.onbeforeunload = handler;
    expect(checkAndClearBeforeUnloadInPage()).toBe(true);
    expect(window.onbeforeunload).toBeNull();

    expect(disarmBeforeUnloadGuardInPage()).toBe(true);
    expect(window.onbeforeunload).toBe(handler);
    // Nothing left to restore.
    expect(disarmBeforeUnloadGuardInPage()).toBe(false);
  });

  it('a disarm never overwrites a handler the page set after the clear', () => {
    window.onbeforeunload = () => 'old';
    checkAndClearBeforeUnloadInPage();
    const fresh = () => 'new';
    window.onbeforeunload = fresh;
    disarmBeforeUnloadGuardInPage();
    expect(window.onbeforeunload).toBe(fresh);
  });

  it('disarm gives the page its own prompts back, as if the guard had never been there', () => {
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);
    const wrappedAdd = window.addEventListener;
    expect(wrappedAdd).not.toBe(pageAdd);

    const dirty = () => true;
    const fnCalls = { n: 0 };
    const fnListener = promptingListener(dirty, fnCalls);
    const objCalls = { n: 0 };
    const objListener = {
      handleEvent: (e: Event) => {
        objCalls.n += 1;
        e.preventDefault();
      },
    };
    realListeners.push([objListener, true]);
    const removedCalls = { n: 0 };
    const removedListener = promptingListener(dirty, removedCalls);
    const abortedCalls = { n: 0 };
    const abortedListener = promptingListener(dirty, abortedCalls);
    const controller = new AbortController();

    window.addEventListener('beforeunload', fnListener);
    window.addEventListener('beforeunload', objListener, { capture: true });
    window.addEventListener('beforeunload', removedListener);
    window.removeEventListener('beforeunload', removedListener);
    window.addEventListener('beforeunload', abortedListener, { signal: controller.signal });
    controller.abort();
    const onHandler = () => 'Leave?';
    window.onbeforeunload = onHandler;

    // Armed: nothing reaches the page.
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
    expect(fnCalls.n + objCalls.n).toBe(0);

    expect(disarmBeforeUnloadGuardInPage()).toBe(true);

    // The page's addEventListener is the real one again, not ours.
    expect(window.addEventListener).toBe(pageAdd);
    expect(window.removeEventListener).toBe(pageRemove);
    expect(Object.getOwnPropertyDescriptor(window, 'addEventListener')).toEqual(pageAddDesc);

    const ev = fireBeforeUnload();
    expect(ev.defaultPrevented).toBe(true);
    expect(fnCalls.n).toBe(1);
    expect(objCalls.n).toBe(1);
    // jsdom does not run window.onbeforeunload on a dispatch (the live check in
    // Chrome does): here it is enough that the guard never touched it.
    expect(window.onbeforeunload).toBe(onHandler);
    // Removed and aborted listeners stay gone.
    expect(removedCalls.n).toBe(0);
    expect(abortedCalls.n).toBe(0);

    // The kept-aside listeners are registered for real: removable the normal way.
    window.removeEventListener('beforeunload', fnListener);
    fireBeforeUnload();
    expect(fnCalls.n).toBe(1);

    // A listener added after the disarm is a plain native listener.
    const lateCalls = { n: 0 };
    window.addEventListener('beforeunload', promptingListener(dirty, lateCalls));
    fireBeforeUnload();
    expect(lateCalls.n).toBe(1);

    // The probe now says the guard is off and falls back to onbeforeunload.
    expect((window as any).__mokutabCheckAndClearBeforeUnload()).toBeNull();
    expect(disarmBeforeUnloadGuardInPage()).toBe(false);
  });

  it('a page that goes into the back/forward cache drops its guard; a plain pagehide does not', () => {
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);
    const calls = { n: 0 };
    window.addEventListener(
      'beforeunload',
      promptingListener(() => true, calls),
    );
    const pagehide = (persisted: boolean) => {
      const ev = new Event('pagehide');
      Object.defineProperty(ev, 'persisted', { value: persisted });
      window.dispatchEvent(ev);
    };
    pagehide(false);
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
    expect(calls.n).toBe(0);
    pagehide(true);
    // Back from the cache, the page prompts as if the guard had never been there.
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    expect(calls.n).toBe(1);
    expect((window as any).__mokutabCheckAndClearBeforeUnload()).toBeNull();
  });

  it('a once listener kept aside fires once after the disarm', () => {
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);
    const calls = { n: 0 };
    const listener = promptingListener(() => true, calls);
    window.addEventListener('beforeunload', listener, { once: true });
    // A probe is not a dispatch: it does not use up the once listener.
    expect(checkAndClearBeforeUnloadInPage()).toBe(true);
    calls.n = 0;
    disarmBeforeUnloadGuardInPage();
    fireBeforeUnload();
    fireBeforeUnload();
    expect(calls.n).toBe(1);
  });

  it('a page that wrapped addEventListener after the guard keeps its wrapper, which now passes through', () => {
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);
    const guardAdd = window.addEventListener;
    const pageWrapper = function (this: unknown, ...args: any[]) {
      return (guardAdd as any).apply(this, args);
    };
    Object.defineProperty(window, 'addEventListener', {
      configurable: true,
      writable: true,
      value: pageWrapper,
    });
    disarmBeforeUnloadGuardInPage();
    expect(window.addEventListener).toBe(pageWrapper);
    const calls = { n: 0 };
    window.addEventListener(
      'beforeunload',
      promptingListener(() => true, calls),
    );
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    expect(calls.n).toBe(1);
  });
});

describe('dialog-tracker beforeunload handling (agent tabs vs owner tabs)', () => {
  let originalScripting: any;
  let originalTabsGet: any;

  beforeEach(async () => {
    __resetAgentTabRegistryForTest();
    await __resetBeforeUnloadStateForTest();
    vi.restoreAllMocks();
    setBridgeHandsTabsBack(true);
    originalScripting = chromeAny.scripting;
    originalTabsGet = chromeAny.tabs.get;
  });

  afterEach(() => {
    clearHeldTabs();
    for (const id of [401, 402, 451, 452, 461, 462, 471]) clearDialog(id);
    chromeAny.scripting = originalScripting;
    chromeAny.tabs.get = originalTabsGet;
    setAgentWindowId(null);
  });

  /** A tab whose guard script Chrome registers as `identifier`, with chrome.scripting mocked. */
  function guardedTabMocks(identifier: string, windowId = 950) {
    chromeAny.tabs.get = vi.fn(async (id: number) => ({
      id,
      windowId,
      url: 'https://draft.example/',
    }));
    vi.spyOn(cdpSessionManager, 'attach').mockResolvedValue(undefined);
    const detach = vi.spyOn(cdpSessionManager, 'detach').mockResolvedValue(undefined);
    vi.spyOn(cdpSessionManager, 'isAttached').mockReturnValue(true);
    const send = vi
      .spyOn(cdpSessionManager, 'sendCommand')
      .mockImplementation(async (_tabId: number, method: string) =>
        method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier } : undefined,
      );
    const exec = vi.fn(async () => [{ result: true }, { result: false }]);
    chromeAny.scripting = { executeScript: exec };
    return { send, detach, exec };
  }

  const addScriptCall = (tabId: number) => [
    tabId,
    'Page.addScriptToEvaluateOnNewDocument',
    { source: BEFOREUNLOAD_GUARD_SCRIPT },
    expect.any(Object),
  ];
  const removeScriptCall = (tabId: number, identifier: string) => [
    tabId,
    'Page.removeScriptToEvaluateOnNewDocument',
    { identifier },
    expect.any(Object),
  ];
  const disarmCall = (tabId: number) => ({
    target: { tabId, allFrames: true },
    world: 'MAIN',
    func: disarmBeforeUnloadGuardInPage,
  });

  it("Cancel on the debugging bar gives the page its own prompts back; the agent's navigate there is refused", async () => {
    const tabId = 481;
    registerAgentTab(tabId);
    setAgentWindowId(950);
    const { send, exec } = guardedTabMocks('guard-12', 100);
    await ensureDialogWatch(tabId);
    exec.mockClear();

    for (const listener of debuggerDetachListeners) listener({ tabId }, 'canceled_by_user');
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(disarmCall(tabId)));

    // The person's "Leave site?" is theirs: not accepted, and no agent read arms the guard.
    send.mockClear();
    handleDebuggerEvent({ tabId }, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
    expect(send).not.toHaveBeenCalledWith(tabId, 'Page.handleJavaScriptDialog', expect.anything());
    clearDialog(tabId);
    await ensureDialogWatch(tabId);
    expect(send).not.toHaveBeenCalledWith(...addScriptCall(tabId));

    // The agent's navigate there is refused and arms nothing; the tab stays the person's.
    const action = vi.fn(async () => 'ok');
    await expect(
      runWithSettle(tabId, action, { expectNavigation: true, settleTimeoutMs: 50 }),
    ).rejects.toThrow('taken_by_person');
    expect(action).not.toHaveBeenCalled();
    expect(await prepareAgentTabForUnload(tabId)).toBe(false);
    expect(send).not.toHaveBeenCalledWith(...addScriptCall(tabId));
    expect(await isTakenByPerson(tabId)).toBe(true);
    handleTabRemoved(tabId);
  });

  it('Cancel leaves the guard of tabs in the minimized agents window; a closed taken tab is forgotten', async () => {
    registerAgentTab(485);
    registerAgentTab(486);
    setAgentWindowId(950);
    const { exec } = guardedTabMocks('guard-13', 950);
    chromeAny.tabs.get = vi.fn(async (id: number) => ({ id, windowId: id === 485 ? 950 : 100 }));
    const savedWindows = chromeAny.windows;
    chromeAny.windows = { get: vi.fn(async (id: number) => ({ id, state: 'minimized' })) };
    onTestFinished(() => {
      chromeAny.windows = savedWindows;
    });
    for (const listener of debuggerDetachListeners) {
      listener({ tabId: 485 }, 'canceled_by_user');
      listener({ tabId: 486 }, 'canceled_by_user');
    }
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(disarmCall(486)));
    expect(exec).not.toHaveBeenCalledWith(disarmCall(485));
    expect(await isTakenByPerson(485)).toBe(false);
    expect(await isTakenByPerson(486)).toBe(true);
    handleTabRemoved(486);
    expect(await isTakenByPerson(486)).toBe(false);

    // Detached for another reason (the tab closed, DevTools took over): nothing to give back.
    registerAgentTab(482);
    exec.mockClear();
    for (const listener of debuggerDetachListeners) listener({ tabId: 482 }, 'target_closed');
    await new Promise((r) => setTimeout(r, 0));
    expect(exec).not.toHaveBeenCalled();
    expect(await isTakenByPerson(482)).toBe(false);
  });

  it('Cancel gives the prompts back in the agents window once a person restored it', async () => {
    registerAgentTab(484);
    setAgentWindowId(950);
    const { exec } = guardedTabMocks('guard-21', 950);
    const savedWindows = chromeAny.windows;
    chromeAny.windows = { get: vi.fn(async (id: number) => ({ id, state: 'normal' })) };
    onTestFinished(() => {
      chromeAny.windows = savedWindows;
    });
    for (const listener of debuggerDetachListeners) listener({ tabId: 484 }, 'canceled_by_user');
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(disarmCall(484)));
    expect(await isTakenByPerson(484)).toBe(true);
    handleTabRemoved(484);
  });

  it('Cancel reaches a worker that has not read its registry yet', async () => {
    const savedGet = chromeAny.storage.local.get;
    const savedSession = chromeAny.storage.session;
    chromeAny.storage.local.get = vi.fn(async () => ({ [AGENT_TAB_IDS_KEY]: [490] }));
    chromeAny.storage.session = {
      get: vi.fn(async () => ({ [REGISTRY_INSTANCE_KEY]: true })),
      set: vi.fn(async () => undefined),
    };
    try {
      __resetAgentTabRegistryForTest(); // a fresh worker: nothing in memory yet
      const exec = vi.fn(async () => [{ result: true }]);
      chromeAny.scripting = { executeScript: exec };
      chromeAny.tabs.get = vi.fn(async (id: number) => ({ id, windowId: 100 }));
      for (const listener of debuggerDetachListeners) listener({ tabId: 490 }, 'canceled_by_user');
      await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(disarmCall(490)));
      expect(await isTakenByPerson(490)).toBe(true);
    } finally {
      chromeAny.storage.local.get = savedGet;
      chromeAny.storage.session = savedSession;
      handleTabRemoved(490);
    }
  });

  it('stored agent tabs the registry stops trusting after a reload are disarmed', async () => {
    const exec = vi.fn(async () => [{ result: true }]);
    chromeAny.scripting = { executeScript: exec };
    __notifyUntrustedTabsDroppedForTest([487]);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(disarmCall(487)));
  });

  it('navigateAgentTab refuses a taken tab: taken_by_person, nothing armed, the page left alone', async () => {
    const tabId = 493;
    registerAgentTab(tabId);
    const { send } = guardedTabMocks('guard-20', 100);
    chromeAny.tabs.get = vi.fn(async (id: number) => ({
      id,
      windowId: 100,
      url: 'https://draft.example/',
      status: 'complete',
    }));
    chromeAny.tabs.update = vi.fn(async (id: number) => ({ id, windowId: 100 }));
    await handAgentTabToPersonForNow(tabId);
    send.mockClear();
    await expect(
      navigateAgentTab({ tabId, url: 'https://example.com/', timeout_ms: 50 }),
    ).rejects.toThrow('taken_by_person');
    expect(chromeAny.tabs.update).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(...addScriptCall(tabId));
    expect(await isTakenByPerson(tabId)).toBe(true);
    handleTabRemoved(tabId);
  });

  it('a navigation on a taken tab is refused, settled or not, and NavigateTool says so', async () => {
    const tabId = 492;
    registerAgentTab(tabId);
    const { send } = guardedTabMocks('guard-19', 100);
    await handAgentTabToPersonForNow(tabId);
    send.mockClear();
    const action = vi.fn(async () => 'ok');
    await expect(
      runWithSettle(tabId, action, { expectNavigation: true, settleTimeoutMs: 50 }),
    ).rejects.toThrow('taken_by_person');
    await expect(
      runWithSettle(tabId, action, { settle: false, expectNavigation: true }),
    ).rejects.toThrow('taken_by_person');
    expect(action).not.toHaveBeenCalled();
    // Input that is not a navigation still runs (the person's prompts stay theirs).
    await runWithSettle(tabId, action, { settle: false });
    expect(action).toHaveBeenCalledTimes(1);

    chromeAny.tabs.update = vi.fn();
    const res = await navigateTool.execute({ tabId, url: 'https://example.com/' });
    expect(res.isError).toBe(true);
    expect(JSON.parse((res.content[0] as any).text).error.code).toBe('taken_by_person');
    expect(chromeAny.tabs.update).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(...addScriptCall(tabId));
    expect(await isTakenByPerson(tabId)).toBe(true);
    handleTabRemoved(tabId);
  });

  it('NavigateTool back or forward on a taken tab is refused before it raises the tab', async () => {
    const tabId = 498;
    registerAgentTab(tabId);
    guardedTabMocks('guard-25', 100);
    await handAgentTabToPersonForNow(tabId);
    const savedWindows = chromeAny.windows;
    chromeAny.windows = { ...savedWindows, update: vi.fn(async () => undefined) };
    chromeAny.tabs.update = vi.fn(async () => undefined);
    chromeAny.tabs.goBack = vi.fn(async () => undefined);
    onTestFinished(() => {
      chromeAny.windows = savedWindows;
    });
    for (const url of ['back', 'forward']) {
      const res = await navigateTool.execute({ tabId, url, background: false });
      expect(res.isError).toBe(true);
      expect(JSON.parse((res.content[0] as any).text).error.code).toBe('taken_by_person');
    }
    expect(chromeAny.tabs.update).not.toHaveBeenCalled();
    expect(chromeAny.windows.update).not.toHaveBeenCalled();
    expect(chromeAny.tabs.goBack).not.toHaveBeenCalled();
    handleTabRemoved(tabId);
  });

  it('tab hygiene never closes a tab a person took: it becomes theirs', async () => {
    const tabId = 489;
    registerAgentTab(tabId);
    guardedTabMocks('guard-15', 100);
    const savedRemove = chromeAny.tabs.remove;
    chromeAny.tabs.remove = vi.fn();
    try {
      await handAgentTabToPersonForNow(tabId);
      await expect(
        closeAgentTab(tabId, { skipIfFocused: true, skipIfKept: true }),
      ).resolves.toEqual({ closed: false, gone: false, skipped: 'kept' });
      expect(chromeAny.tabs.remove).not.toHaveBeenCalled();
      expect(isReleasedAgentTab(tabId)).toBe(true);

      // Nor does the agent's explicit close (a release without keep_tab).
      registerAgentTab(491);
      await handAgentTabToPersonForNow(491);
      await expect(closeAgentTab(491)).resolves.toEqual({
        closed: false,
        gone: false,
        skipped: 'kept',
      });
      expect(chromeAny.tabs.remove).not.toHaveBeenCalled();
      expect(isReleasedAgentTab(491)).toBe(true);
    } finally {
      chromeAny.tabs.remove = savedRemove;
      handleTabRemoved(tabId);
      handleTabRemoved(491);
    }
  });

  it.each([false, true])(
    'CloseTabsTool reports the handoff even if another tab fails to close (%s)',
    async (fails) => {
      registerAgentTab(740);
      registerAgentTab(741);
      guardedTabMocks('guard-16', 100);
      await handAgentTabToPersonForNow(740);
      chromeAny.tabs.get = vi.fn(async (id: number) => ({ id, windowId: 100 }));
      chromeAny.tabs.remove = vi.fn(async () => {
        if (fails) throw new Error('fake close failure');
      });
      try {
        const res = await closeTabsTool.execute({ tabIds: [740, 741] });
        if (fails) {
          expect(res).toMatchObject({ isError: true, kept_tab_ids: [740] });
        } else {
          const parsed = JSON.parse((res.content[0] as any).text);
          expect(parsed).toMatchObject({ success: true, closedTabIds: [741], keptTabIds: [740] });
          expect(parsed.kept_reason).toMatch(/a person took/);
        }
        expect(chromeAny.tabs.remove).toHaveBeenCalledWith([741]);
        expect(isReleasedAgentTab(740)).toBe(true);
      } finally {
        handleTabRemoved(740);
        handleTabRemoved(741);
      }
    },
  );

  it('a Cancel that lands while a close attaches the debugger keeps the tab open', async () => {
    registerAgentTab(744);
    registerAgentTab(745);
    registerAgentTab(746);
    registerAgentTab(747);
    const { send } = guardedTabMocks('guard-18', 100);
    chromeAny.tabs.remove = vi.fn(async () => undefined);
    // Page.enable is sent while the dialog watch is being set up for the close.
    const takeOnEnable = (whenTab: number, takeTab: number) => {
      let done = false;
      send.mockImplementation(async (tabId: number, method: string) => {
        if (method === 'Page.enable' && tabId === whenTab && !done) {
          done = true;
          await handAgentTabToPersonForNow(takeTab);
        }
        return method === 'Page.addScriptToEvaluateOnNewDocument'
          ? { identifier: 'guard-18' }
          : undefined;
      });
    };
    try {
      takeOnEnable(744, 744);
      const one = await closeTabsTool.execute({ tabIds: [744] });
      expect(JSON.parse((one.content[0] as any).text)).toMatchObject({ keptTabIds: [744] });

      takeOnEnable(745, 745);
      await expect(closeAgentTab(745)).resolves.toMatchObject({ closed: false, skipped: 'kept' });

      // Taken while the next tab of the same close was being prepared.
      takeOnEnable(747, 746);
      const two = await closeTabsTool.execute({ tabIds: [746, 747] });
      expect(JSON.parse((two.content[0] as any).text)).toMatchObject({
        closedTabIds: [747],
        keptTabIds: [746],
      });
      expect(chromeAny.tabs.remove).toHaveBeenCalledTimes(1);
      expect(chromeAny.tabs.remove).toHaveBeenCalledWith([747]);
      for (const id of [744, 745, 746]) expect(isReleasedAgentTab(id)).toBe(true);
    } finally {
      for (const id of [744, 745, 746, 747]) handleTabRemoved(id);
    }
  });

  it('a person who takes the tab while a close is being prepared keeps it', async () => {
    registerAgentTab(742);
    registerAgentTab(743);
    guardedTabMocks('guard-17', 100);
    chromeAny.tabs.get = vi.fn(async (id: number) => ({ id, windowId: 100 }));
    chromeAny.tabs.remove = vi.fn(async () => undefined);
    // Cancel on the debugging bar lands while the page is being readied for the close.
    const takeDuringPrepare = (tabId: number) => {
      let taken = false;
      chromeAny.scripting = {
        executeScript: vi.fn(async () => {
          if (!taken) {
            taken = true;
            await handAgentTabToPersonForNow(tabId);
          }
          return [{ result: true }];
        }),
      };
    };
    try {
      takeDuringPrepare(742);
      const res = await closeTabsTool.execute({ tabIds: [742] });
      expect(JSON.parse((res.content[0] as any).text)).toMatchObject({ keptTabIds: [742] });
      takeDuringPrepare(743);
      await expect(closeAgentTab(743)).resolves.toEqual({
        closed: false,
        gone: false,
        skipped: 'kept',
      });
      expect(chromeAny.tabs.remove).not.toHaveBeenCalled();
      expect(isReleasedAgentTab(742)).toBe(true);
      expect(isReleasedAgentTab(743)).toBe(true);
    } finally {
      handleTabRemoved(742);
      handleTabRemoved(743);
    }
  });

  it('each new document of a released or held tab is disarmed; an agent tab keeps its guard', async () => {
    const exec = vi.fn(async () => [{ result: false }]);
    chromeAny.scripting = { executeScript: exec };
    chromeAny.tabs.get = vi.fn(async (id: number) => ({ id, windowId: 100 }));
    const commit = (tabId: number, frameId: number) =>
      committedListeners.forEach((l) => l({ tabId, frameId, url: 'https://draft.example/' }));
    const frameDisarm = (tabId: number, frameId: number) => ({
      target: { tabId, frameIds: [frameId] },
      world: 'MAIN',
      func: disarmBeforeUnloadGuardInPage,
    });

    registerAgentTab(483);
    commit(483, 0);
    await new Promise((r) => setTimeout(r, 0));
    expect(exec).not.toHaveBeenCalled();

    await releaseAgentTab({ tabId: 483 });
    exec.mockClear();
    commit(483, 3);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(frameDisarm(483, 3)));

    markTabHeld(484, true);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(disarmCall(484)));
    exec.mockClear();
    commit(484, 0);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(frameDisarm(484, 0)));

    // No debugger on the tab: no guard script can be left, nothing to run.
    exec.mockClear();
    const savedGetTargets = chromeAny.debugger.getTargets;
    chromeAny.debugger.getTargets = vi.fn(async () => [{ tabId: 483, attached: false }]);
    try {
      commit(483, 0);
      await vi.waitFor(() => expect(chromeAny.debugger.getTargets).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(exec).not.toHaveBeenCalled();
    } finally {
      chromeAny.debugger.getTargets = savedGetTargets;
    }
  });

  it('a release in a worker that lost its session handle ends our session on the tab', async () => {
    registerAgentTab(494);
    registerAgentTab(495);
    const { exec, detach } = guardedTabMocks('guard-22', 100);
    vi.spyOn(cdpSessionManager, 'isAttached').mockReturnValue(false);
    const savedTargets = chromeAny.debugger.getTargets;
    const savedDetach = chromeAny.debugger.detach;
    chromeAny.debugger.getTargets = vi.fn(async () => [{ tabId: 494, attached: true }]);
    chromeAny.debugger.detach = vi.fn(async () => undefined);
    try {
      await releaseAgentTab({ tabId: 494 });
      expect(chromeAny.debugger.detach).toHaveBeenCalledWith({ tabId: 494 });
      expect(detach).not.toHaveBeenCalled();
      expect(exec).toHaveBeenCalledWith(disarmCall(494));
      // No session on the tab: nothing to end.
      await releaseAgentTab({ tabId: 495 });
      expect(chromeAny.debugger.detach).toHaveBeenCalledTimes(1);
    } finally {
      chromeAny.debugger.getTargets = savedTargets;
      chromeAny.debugger.detach = savedDetach;
    }
  });

  it('a take that lands while the watch checks ownership arms no guard', async () => {
    const tabId = 496;
    setAgentWindowId(950);
    const { send } = guardedTabMocks('guard-23', 950);
    // Not registered, in the agents window: ownership waits for tabs.get, held here.
    const answers: Array<(tab: unknown) => void> = [];
    chromeAny.tabs.get = vi.fn(() => new Promise((resolve) => answers.push(resolve)));
    const watch = ensureDialogWatch(tabId);
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
    await handAgentTabToPersonForNow(tabId);
    for (const answer of answers.splice(0)) answer({ id: tabId, windowId: 950 });
    await watch;
    expect(send).not.toHaveBeenCalledWith(...addScriptCall(tabId));
    handleTabRemoved(tabId);
  });

  it('with a bridge that hands no tabs back, no guard is armed and no prompt is accepted', async () => {
    const tabId = 497;
    registerAgentTab(tabId);
    const { send } = guardedTabMocks('guard-24', 100);
    setBridgeHandsTabsBack(false);
    await ensureDialogWatch(tabId);
    handleDebuggerEvent({ tabId }, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
    expect(send).not.toHaveBeenCalledWith(...addScriptCall(tabId));
    expect(send).not.toHaveBeenCalledWith(tabId, 'Page.handleJavaScriptDialog', expect.anything());
    clearDialog(tabId);

    // A bridge that answers the settings push with a run id hands tabs back.
    await syncBridgeRun(async () => ({ idle_close_minutes: null, bridge_run_id: 'run-a' }));
    await ensureDialogWatch(tabId);
    expect(send).toHaveBeenCalledWith(...addScriptCall(tabId));

    // An older bridge (no run id) turns it off again.
    await syncBridgeRun(async () => ({ idle_close_minutes: null }));
    send.mockClear();
    handleDebuggerEvent({ tabId }, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
    expect(send).not.toHaveBeenCalledWith(tabId, 'Page.handleJavaScriptDialog', expect.anything());
    clearDialog(tabId);
    handleTabRemoved(tabId);
  });

  it('a released tab is unregistered, loses its guard script and live guard, and prompts again', async () => {
    const tabId = 451;
    registerAgentTab(tabId);
    setAgentWindowId(950);
    const { send, detach, exec } = guardedTabMocks('guard-7');
    await ensureDialogWatch(tabId);
    expect(send).toHaveBeenCalledWith(...addScriptCall(tabId));
    expect(isDialogWatched(tabId)).toBe(true);

    const res = await releaseAgentTab({ tabId });

    expect(res).toEqual({ released: true, gone: false, disarmed_frames: 1 });
    expect(send).toHaveBeenCalledWith(...removeScriptCall(tabId, 'guard-7'));
    expect(exec).toHaveBeenCalledWith(disarmCall(tabId));
    expect(detach).toHaveBeenCalledWith(tabId, 'dialog-watch');
    expect(isDialogWatched(tabId)).toBe(false);
    expect(isAgentOwnedTabSync(tabId)).toBe(false);
    // Still in the agents window, but the window rule no longer claims it.
    expect(isReleasedAgentTab(tabId)).toBe(true);
    expect(await isAgentOwnedTab(tabId)).toBe(false);

    // A later "Leave site?" prompt is the person's: tracked, never auto-accepted.
    send.mockClear();
    handleDebuggerEvent({ tabId }, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: 'Leave site?',
    });
    expect(send).not.toHaveBeenCalled();
    expect(openDialog(tabId)).toEqual({ type: 'beforeunload', message: 'Leave site?' });

    // An agent call on it later does not arm the guard again.
    await ensureDialogWatch(tabId);
    expect(send).not.toHaveBeenCalledWith(...addScriptCall(tabId));
  });

  it('releasing a tab that is already gone only forgets it', async () => {
    registerAgentTab(452);
    chromeAny.tabs.get = vi.fn(async () => {
      throw new Error('No tab with id: 452');
    });
    const exec = vi.fn(async () => []);
    chromeAny.scripting = { executeScript: exec };
    await expect(releaseAgentTab({ tabId: 452 })).resolves.toEqual({
      released: false,
      gone: true,
      disarmed_frames: 0,
    });
    expect(isAgentOwnedTabSync(452)).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });

  it('a viewer hold disarms the guard at once; the agent re-arms it after the hold', async () => {
    const tabId = 461;
    registerAgentTab(tabId);
    const { send, exec } = guardedTabMocks('guard-9', 100);
    await ensureDialogWatch(tabId);
    send.mockClear();

    markTabHeld(tabId, true);

    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(disarmCall(tabId)));
    expect(send).toHaveBeenCalledWith(...removeScriptCall(tabId, 'guard-9'));
    expect(isAgentOwnedTabSync(tabId)).toBe(false);
    // Held: nothing arms it again.
    send.mockClear();
    await ensureDialogWatch(tabId);
    expect(send).not.toHaveBeenCalledWith(...addScriptCall(tabId));

    // The hold ends; the lease is still the agent's: its next action arms again.
    markTabHeld(tabId, false);
    await ensureDialogWatch(tabId);
    expect(send).toHaveBeenCalledWith(...addScriptCall(tabId));
    expect(isAgentOwnedTabSync(tabId)).toBe(true);
  });

  it('a hold that arrives with a tool call (heldTabs) disarms the guard too', async () => {
    const tabId = 462;
    registerAgentTab(tabId);
    const { send, exec } = guardedTabMocks('guard-10', 100);
    await ensureDialogWatch(tabId);

    setHeldTabs([tabId]);

    await vi.waitFor(() => expect(exec).toHaveBeenCalledWith(disarmCall(tabId)));
    expect(send).toHaveBeenCalledWith(...removeScriptCall(tabId, 'guard-10'));
    // The same list again starts no second hold.
    exec.mockClear();
    setHeldTabs([tabId]);
    await new Promise((r) => setTimeout(r, 0));
    expect(exec).not.toHaveBeenCalled();
  });

  it('a guard script still being added when the hold starts is removed once Chrome answers', async () => {
    const tabId = 471;
    registerAgentTab(tabId);
    const { send } = guardedTabMocks('unused', 100);
    let answerAdd: ((v: unknown) => void) | undefined;
    send.mockImplementation(async (_t: number, method: string) => {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return new Promise((resolve) => {
          answerAdd = resolve;
        });
      }
      return undefined;
    });

    const watch = ensureDialogWatch(tabId);
    await vi.waitFor(() => expect(answerAdd).toBeDefined());
    markTabHeld(tabId, true);
    answerAdd!({ identifier: 'late-1' });
    await watch;

    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(...removeScriptCall(tabId, 'late-1')));
  });

  it('the idle watch release takes the guard script out before letting go of the tab', async () => {
    vi.useFakeTimers();
    try {
      const tabId = 481;
      registerAgentTab(tabId);
      const { send, detach } = guardedTabMocks('idle-1', 100);
      await ensureDialogWatch(tabId);
      send.mockClear();

      await vi.advanceTimersByTimeAsync(61_000);

      expect(send).toHaveBeenCalledWith(...removeScriptCall(tabId, 'idle-1'));
      expect(detach).toHaveBeenCalledWith(tabId, 'dialog-watch');
      const removeOrder = send.mock.invocationCallOrder[0];
      const detachOrder = detach.mock.invocationCallOrder.at(-1)!;
      expect(removeOrder).toBeLessThan(detachOrder);
    } finally {
      vi.useRealTimers();
    }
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
    setBridgeHandsTabsBack(true);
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

  let pageDirty = true;
  const pageListener = (e: Event) => {
    if (pageDirty) {
      e.preventDefault();
      (e as any).returnValue = '';
    }
  };

  /** This jsdom document as the agent tab's page: guard armed, a composer with a draft. */
  function guardedDirtyPage(): void {
    pageDirty = true;
    (0, eval)(BEFOREUNLOAD_GUARD_SCRIPT);
    window.addEventListener('beforeunload', pageListener);
  }

  /** chrome.scripting.executeScript running the injected function in this page (one frame). */
  function runInPage() {
    return vi.fn(async ({ func }: any) => [{ result: func() }]);
  }

  afterEach(() => {
    chromeAny.scripting = originalScripting;
    chromeAny.windows = originalWindows;
    (window as any).__mokutabDisarmBeforeUnloadGuard?.();
    pageRemove.call(window, 'beforeunload', pageListener, false);
    restorePageListenerMethods();
    delete (window as any).__mokutabBeforeUnloadGuard;
    delete (window as any).__mokutabCheckAndClearBeforeUnload;
    delete (window as any).__mokutabDisarmBeforeUnloadGuard;
    delete (window as any).__mokutabStashedOnBeforeUnload;
  });

  it('formatPageReport says when a beforeunload prompt was accepted', () => {
    expect(
      formatPageReport({
        url: 'https://example.com/',
        title: 'Example',
        navigated: true,
        dialog: null,
        beforeunload_accepted: true,
        settled_ms: 10,
      }),
    ).toBe(
      'page: navigated to https://example.com/ (Example); beforeunload prompt accepted ' +
        '(unsaved input on the old page was dropped)',
    );
  });

  /** tabs.get answering the page before the action, then the one after it. */
  function tabsGetBeforeAfter(tabId: number, before: string, after: string) {
    let calls = 0;
    return vi.fn(async () => ({
      id: tabId,
      windowId: 900,
      url: calls++ === 0 ? before : after,
      title: 'Page',
      status: 'complete',
    }));
  }

  it('runWithSettle probes the real page before a navigation and reports beforeunload_accepted', async () => {
    const tabId = 701;
    registerAgentTab(tabId);
    guardedDirtyPage();
    chromeAny.scripting = { executeScript: runInPage() };
    chromeAny.tabs.get = tabsGetBeforeAfter(
      tabId,
      'https://before.example/',
      'https://after.example/',
    );
    chromeAny.windows.update = vi.fn();

    const { page } = await runWithSettle(tabId, async () => undefined, {
      expectNavigation: true,
      settleTimeoutMs: 200,
    });

    expect(chromeAny.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ func: checkAndClearBeforeUnloadInPage }),
    );
    expect(page?.navigated).toBe(true);
    expect(page?.beforeunload_accepted).toBe(true);
    expect(page?.dialog).toBeNull();
    expect(chromeAny.windows.update).not.toHaveBeenCalled();
  });

  it('a clean page reports no beforeunload_accepted', async () => {
    const tabId = 702;
    registerAgentTab(tabId);
    guardedDirtyPage();
    pageDirty = false;
    chromeAny.scripting = { executeScript: runInPage() };
    chromeAny.tabs.get = tabsGetBeforeAfter(
      tabId,
      'https://before.example/',
      'https://after.example/',
    );

    const { page } = await runWithSettle(tabId, async () => undefined, {
      expectNavigation: true,
      settleTimeoutMs: 200,
    });

    expect(page?.navigated).toBe(true);
    expect(page?.beforeunload_accepted).toBeUndefined();
  });

  it('a dirty page that was not left reports no beforeunload_accepted', async () => {
    const tabId = 703;
    registerAgentTab(tabId);
    guardedDirtyPage();
    chromeAny.scripting = { executeScript: runInPage() };
    chromeAny.tabs.get = tabsGetBeforeAfter(
      tabId,
      'https://same.example/',
      'https://same.example/',
    );

    const { page } = await runWithSettle(tabId, async () => undefined, {
      expectNavigation: true,
      settleTimeoutMs: 200,
    });

    expect(page?.navigated).toBe(false);
    expect(page?.beforeunload_accepted).toBeUndefined();
    expect(consumeBeforeUnloadAccepted(tabId)).toBe(false);
  });

  it('with a bridge that hands no tabs back, the page keeps its own beforeunload handler', async () => {
    const tabId = 704;
    registerAgentTab(tabId);
    const handler = () => 'Leave?';
    window.onbeforeunload = handler;
    chromeAny.scripting = { executeScript: runInPage() };
    setBridgeHandsTabsBack(false);
    try {
      expect(await prepareAgentTabForUnload(tabId)).toBe(false);
      expect(window.onbeforeunload).toBe(handler);
      expect(chromeAny.scripting.executeScript).not.toHaveBeenCalled();
    } finally {
      window.onbeforeunload = null;
    }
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
    guardedDirtyPage();
    chromeAny.scripting = { executeScript: runInPage() };

    const opened = await openAgentTab({ url: 'https://app.slack.com/', own_window: true });
    expect(opened.tabId).toBe(tabId);
    expect(isAgentOwnedTabSync(tabId)).toBe(true);

    const navResult = await navigateAgentTab({
      tabId,
      url: 'https://example.com/',
      timeout_ms: 50,
    });
    expect(navResult.beforeunload_accepted).toBe(true);
    expect((navResult as any).dialog).toBeUndefined();
    expect(chromeAny.windows.update).not.toHaveBeenCalled();

    const closeResult = await closeAgentTab(tabId);
    expect(closeResult).toEqual({ closed: true, gone: true, beforeunload_accepted: true });
    expect(chromeAny.windows.update).not.toHaveBeenCalled();
  });

  it('a navigation that never starts reports nothing and leaves no stale flag', async () => {
    const tabId = 711;
    registerAgentTab(tabId);
    guardedDirtyPage();
    chromeAny.scripting = { executeScript: runInPage() };
    chromeAny.tabs.get = vi.fn(async () => ({
      id: tabId,
      windowId: 911,
      url: 'https://app.slack.com/',
      status: 'complete',
    }));
    chromeAny.tabs.update = vi.fn(async () => {
      throw new Error('Cannot navigate');
    });

    await expect(
      navigateAgentTab({ tabId, url: 'https://example.com/', timeout_ms: 50 }),
    ).rejects.toThrow('Cannot navigate');
    expect(consumeBeforeUnloadAccepted(tabId)).toBe(false);
  });

  it('a tab that survives its close reports no beforeunload_accepted', async () => {
    const tabId = 712;
    registerAgentTab(tabId);
    guardedDirtyPage();
    chromeAny.scripting = { executeScript: runInPage() };
    chromeAny.tabs.get = vi.fn(async () => ({ id: tabId, windowId: 912 }));
    chromeAny.tabs.remove = vi.fn(async () => undefined);

    await expect(closeAgentTab(tabId)).resolves.toEqual({ closed: true, gone: false });
  });

  it('closing a tab that is not agent-owned arms no debugger and touches no page', async () => {
    const tabId = 713;
    let exists = true;
    chromeAny.tabs.get = vi.fn(async () =>
      exists ? { id: tabId, windowId: 100 } : Promise.reject(new Error('gone')),
    );
    chromeAny.tabs.remove = vi.fn(async () => {
      exists = false;
    });
    chromeAny.scripting = { executeScript: vi.fn(async () => [{ result: true }]) };

    await expect(closeAgentTab(tabId)).resolves.toEqual({ closed: true, gone: true });
    expect(cdpSessionManager.attach).not.toHaveBeenCalled();
    expect(cdpSessionManager.sendCommand).not.toHaveBeenCalled();
    expect(chromeAny.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('navigating a tab that is not agent-owned arms no debugger and touches no page', async () => {
    const tabId = 716;
    chromeAny.tabs.get = vi.fn(async () => ({
      id: tabId,
      windowId: 100,
      url: 'https://person.example/',
      status: 'complete',
    }));
    chromeAny.tabs.update = vi.fn(async () => ({ id: tabId, windowId: 100 }));
    chromeAny.scripting = { executeScript: vi.fn(async () => [{ result: true }]) };

    const result = await navigateAgentTab({ tabId, url: 'https://example.com/', timeout_ms: 50 });
    expect(result.beforeunload_accepted).toBeUndefined();
    expect(chromeAny.tabs.update).toHaveBeenCalled();
    expect(cdpSessionManager.attach).not.toHaveBeenCalled();
    expect(cdpSessionManager.sendCommand).not.toHaveBeenCalled();
    expect(chromeAny.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('a lease ending on a kept tab hands it to the person: unregistered and disarmed', async () => {
    const tabId = 714;
    registerAgentTab(tabId);
    chromeAny.tabs.get = vi.fn(async () => ({ id: tabId, windowId: 914, pinned: true }));
    chromeAny.tabs.remove = vi.fn();
    chromeAny.scripting = { executeScript: vi.fn(async () => [{ result: true }]) };

    await expect(closeAgentTab(tabId, { skipIfKept: true })).resolves.toEqual({
      closed: false,
      gone: false,
      skipped: 'kept',
    });
    expect(chromeAny.tabs.remove).not.toHaveBeenCalled();
    expect(isAgentOwnedTabSync(tabId)).toBe(false);
    expect(isReleasedAgentTab(tabId)).toBe(true);
    expect(chromeAny.scripting.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ func: disarmBeforeUnloadGuardInPage }),
    );
  });

  it('CloseTabsTool prepares agent tabs and reports beforeunload_accepted', async () => {
    const tabId = 720;
    registerAgentTab(tabId);
    guardedDirtyPage();
    chromeAny.tabs.get = vi.fn(async () => ({ id: tabId, windowId: 920 }));
    chromeAny.tabs.remove = vi.fn(async () => undefined);
    chromeAny.windows.update = vi.fn();
    chromeAny.scripting = { executeScript: runInPage() };

    const res = await closeTabsTool.execute({ tabIds: [tabId] });
    const parsed = JSON.parse((res.content[0] as any).text);
    expect(parsed.success).toBe(true);
    expect(parsed.beforeunload_accepted).toBe(true);
    expect(parsed.dialog).toBeUndefined();
    expect(chromeAny.windows.update).not.toHaveBeenCalled();
  });

  it.each([
    'about:blank#mokutab-agents',
    'about:blank#',
    '  ABOUT:blank#x ',
    'ab\tout:blank#x',
    'about:bl\nank#x',
    'about:srcdoc#top',
  ])('NavigateTool refuses %j without calling chrome.tabs.update', async (url) => {
    chromeAny.tabs.update = vi.fn();
    const res = await navigateTool.execute({ tabId: 730, url });
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toMatch(/about: URL/i);
    expect(chromeAny.tabs.update).not.toHaveBeenCalled();
  });

  it('isAboutFragmentUrl matches only about: URLs that carry a fragment', () => {
    for (const url of ['about:blank#x', 'ab\tout:blank#x', 'about:blank#', ' about:blank#a ']) {
      expect(isAboutFragmentUrl(url)).toBe(true);
    }
    for (const url of [
      'about:blank',
      'chrome://settings#y',
      'data:text/html,<p>#x</p>',
      'https://example.com/about:blank#x',
      'https://example.com/#about:blank',
      'back',
      'example.com/about:blank#x',
    ]) {
      expect(isAboutFragmentUrl(url)).toBe(false);
    }
  });
});
