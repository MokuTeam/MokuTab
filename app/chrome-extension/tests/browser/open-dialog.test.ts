import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A snapshot uid that resolves; how it does is covered by the snapshot suites.
vi.mock('@/entrypoints/background/tools/browser/snapshot/element-actions', () => ({
  resolveElement: async () => ({ uid: 4, backendNodeId: 40, objectId: 'o4' }),
}));

import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import { __resetAgentWindowForTest, openAgentTab } from '@/entrypoints/background/agent-tabs';
import {
  __resetAgentTabRegistryForTest,
  registerAgentTab,
  releaseAgentTabOwnership,
} from '@/entrypoints/background/agent-tab-registry';
import { setHeldTabs } from '@/entrypoints/background/held-tabs';
import { handleCallTool } from '@/entrypoints/background/tools';
import {
  __resetBeforeUnloadStateForTest,
  clearDialog,
  handAgentTabToPersonForNow,
  handleDebuggerEvent,
  isDialogWatched,
} from '@/entrypoints/background/tools/browser/dialog-tracker';
import { javascriptTool } from '@/entrypoints/background/tools/browser/javascript';
import { screenshotTool } from '@/entrypoints/background/tools/browser/screenshot';

/**
 * A page with an open alert/confirm/prompt runs no script and gives no
 * capture. The tools must say so at once, and never move the tab to a window
 * of its own, which would put the dialog in front of the person.
 */

const chromeAny = globalThis.chrome as any;
const TAB = 902;
const OTHER_TAB = 903;
/** Never attached by an earlier test, so another client can hold it. */
const DEVTOOLS_TAB = 904;
/** Never opened by an agent. */
const PERSON_TAB = 905;
/** Has no debugger session. */
const DETACHED_TAB = 906;
/** A person's tab that no other test leaves a hanging script in. */
const ANSWERED_TAB = 907;
const never = () => new Promise<never>(() => undefined);

type Cdp = (method: string, params?: any) => unknown;
let cdp: Cdp;
let sent: string[];

function openDialogOn(tabId: number, type = 'confirm', message = 'Inherit password?') {
  handleDebuggerEvent({ tabId }, 'Page.javascriptDialogOpening', { type, message });
}
function closeDialogOn(tabId: number) {
  handleDebuggerEvent({ tabId }, 'Page.javascriptDialogClosed', {});
}
function payloadOf(result: any) {
  return JSON.parse(result.content[0].text);
}
function textOf(result: any): string {
  return result.content.map((block: any) => block.text ?? '').join('\n');
}
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** The page's answers to CDP while a dialog blocks it: none. */
const blockedPage: Cdp = (method) => (method === 'Page.enable' ? {} : never());

beforeEach(async () => {
  sent = [];
  cdp = () => ({});
  chromeAny.debugger.getTargets = vi.fn().mockResolvedValue([]);
  chromeAny.debugger.attach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.detach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.sendCommand = vi.fn(async (_target: any, method: string, params: any) => {
    sent.push(method);
    return cdp(method, params);
  });
  chromeAny.scripting = { executeScript: vi.fn().mockResolvedValue([{ result: 1 }]) };
  chromeAny.windows = {
    create: vi.fn().mockResolvedValue({ id: 900, state: 'minimized', tabs: [{ id: 901 }] }),
    get: vi.fn().mockResolvedValue({ id: 900, type: 'normal', state: 'minimized', tabs: [] }),
    getAll: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue({}),
  };
  chromeAny.storage.session = {
    get: vi.fn().mockResolvedValue({}),
    set: vi.fn().mockResolvedValue(undefined),
  };
  chromeAny.tabs.create = vi.fn().mockResolvedValue({ id: TAB });
  chromeAny.tabs.get = vi.fn(async (id: number) => ({
    id,
    windowId: 900,
    active: false,
    url: 'https://example.com/',
    status: 'complete',
  }));
});

afterEach(async () => {
  vi.useRealTimers();
  setHeldTabs([]);
  for (const id of [TAB, OTHER_TAB, PERSON_TAB, DETACHED_TAB, ANSWERED_TAB]) clearDialog(id);
  await __resetBeforeUnloadStateForTest();
  __resetAgentWindowForTest();
  __resetAgentTabRegistryForTest();
});

