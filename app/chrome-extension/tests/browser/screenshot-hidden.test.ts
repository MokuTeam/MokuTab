import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stitched = vi.hoisted(() => ({
  parts: [] as Array<{ dataUrl: string; y: number }>,
  crop: null as { x: number } | null,
}));
// Stitching and cropping need a real canvas; what is captured, and how, does not.
vi.mock('@/utils/image-utils', () => ({
  createImageBitmapFromUrl: async () => ({ width: 800, height: 600 }),
  stitchImages: async (parts: Array<{ dataUrl: string; y: number }>) => {
    stitched.parts = parts;
    return {};
  },
  cropAndResizeImage: async (_dataUrl: string, rect: { x: number }) => {
    stitched.crop = rect;
    return {};
  },
  canvasToDataURL: async () => 'data:image/png;base64,Q0FOVkFT',
  compressImage: async (dataUrl: string) => ({ dataUrl, mimeType: 'image/jpeg' }),
}));

import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import { __resetAgentWindowForTest, openAgentTab } from '@/entrypoints/background/agent-tabs';
import {
  __resetAgentTabRegistryForTest,
  releaseAgentTabOwnership,
} from '@/entrypoints/background/agent-tab-registry';
import {
  clearDialog,
  handleDebuggerEvent,
} from '@/entrypoints/background/tools/browser/dialog-tracker';
import { screenshotTool } from '@/entrypoints/background/tools/browser/screenshot';
import { screenshotContextManager } from '@/utils/screenshot-context';

/** A capture never opens a window and never moves a tab: the agents window stays minimized. */

const chromeAny = globalThis.chrome as any;
const TAB = 902;
const never = () => new Promise<never>(() => undefined);

/** Answers of the page to Page.captureScreenshot, one per try; the last one repeats. */
let shots: Array<() => unknown>;
let taken: number;
/** The document in the tab; a navigation gives another one. */
let doc: string;
let asked: string[];
let onDetach: ReturnType<typeof vi.fn>;

const capture = (extra: Record<string, unknown> = {}) =>
  screenshotTool.execute({
    name: 's',
    tabId: TAB,
    savePng: false,
    storeBase64: true,
    ...extra,
  } as any);
const textOf = (result: any): string =>
  result.content.map((block: any) => block.text ?? '').join('\n');
const imageOf = (result: any) => result.content.find((block: any) => block.type === 'image');

beforeEach(async () => {
  stitched.parts = [];
  taken = 0;
  doc = 'DOC-1';
  chromeAny.webNavigation.getFrame = vi.fn(async () => ({ documentId: doc }));
  asked = [];
  shots = [() => ({ data: 'UE5H' })];
  onDetach = vi.fn();
  chromeAny.debugger.onDetach = { addListener: onDetach, removeListener: vi.fn() };
  chromeAny.debugger.getTargets = vi.fn().mockResolvedValue([]);
  chromeAny.debugger.attach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.detach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.sendCommand = vi.fn(async (_target: any, method: string) => {
    if (method === 'Page.getLayoutMetrics') {
      return { layoutViewport: { clientWidth: 800, clientHeight: 600 } };
    }
    if (method !== 'Page.captureScreenshot') return {};
    const shot = shots[Math.min(taken, shots.length - 1)];
    taken += 1;
    return shot();
  });
  chromeAny.scripting = { executeScript: vi.fn().mockResolvedValue([{ result: 1 }]) };
  chromeAny.storage.session = {
    get: vi.fn().mockResolvedValue({}),
    set: vi.fn().mockResolvedValue(undefined),
  };
  chromeAny.windows = {
    create: vi.fn().mockResolvedValue({ id: 900, state: 'minimized', tabs: [{ id: 901 }] }),
    get: vi.fn().mockResolvedValue({ id: 900, type: 'normal', state: 'minimized', tabs: [] }),
    getAll: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue({}),
  };
  chromeAny.tabs.create = vi.fn().mockResolvedValue({ id: TAB });
  chromeAny.tabs.update = vi.fn();
  chromeAny.tabs.captureVisibleTab = vi.fn();
  chromeAny.tabs.get = vi.fn(async (id: number) => ({
    id,
    windowId: 900,
    active: false,
    url: 'https://example.com/',
    status: 'complete',
  }));
  chromeAny.tabs.sendMessage = vi.fn(async (_tabId: number, message: any) => {
    asked.push(message.action);
    switch (message.action) {
      case TOOL_MESSAGE_TYPES.SCREENSHOT_GET_PAGE_DETAILS:
        return {
          totalWidth: 800,
          totalHeight: 1500,
          viewportWidth: 800,
          viewportHeight: 600,
          devicePixelRatio: 1,
          currentScrollX: 0,
          currentScrollY: 40,
        };
      case TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE:
        return { success: true, newScrollY: message.y };
      case TOOL_MESSAGE_TYPES.SCREENSHOT_GET_ELEMENT_DETAILS:
        return { rect: { x: 0, y: 0, width: 10, height: 10 }, devicePixelRatio: 1 };
      default:
        return { success: true };
    }
  });

  await openAgentTab({ url: 'https://example.com/' });
  chromeAny.windows.create.mockClear();
  chromeAny.windows.update.mockClear();
});