describe('chrome_javascript and an open dialog', () => {
  it('refuses at once and runs nothing', async () => {
    openDialogOn(TAB);
    cdp = blockedPage;

    const result = await javascriptTool.execute({ tabId: TAB, code: 'return 1' });

    expect(result.isError).toBe(true);
    expect(payloadOf(result).error).toMatchObject({
      kind: 'dialog_open',
      dialog: { type: 'confirm', message: 'Inherit password?' },
    });
    expect(payloadOf(result).error.message).toMatch(/Nothing was run.*chrome_handle_dialog/);
    expect(sent).not.toContain('Runtime.evaluate');
  });

  it('refuses when Chrome reports the dialog only once the watch is armed', async () => {
    cdp = (method) => {
      if (method === 'Page.enable') openDialogOn(TAB, 'prompt', 'Name?');
      return blockedPage(method);
    };

    const result = await javascriptTool.execute({ tabId: TAB, code: 'return 1' });

    expect(payloadOf(result).error.dialog).toEqual({ type: 'prompt', message: 'Name?' });
    expect(sent).not.toContain('Runtime.evaluate');
  });

  it.each([
    ['plain code', {}],
    ['code with uids', { uids: [4] }],
  ])('stops waiting when %s opens a dialog, and says not to run it again', async (_name, extra) => {
    cdp = (method) => {
      if (method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn') {
        setTimeout(() => openDialogOn(TAB, 'alert', 'Saved'), 5);
        return never();
      }
      return {};
    };

    const result = await javascriptTool.execute({ tabId: TAB, code: 'alert("Saved")', ...extra });

    const { error } = payloadOf(result);
    expect(error).toMatchObject({
      kind: 'dialog_open',
      dialog: { type: 'alert', message: 'Saved' },
    });
    expect(error.message).toMatch(/NOT cancelled/);
    expect(error.message).toMatch(/do not run the code again/);
  });

  it('is not stopped by a dialog in another tab, and runs again once its own is answered', async () => {
    cdp = async (method) => {
      if (method !== 'Runtime.evaluate') return {};
      openDialogOn(OTHER_TAB);
      await tick(5);
      return { result: { type: 'number', value: 7 } };
    };
    expect(payloadOf(await javascriptTool.execute({ tabId: TAB, code: 'return 7' }))).toMatchObject(
      { success: true, result: '7' },
    );

    openDialogOn(TAB);
    expect((await javascriptTool.execute({ tabId: TAB, code: 'return 7' })).isError).toBe(true);
    closeDialogOn(TAB);
    expect((await javascriptTool.execute({ tabId: TAB, code: 'return 7' })).isError).toBe(false);
  });

  it('keeps the scripting fallback when DevTools holds the tab', async () => {
    chromeAny.debugger.getTargets = vi
      .fn()
      .mockResolvedValue([{ tabId: DEVTOOLS_TAB, attached: true, extensionId: 'devtools' }]);
    chromeAny.scripting.executeScript = vi
      .fn()
      .mockResolvedValue([{ result: { ok: true, value: 5 } }]);

    const result = await javascriptTool.execute({ tabId: DEVTOOLS_TAB, code: 'return 5' });

    expect(payloadOf(result)).toMatchObject({ success: true, engine: 'scripting', result: '5' });
  });

  it('redacts a secret the page shows in a dialog', async () => {
    openDialogOn(TAB, 'alert', 'token: abcdef1234567890abcdef1234567890');

    const run = await javascriptTool.execute({ tabId: TAB, code: 'return 1' });
    const shot = await screenshotTool.execute({ name: 's', tabId: TAB });

    expect(payloadOf(run).error.message).toContain('redacted');
    expect(payloadOf(run).error.dialog.message).toContain('redacted');
    for (const result of [run, shot]) expect(textOf(result)).not.toContain('abcdef1234567890');
  });

  it('does not start a job behind an open dialog', async () => {
    openDialogOn(TAB);
    const result = await javascriptTool.execute({ tabId: TAB, code: 'return 1', async_job: true });
    expect(payloadOf(result).error.kind).toBe('dialog_open');
    expect(payloadOf(result).job_id).toBeUndefined();
    expect(sent).not.toContain('Runtime.evaluate');
  });

  it('names the dialog a job waits on, and delivers the job after the answer', async () => {
    const jobPage: Cdp = (_method, params) => {
      const expression = String(params?.expression ?? '');
      return expression.includes('return Object.assign')
        ? { result: { type: 'object', value: { state: 'done', value: true } } }
        : { result: { type: 'string', value: 'ok' } };
    };
    cdp = jobPage;
    const { job_id } = payloadOf(
      await javascriptTool.execute({ tabId: TAB, code: 'return confirm("?")', async_job: true }),
    );

    openDialogOn(TAB);
    cdp = blockedPage;
    sent = [];
    const waiting = await javascriptTool.execute({ tabId: TAB, job_id, wait_ms: 60_000 });
    expect(waiting.isError).toBe(false);
    expect(payloadOf(waiting)).toMatchObject({
      state: 'busy',
      dialog: { type: 'confirm', message: 'Inherit password?' },
    });
    expect(payloadOf(waiting).message).toMatch(/chrome_handle_dialog/);
    expect(sent).not.toContain('Runtime.evaluate');

    closeDialogOn(TAB);
    cdp = jobPage;
    expect(payloadOf(await javascriptTool.execute({ tabId: TAB, job_id }))).toMatchObject({
      state: 'done',
      result: 'true',
    });
  });
});