afterEach(() => {
  // Whatever happened, the tab stayed where it was and nothing came forward.
  expect(chromeAny.windows.create).not.toHaveBeenCalled();
  expect(chromeAny.windows.update).not.toHaveBeenCalled();
  expect(chromeAny.tabs.update).not.toHaveBeenCalledWith(TAB, { active: true });
  expect(chromeAny.tabs.captureVisibleTab).not.toHaveBeenCalled();
  vi.useRealTimers();
  clearDialog(TAB);
  __resetAgentWindowForTest();
  __resetAgentTabRegistryForTest();
});

describe('chrome_screenshot of a hidden tab', () => {
  it('captures the viewport in place', async () => {
    const result = await capture();
    expect(result.isError).toBe(false);
    expect(imageOf(result).data).toBe('UE5H');
  });

  it('captures a page that navigated away from the first try', async () => {
    vi.useFakeTimers();
    // Chrome drops the command with the old page: no answer, no error.
    shots = [never, () => ({ data: 'TkVX' })];

    const pending = capture();
    await vi.advanceTimersByTimeAsync(6_000);

    expect(imageOf(await pending).data).toBe('TkVX');
  });

  it('waits for a page that is busy for a while', async () => {
    vi.useFakeTimers();
    shots = [never, never, () => ({ data: 'TEFURQ==' })];

    const pending = capture();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(imageOf(await pending).data).toBe('TEFURQ==');
  });

  it('reports the page it captured when that navigated from the first try', async () => {
    vi.useFakeTimers();
    let url = 'https://example.com/login';
    const get = chromeAny.tabs.get;
    chromeAny.tabs.get = vi.fn(async (id: number) => ({ ...(await get(id)), url }));
    shots = [
      () => {
        url = 'https://app.example.org/home';
        return never();
      },
      () => ({ data: 'TkVX' }),
    ];

    const pending = capture();
    await vi.advanceTimersByTimeAsync(6_000);

    expect(textOf(await pending)).toContain('"url":"https://app.example.org/home"');
    // What chrome_computer checks its coordinates against.
    expect(screenshotContextManager.getContext(TAB)).toMatchObject({ hostname: 'app.example.org' });
  });

  it.each([
    ['full page', { fullPage: true }, 6],
    ['element', { selector: '#save' }, 3],
  ])('gives no %s picture made of two documents', async (_name, extra, lastPicture) => {
    vi.useFakeTimers();
    const picture = () => ({ data: 'T0xE' });
    shots = [
      ...Array.from({ length: lastPicture - 1 }, () => picture),
      () => {
        doc = 'DOC-2';
        return never();
      },
      () => ({ data: 'TkVX' }),
    ];

    const pending = capture(extra);
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;

    expect(taken).toBe(lastPicture);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/replaced by another one during the capture/);
  });

  it('stops a capture that would outlast the call, and leaves the page in order', async () => {
    vi.useFakeTimers();
    const answer = chromeAny.tabs.sendMessage;
    chromeAny.tabs.sendMessage = vi.fn(async (tabId: number, message: any) => {
      const reply = await answer(tabId, message);
      return 'totalHeight' in reply ? { ...reply, totalHeight: 12_000 } : reply;
    });
    shots = [() => new Promise((resolve) => setTimeout(() => resolve({ data: 'UE5H' }), 4_000))];

    let result: any;
    void capture({ fullPage: true }).then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(106_000);

    expect(textOf(result)).toMatch(/took more than 100 s and was stopped/);
    expect(asked.at(-1)).toBe(TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE);
    const before = taken;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(taken).toBe(before);
  });

  it('ends the call when the page stops answering in the middle of a capture', async () => {
    vi.useFakeTimers();
    const answer = chromeAny.tabs.sendMessage;
    chromeAny.tabs.sendMessage = vi.fn((tabId: number, message: any) =>
      asked.includes(TOOL_MESSAGE_TYPES.SCREENSHOT_GET_PAGE_DETAILS)
        ? never()
        : answer(tabId, message),
    );

    let result: any;
    void capture({ fullPage: true }).then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(106_000);

    expect(textOf(result)).toMatch(/took more than 100 s and was stopped/);
  });

  it('gives an error, within the time the bridge has, when the page never answers', async () => {
    vi.useFakeTimers();
    shots = [never];

    const pending = capture();
    await vi.advanceTimersByTimeAsync(65_000);

    const result = await pending;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/could not be captured there/);
  });

  it('keeps to that time when the page answers the first command late', async () => {
    vi.useFakeTimers();
    shots = [never];
    const send = chromeAny.debugger.sendCommand;
    chromeAny.debugger.sendCommand = vi.fn(async (target: any, method: string) => {
      if (method === 'Page.getLayoutMetrics') await new Promise((r) => setTimeout(r, 4_000));
      return send(target, method);
    });

    let done = false;
    const pending = capture().finally(() => (done = true));
    await vi.advanceTimersByTimeAsync(65_000);

    expect(done).toBe(true);
    expect((await pending).isError).toBe(true);
  });

  it('stops trying when a dialog opens', async () => {
    vi.useFakeTimers();
    shots = [
      () => {
        handleDebuggerEvent({ tabId: TAB }, 'Page.javascriptDialogOpening', {
          type: 'alert',
          message: 'Hi',
        });
        return never();
      },
    ];

    const pending = capture();
    await vi.advanceTimersByTimeAsync(100);
    expect(textOf(await pending)).toMatch(/JS alert dialog is open/);
    // Answered soon: still no more tries.
    handleDebuggerEvent({ tabId: TAB }, 'Page.javascriptDialogClosed', {});
    await vi.advanceTimersByTimeAsync(65_000);
    expect(taken).toBe(1);
  });

  it('captures the full page in place, part by part, and puts the page back', async () => {
    const result = await capture({ fullPage: true });

    expect(result.isError).toBe(false);
    expect(stitched.parts.map((part) => part.y)).toEqual([0, 600, 900]);
    expect(stitched.parts[0].dataUrl).toBe('data:image/png;base64,UE5H');
    expect(asked.at(-1)).toBe(TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE);
  });

  it.each([
    ['viewport', {}],
    ['full page', { fullPage: true }],
  ])('loads a discarded page again, in place, before a %s capture', async (_name, extra) => {
    let page: 'discarded' | 'loading' | 'complete' = 'discarded';
    const get = chromeAny.tabs.get;
    chromeAny.tabs.get = vi.fn(async (id: number) => {
      const status = page === 'discarded' ? 'unloaded' : page;
      if (page === 'loading') page = 'complete';
      return { ...(await get(id)), discarded: status === 'unloaded', status };
    });
    chromeAny.tabs.reload = vi.fn(async () => {
      page = 'loading';
    });
    shots = [
      () => {
        if (page !== 'complete') throw new Error('No page to capture');
        return { data: 'UE5H' };
      },
    ];

    const result = await capture(extra);

    expect(result.isError).toBe(false);
    expect(chromeAny.tabs.reload).toHaveBeenCalledTimes(1);
    expect(chromeAny.tabs.reload).toHaveBeenCalledWith(TAB);
  });

  it.each([
    ['viewport', {}],
    ['full page', { fullPage: true }],
  ])('does not load a sleeping page of the person for a %s capture', async (_name, extra) => {
    releaseAgentTabOwnership(TAB);
    const get = chromeAny.tabs.get;
    chromeAny.tabs.get = vi.fn(async (id: number) => ({ ...(await get(id)), discarded: true }));
    chromeAny.tabs.reload = vi.fn();
    chromeAny.debugger.attach.mockClear();

    const result = await capture(extra);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/asleep.*nothing was done/);
    expect(chromeAny.tabs.reload).not.toHaveBeenCalled();
    expect(chromeAny.debugger.attach).not.toHaveBeenCalled();
  });

  /** The person presses Cancel on Chrome's debugging bar: the command in flight fails. */
  const pressCancel = () => {
    for (const [listener] of onDetach.mock.calls) listener({ tabId: TAB }, 'canceled_by_user');
    throw new Error('Detached while handling command.');
  };

  it.each([
    ['viewport', {}, 1],
    ['full page', { fullPage: true }, 3],
    ['element', { selector: '#save' }, 2],
  ])('stops a %s capture when the person presses Cancel', async (_name, extra, picture) => {
    releaseAgentTabOwnership(TAB);
    shots = [...Array.from({ length: picture - 1 }, () => () => ({ data: 'UE5H' })), pressCancel];

    const result = await capture(extra);

    expect(textOf(result)).toMatch(/pressed Cancel/);
    expect(taken).toBe(picture);
  });

  it('does not touch a frozen tab again after Cancel', async () => {
    releaseAgentTabOwnership(TAB);
    const get = chromeAny.tabs.get;
    chromeAny.tabs.get = vi.fn(async (id: number) => ({ ...(await get(id)), frozen: true }));
    shots = [pressCancel];

    await capture();

    const states = chromeAny.debugger.sendCommand.mock.calls
      .filter(([, method]: any[]) => method === 'Page.setWebLifecycleState')
      .map(([, , params]: any[]) => params.state);
    expect(states).toEqual(['active']);
  });

  it.each([
    ["a person's", 'stops', () => releaseAgentTabOwnership(TAB), true],
    ["an agent's", 'goes on', () => undefined, false],
  ])(
    'when %s tab is opened during a full-page capture, it %s',
    async (_who, _does, give, stops) => {
      give();
      let opened = false;
      const get = chromeAny.tabs.get;
      chromeAny.tabs.get = vi.fn(async (id: number) => ({ ...(await get(id)), active: opened }));
      chromeAny.windows.get = vi.fn().mockResolvedValue({ id: 900, state: 'normal' });
      shots = [
        () => ({ data: 'UE5H' }),
        () => {
          opened = true;
          return { data: 'UE5H' };
        },
        () => ({ data: 'UE5H' }),
      ];

      const result = await capture({ fullPage: true });

      expect(result.isError).toBe(stops);
      if (stops) expect(textOf(result)).toMatch(/opened tab 902 during the capture/);
      expect(asked.includes(TOOL_MESSAGE_TYPES.SCREENSHOT_SCROLL_PAGE)).toBe(!stops);
      expect(asked.at(-1)).toBe(TOOL_MESSAGE_TYPES.SCREENSHOT_RESET_PAGE_AFTER_CAPTURE);
    },
  );

  it.each([
    ["an agent's", 'and leaves it awake', () => undefined, false],
    ["a person's", 'and lets it sleep on', () => releaseAgentTabOwnership(TAB), true],
  ])('wakes %s frozen page for the capture, %s', async (_whose, _then, give, frozenAfter) => {
    give();
    let frozen = true;
    const get = chromeAny.tabs.get;
    chromeAny.tabs.get = vi.fn(async (id: number) => ({ ...(await get(id)), frozen }));
    const send = chromeAny.debugger.sendCommand;
    chromeAny.debugger.sendCommand = vi.fn(async (target: any, method: string, params: any) => {
      if (method === 'Page.setWebLifecycleState') frozen = params.state === 'frozen';
      return send(target, method);
    });
    // A frozen page runs no script: its helper would never answer.
    const answer = chromeAny.tabs.sendMessage;
    chromeAny.tabs.sendMessage = vi.fn((...args: any[]) => (frozen ? never() : answer(...args)));

    expect((await capture({ fullPage: true })).isError).toBe(false);
    expect(frozen).toBe(frozenAfter);
  });

  it('captures an element in place, where it is after the page drew a frame', async () => {
    // The layout moves with the first frame that shows the element.
    const answer = chromeAny.tabs.sendMessage;
    let measured = 0;
    chromeAny.tabs.sendMessage = vi.fn(async (tabId: number, message: any) => {
      const reply = await answer(tabId, message);
      if (message.action !== TOOL_MESSAGE_TYPES.SCREENSHOT_GET_ELEMENT_DETAILS) return reply;
      measured += 1;
      return { ...reply, rect: { ...reply.rect, x: measured === 1 ? 300 : 280 } };
    });

    const result = await capture({ selector: '#save' });

    expect(result.isError).toBe(false);
    expect(stitched.crop).toMatchObject({ x: 280 });
  });
});