describe('the dialog watch after a call', () => {
  const detached = (tabId: number) =>
    chromeAny.debugger.detach.mock.calls.some(([target]: any[]) => target.tabId === tabId);
  const run = (tabId: number, args = {}) =>
    javascriptTool.execute({ tabId, code: 'return 1', ...args });

  it("lets go of a person's tab with the call", async () => {
    expect((await run(PERSON_TAB)).isError).toBe(false);
    expect(detached(PERSON_TAB)).toBe(true);
    expect(isDialogWatched(PERSON_TAB)).toBe(false);

    chromeAny.debugger.detach.mockClear();
    await screenshotTool.execute({ name: 's', tabId: PERSON_TAB });
    expect(detached(PERSON_TAB)).toBe(true);

    chromeAny.debugger.detach.mockClear();
    const { job_id } = payloadOf(await run(PERSON_TAB, { async_job: true }));
    expect(detached(PERSON_TAB)).toBe(true);

    chromeAny.debugger.detach.mockClear();
    await javascriptTool.execute({ tabId: PERSON_TAB, job_id });
    await tick();
    expect(detached(PERSON_TAB)).toBe(true);
    expect(isDialogWatched(PERSON_TAB)).toBe(false);
  });

  it("keeps a person's tab while the dialog the call opened waits for its answer", async () => {
    cdp = (method) => {
      if (method !== 'Runtime.evaluate') return {};
      setTimeout(() => openDialogOn(PERSON_TAB), 5);
      return never();
    };
    expect(payloadOf(await run(PERSON_TAB)).error.kind).toBe('dialog_open');
    await tick();
    expect(isDialogWatched(PERSON_TAB)).toBe(true);
    expect(detached(PERSON_TAB)).toBe(false);
  });

  it("lets go of a person's tab soon after the dialog is answered, not before a second one", async () => {
    vi.useFakeTimers();
    let codeEnds: (value: unknown) => void = () => undefined;
    cdp = (method) => {
      if (method !== 'Runtime.evaluate') return {};
      setTimeout(() => openDialogOn(ANSWERED_TAB), 5);
      return new Promise((resolve) => (codeEnds = resolve));
    };
    const pending = run(ANSWERED_TAB);
    await vi.advanceTimersByTimeAsync(20);
    expect(payloadOf(await pending).error.kind).toBe('dialog_open');

    closeDialogOn(ANSWERED_TAB);
    await vi.advanceTimersByTimeAsync(500);
    openDialogOn(ANSWERED_TAB);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(isDialogWatched(ANSWERED_TAB)).toBe(true);

    closeDialogOn(ANSWERED_TAB);
    codeEnds({ result: { type: 'undefined' } });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(isDialogWatched(ANSWERED_TAB)).toBe(false);
    expect(detached(ANSWERED_TAB)).toBe(true);
  });

  it("recommends a job for the return value in an agent's tab only", async () => {
    cdp = (method) => (method === 'Runtime.evaluate' ? never() : {});
    const adviceFor = async (tabId: number) => {
      const pending = run(tabId);
      await tick();
      openDialogOn(tabId);
      return payloadOf(await pending).error.message;
    };
    registerAgentTab(TAB);

    expect(await adviceFor(TAB)).toContain('async_job:true');
    expect(await adviceFor(PERSON_TAB)).not.toContain('async_job');
    await handAgentTabToPersonForNow(TAB);
    clearDialog(TAB);
    expect(await adviceFor(TAB)).not.toContain('async_job');
  });

  it("does not attach to an agent's tab that a person took into their window", async () => {
    await openAgentTab({ url: 'https://example.com/' });
    await tick();
    await handAgentTabToPersonForNow(TAB);
    await tick();
    expect(isDialogWatched(TAB)).toBe(false);
    // Dragged out: the active tab of the person's own window.
    chromeAny.tabs.get = vi.fn(async (id: number) => ({
      id,
      windowId: 10,
      active: true,
      url: 'https://example.com/',
      status: 'complete',
    }));
    chromeAny.windows.get = vi.fn().mockResolvedValue({ id: 10, state: 'normal' });
    chromeAny.debugger.attach.mockClear();

    await screenshotTool.execute({ name: 's', tabId: TAB });

    expect(chromeAny.debugger.attach).not.toHaveBeenCalled();
    expect(isDialogWatched(TAB)).toBe(false);
  });

  it("keeps an agent's tab", async () => {
    await openAgentTab({ url: 'https://example.com/' });
    await tick();
    expect((await run(TAB)).isError).toBe(false);
    expect(isDialogWatched(TAB)).toBe(true);
    expect(detached(TAB)).toBe(false);
  });
});

describe('chrome_screenshot of an agents-window tab and an open dialog', () => {
  beforeEach(async () => {
    await openAgentTab({ url: 'https://example.com/' });
    await tick();
    chromeAny.windows.create.mockClear();
    sent = [];
  });

  it.each([
    ['viewport', {}],
    ['full-page', { fullPage: true }],
    ['selector', { selector: '#save' }],
  ])('refuses a %s capture at once and opens no window', async (_name, extra) => {
    openDialogOn(TAB);
    cdp = blockedPage;

    const result = await screenshotTool.execute({ name: 's', tabId: TAB, ...extra } as any);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/JS confirm dialog is open.*Inherit password\?/);
    expect(textOf(result)).toMatch(/chrome_handle_dialog/);
    expect(chromeAny.windows.create).not.toHaveBeenCalled();
    expect(sent).not.toContain('Page.captureScreenshot');
  });

  it('stops waiting when a dialog opens during the capture, and opens no window', async () => {
    cdp = (method) => {
      if (method !== 'Page.getLayoutMetrics') return {};
      setTimeout(() => openDialogOn(TAB), 5);
      return never();
    };

    const result = await screenshotTool.execute({ name: 's', tabId: TAB });

    expect(textOf(result)).toMatch(/JS confirm dialog is open/);
    expect(chromeAny.windows.create).not.toHaveBeenCalled();
  });

  /** Page scripts answer only after `ms` (a busy page), or never. */
  const answersAfter = (ms: number) => {
    chromeAny.scripting.executeScript = vi.fn(
      () => new Promise((resolve) => setTimeout(() => resolve([{ result: 1 }]), ms)),
    );
  };

  it('waits for a slow page without a dialog, then moves its tab', async () => {
    vi.useFakeTimers();
    answersAfter(5_000);
    chromeAny.windows.create.mockResolvedValue({ id: 950 });

    const pending = screenshotTool.execute({ name: 's', tabId: TAB, fullPage: true });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(chromeAny.windows.create).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;

    expect(chromeAny.windows.create).toHaveBeenCalledWith({ tabId: TAB, focused: false });
  });

  it('stops waiting for a slow page as soon as a dialog opens on it', async () => {
    chromeAny.scripting.executeScript = vi.fn(() => {
      setTimeout(() => openDialogOn(TAB), 5);
      return never();
    });

    const result = await screenshotTool.execute({ name: 's', tabId: TAB, fullPage: true });

    expect(textOf(result)).toMatch(/JS confirm dialog is open.*not moved/);
    expect(chromeAny.windows.create).not.toHaveBeenCalled();
  });

  it('leaves the tab in place when the page never answers', async () => {
    vi.useFakeTimers();
    chromeAny.scripting.executeScript = vi.fn(never);

    const pending = screenshotTool.execute({ name: 's', tabId: TAB, fullPage: true });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/did not answer for 15 s/);
    expect(chromeAny.windows.create).not.toHaveBeenCalled();
  });

  it.each([
    ['a person takes it in the viewer', () => setHeldTabs([TAB]), 'held_by_person'],
    ['a person takes it from the agent', () => handAgentTabToPersonForNow(TAB), 'taken_by_person'],
    ['its lease ends', () => releaseAgentTabOwnership(TAB), 'its lease ended'],
  ])('leaves the tab in place when %s during the wait', async (_name, take, reason) => {
    vi.useFakeTimers();
    answersAfter(5_000);

    const pending = screenshotTool.execute({ name: 's', tabId: TAB, fullPage: true });
    await vi.advanceTimersByTimeAsync(1_000);
    void take();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(textOf(await pending)).toContain(reason);
    expect(chromeAny.windows.create).not.toHaveBeenCalled();
  });

  it.each(['discarded', 'frozen'])(
    'moves a %s tab without waiting: the move wakes it',
    async (state) => {
      chromeAny.windows.create.mockResolvedValue({ id: 950 });
      const get = chromeAny.tabs.get;
      chromeAny.tabs.get = vi.fn(async (id: number) => ({ ...(await get(id)), [state]: true }));
      chromeAny.scripting.executeScript = vi.fn(async ({ func }: any) => {
        if (func) return never(); // The ping. The helper is injected with `files`.
        throw new Error('stop after the move');
      });

      await screenshotTool.execute({ name: 's', tabId: TAB, fullPage: true });

      expect(chromeAny.windows.create).toHaveBeenCalledWith({ tabId: TAB, focused: false });
    },
  );

  it.each([
    ['full-page', { fullPage: true }, 'SCREENSHOT_GET_PAGE_DETAILS'],
    ['selector', { selector: '#save' }, 'SCREENSHOT_GET_PAGE_DETAILS'],
    ['selector', { selector: '#save' }, 'SCREENSHOT_PREPARE_PAGE_FOR_CAPTURE'],
  ] as const)(
    'ends a %s capture %o when a dialog opens at %s, and resets the page',
    async (_n, extra, at) => {
      chromeAny.windows.create.mockResolvedValue({ id: 950 });
      const asked: string[] = [];
      chromeAny.tabs.sendMessage = vi.fn(async (_tabId: number, message: any) => {
        asked.push(message.action);
        if (message.action !== TOOL_MESSAGE_TYPES[at]) return { success: true };
        openDialogOn(TAB);
        return never();
      });

      const result = await screenshotTool.execute({ name: 's', tabId: TAB, ...extra } as any);

      expect(textOf(result)).toMatch(/JS confirm dialog is open.*window of its own now \(950\)/);
      // Sent, so the page undoes the preparation once the dialog is answered.
      expect(asked.at(-1)).toBe(TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE);
      expect(asked).not.toContain(TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE);
    },
  );

  it('still moves the tab when the capture fails on a page that answers', async () => {
    cdp = (method) => {
      if (method === 'Page.getLayoutMetrics') throw new Error('capture failed');
      return {};
    };
    chromeAny.windows.create.mockResolvedValue({ id: 950 });

    await screenshotTool.execute({ name: 's', tabId: TAB });

    expect(chromeAny.windows.create).toHaveBeenCalledWith({ tabId: TAB, focused: false });
  });
});

describe('other tools that need the page to answer', () => {
  it.each([
    ['chrome_read_page', {}],
    ['chrome_get_web_content', { textContent: true }],
    ['chrome_find_elements', { selector: '#save' }],
    ['chrome_search_page', { query: 'Save' }],
    ['chrome_snapshot_wait_for', { text: ['Saved'] }],
    ['chrome_network_request', { url: 'https://example.com/api' }],
    ['chrome_fetch_to_file', { url: 'https://example.com/a.pdf' }],
    ['chrome_upload_file', { selector: '#file', filePath: '/tmp/a.txt' }],
    ['chrome_console', {}],
    ['chrome_computer', { action: 'zoom', region: { x0: 0, y0: 0, x1: 8, y1: 8 } }],
  ])('%s is refused at once with the dialog', async (name, args) => {
    openDialogOn(TAB);
    cdp = blockedPage;
    chromeAny.scripting.executeScript = vi.fn(never);
    chromeAny.tabs.sendMessage = vi.fn(never);

    const result = await handleCallTool({ name, args: { tabId: TAB, ...args } } as any);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/JS confirm dialog is open.*Inherit password\?/);
    expect(textOf(result)).toMatch(/chrome_handle_dialog/);
  });

  it('goes on when a person answered the dialog by hand after the session was gone', async () => {
    // Reported once, then the session ended: no close event comes for it.
    openDialogOn(DETACHED_TAB);
    cdp = () => ({ result: { type: 'number', value: 1 } });

    const result = await handleCallTool({
      name: 'chrome_javascript',
      args: { tabId: DETACHED_TAB, code: 'return 1' },
    } as any);

    expect(payloadOf(result)).toMatchObject({ success: true, result: '1' });
  });

  it('lets chrome_handle_dialog through, and the tab works again after it', async () => {
    openDialogOn(TAB);
    const answered = await handleCallTool({
      name: 'chrome_handle_dialog',
      args: { tabId: TAB, action: 'dismiss' },
    } as any);
    expect(payloadOf(answered)).toMatchObject({
      success: true,
      dialog: { type: 'confirm', message: 'Inherit password?' },
    });
    expect(sent).toContain('Page.handleJavaScriptDialog');

    cdp = () => ({ result: { type: 'number', value: 1 } });
    const after = await handleCallTool({
      name: 'chrome_javascript',
      args: { tabId: TAB, code: 'return 1' },
    } as any);
    expect(after.isError).toBe(false);
  });
});
