import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ViewerCaptureManager, parseJpegDimensions } from '@/entrypoints/background/viewer-capture';
import { clearHeldTabs, isHeldTab } from '@/entrypoints/background/held-tabs';
import { handleCallTool } from '@/entrypoints/background/tools';
import { cdpSessionManager } from '@/utils/cdp-session-manager';

function makeMinimalJpeg(width: number, height: number): string {
  // Minimal SOI + SOF0 header sufficient for JPEG dimension parsing.
  const bytes = Uint8Array.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // length = 11
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01, // 1 component
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

describe('parseJpegDimensions', () => {
  test('reads width and height from SOF0 JPEG bytes', () => {
    const b64 = makeMinimalJpeg(1024, 640);
    expect(parseJpegDimensions(b64)).toEqual({ width: 1024, height: 640 });
  });

  test('returns null on invalid or non-JPEG payloads', () => {
    expect(parseJpegDimensions('')).toBeNull();
    expect(parseJpegDimensions('not-jpeg')).toBeNull();
    expect(parseJpegDimensions(btoa('hello world 123456'))).toBeNull();
  });
});

describe('ViewerCaptureManager', () => {
  type EventListener = (source: chrome.debugger.Debuggee, method: string, params?: any) => void;
  type DetachListener = (source: chrome.debugger.Debuggee) => void;

  let debuggerEventListeners: EventListener[];
  let debuggerDetachListeners: DetachListener[];
  let tabRemovedListeners: Array<(tabId: number) => void>;
  let tabUpdatedListeners: Array<(tabId: number, change: any, tab: any) => void>;
  let tabActivatedListeners: Array<(info: { tabId: number; windowId: number }) => void>;

  let visibilityState: 'visible' | 'hidden';
  let sendCommandMock: ReturnType<typeof vi.fn>;
  let attachMock: ReturnType<typeof vi.fn>;
  let detachMock: ReturnType<typeof vi.fn>;
  let tabsUpdateMock: ReturnType<typeof vi.fn>;
  let tabsMoveMock: ReturnType<typeof vi.fn>;
  let windowsUpdateMock: ReturnType<typeof vi.fn>;

  let frames: any[];
  let metas: any[];
  let events: any[];
  let manager: ViewerCaptureManager;

  beforeEach(() => {
    vi.useFakeTimers();
    clearHeldTabs();
    visibilityState = 'visible';
    debuggerEventListeners = [];
    debuggerDetachListeners = [];
    tabRemovedListeners = [];
    tabUpdatedListeners = [];
    tabActivatedListeners = [];
    frames = [];
    metas = [];
    events = [];

    sendCommandMock = vi.fn(async (_target: any, method: string) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { v: visibilityState, dpr: 1 } } };
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: 1600,
            clientHeight: 1000,
            scale: 1,
          },
        };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makeMinimalJpeg(1280, 800) };
      }
      return {};
    });

    attachMock = vi.fn(async () => undefined);
    detachMock = vi.fn(async () => undefined);
    tabsUpdateMock = vi.fn(async () => ({}));
    tabsMoveMock = vi.fn(async () => ({}));
    windowsUpdateMock = vi.fn(async () => ({}));

    (globalThis as any).chrome = {
      runtime: {
        id: 'test-extension-id',
        sendMessage: vi.fn().mockResolvedValue(undefined),
      },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        },
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
      tabs: {
        get: vi.fn(async (tabId: number) => ({
          id: tabId,
          windowId: 10,
          active: visibilityState === 'visible',
          url: 'https://example.com/',
          title: 'Example',
        })),
        query: vi.fn(async () => [
          { id: 42, windowId: 10, active: true, url: 'https://example.com/' },
        ]),
        update: tabsUpdateMock,
        move: tabsMoveMock,
        onRemoved: {
          addListener: (fn: (tabId: number) => void) => tabRemovedListeners.push(fn),
          removeListener: (fn: (tabId: number) => void) => {
            tabRemovedListeners = tabRemovedListeners.filter((f) => f !== fn);
          },
        },
        onUpdated: {
          addListener: (fn: any) => tabUpdatedListeners.push(fn),
          removeListener: (fn: any) => {
            tabUpdatedListeners = tabUpdatedListeners.filter((f) => f !== fn);
          },
        },
        onActivated: {
          addListener: (fn: any) => tabActivatedListeners.push(fn),
          removeListener: (fn: any) => {
            tabActivatedListeners = tabActivatedListeners.filter((f) => f !== fn);
          },
        },
      },
      windows: {
        update: windowsUpdateMock,
      },
      debugger: {
        getTargets: vi.fn(async () => []),
        attach: attachMock,
        detach: detachMock,
        sendCommand: sendCommandMock,
        onEvent: {
          addListener: (fn: EventListener) => debuggerEventListeners.push(fn),
          removeListener: (fn: EventListener) => {
            debuggerEventListeners = debuggerEventListeners.filter((f) => f !== fn);
          },
        },
        onDetach: {
          addListener: (fn: DetachListener) => debuggerDetachListeners.push(fn),
          removeListener: (fn: DetachListener) => {
            debuggerDetachListeners = debuggerDetachListeners.filter((f) => f !== fn);
          },
        },
      },
    };

    manager = new ViewerCaptureManager({
      onFrame: (frame) => frames.push(frame),
      onMeta: (meta) => metas.push(meta),
      onEvent: (event) => events.push(event),
    });
  });

  afterEach(async () => {
    await manager.stopAll();
    manager.disposeListeners();
    clearHeldTabs();
    vi.useRealTimers();
  });

  function emitDebuggerEvent(tabId: number, method: string, params: any) {
    for (const fn of debuggerEventListeners) {
      fn({ tabId }, method, params);
    }
  }

  test('switches between screencast and screenshot polling without activating or moving any tab', async () => {
    const res = await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    expect(res).toEqual({ ok: true, url: 'https://example.com/', title: 'Example' });
    expect(attachMock).toHaveBeenCalledWith({ tabId: 42 }, '1.3');
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 42 }, 'Page.startScreencast', {
      format: 'jpeg',
      quality: 60,
      maxWidth: 1280,
      maxHeight: 800,
      everyNthFrame: 1,
    });

    // Screencast frame emits source: 'screencast'.
    const b64 = makeMinimalJpeg(800, 500);
    emitDebuggerEvent(42, 'Page.screencastFrame', {
      sessionId: 1,
      data: b64,
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      tabId: 42,
      source: 'screencast',
      width: 800,
      height: 500,
      viewport_width: 1280,
      viewport_height: 800,
    });

    // Hidden -> Page.captureScreenshot polling at 2 fps (500 ms).
    emitDebuggerEvent(42, 'Page.screencastVisibilityChanged', { visible: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({
      tabId: 42,
      source: 'screenshot',
      width: 1280,
      height: 800,
      viewport_width: 1600,
      viewport_height: 1000,
    });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 42 }, 'Page.captureScreenshot', {
      format: 'jpeg',
      quality: 60,
      clip: { x: 0, y: 0, width: 1600, height: 1000, scale: 0.8 },
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(frames).toHaveLength(3);

    // Held -> speeds up to 5 fps (200 ms) and enables focus emulation.
    await manager.setHeld(42, true);
    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 42 },
      'Emulation.setFocusEmulationEnabled',
      { enabled: true },
    );
    await vi.advanceTimersByTimeAsync(200);
    expect(frames.length).toBeGreaterThanOrEqual(4);

    // Back to visible -> stops screenshot polling and resumes screencast.
    emitDebuggerEvent(42, 'Page.screencastVisibilityChanged', { visible: true });
    const countBefore = frames.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(frames).toHaveLength(countBefore);

    expect(tabsUpdateMock).not.toHaveBeenCalled();
    expect(windowsUpdateMock).not.toHaveBeenCalled();
    expect(tabsMoveMock).not.toHaveBeenCalled();
  });

  test('starts in screenshot mode when initially hidden and enforces 10 fps screencast ack cap', async () => {
    visibilityState = 'hidden';
    await manager.start({ tabId: 55, maxWidth: 1280, maxHeight: 800, quality: 70 });
    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(1);
    expect(frames[0].source).toBe('screenshot');

    // Switch back to visible via screencastFrame at t = 0 -> immediate ack #1.
    emitDebuggerEvent(55, 'Page.screencastFrame', {
      sessionId: 10,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    const acks = () =>
      sendCommandMock.mock.calls.filter((call) => call[1] === 'Page.screencastFrameAck');
    expect(acks()).toHaveLength(1);
    expect(acks()[0][2]).toEqual({ sessionId: 10 });

    // Frame #2 at t = 10ms -> ack delayed until t = 100ms.
    await vi.advanceTimersByTimeAsync(10);
    emitDebuggerEvent(55, 'Page.screencastFrame', {
      sessionId: 11,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(acks()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(89);
    expect(acks()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(acks()).toHaveLength(2);
    expect(acks()[1][2]).toEqual({ sessionId: 11 });
  });

  test('maps mouse, wheel, key, and text inputs to exact CDP parameters', async () => {
    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });

    await manager.dispatchInput({
      tabId: 42,
      type: 'mouse',
      action: 'down',
      x: 420,
      y: 310,
      button: 'right',
      click_count: 2,
      modifiers: 8,
    });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 42 }, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: 420,
      y: 310,
      button: 'right',
      clickCount: 2,
      modifiers: 8,
    });

    await manager.dispatchInput({
      tabId: 42,
      type: 'wheel',
      x: 100,
      y: 200,
      delta_x: -15,
      delta_y: 120,
      modifiers: 2,
    });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 42 }, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: 100,
      y: 200,
      deltaX: -15,
      deltaY: 120,
      modifiers: 2,
    });

    await manager.dispatchInput({
      tabId: 42,
      type: 'key',
      action: 'down',
      key: 'Enter',
      code: 'Enter',
      text: '\r',
      key_code: 13,
      modifiers: 1,
    });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 42 }, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      text: '\r',
      unmodifiedText: '\r',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers: 1,
    });

    await manager.dispatchInput({
      tabId: 42,
      type: 'key',
      action: 'down',
      key: 'Escape',
      code: 'Escape',
      key_code: 27,
    });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 42 }, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
      modifiers: 0,
    });

    await manager.dispatchInput({ tabId: 42, type: 'text', text: '123456' });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 42 }, 'Input.insertText', {
      text: '123456',
    });
  });

  test('shares debugger session with other owners and detaches viewer tag only on stop', async () => {
    // Another owner (for example javascript tool) is also attached to tab 42.
    await cdpSessionManager.attach(42, 'tool');
    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    expect(attachMock).toHaveBeenCalledTimes(1);

    await manager.setHeld(42, true);
    expect(isHeldTab(42)).toBe(true);

    // Stopping viewer turns off focus emulation and decrements only the viewer owner refcount.
    await manager.stop(42);
    expect(isHeldTab(42)).toBe(false);
    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 42 },
      'Emulation.setFocusEmulationEnabled',
      { enabled: false },
    );
    expect(detachMock).not.toHaveBeenCalled();

    // Once the tool owner detaches, CDP detaches completely.
    await cdpSessionManager.detach(42, 'tool');
    expect(detachMock).toHaveBeenCalledWith({ tabId: 42 });
  });

  test('refuses tabless non-read-only tool calls on active held tab in handleCallTool', async () => {
    // Active tab 42 is held by a person; tabless acting call must be refused.
    const blocked = await handleCallTool({
      name: 'chrome_javascript',
      args: { code: '1 + 1' },
      heldTabs: [42],
      readOnly: false,
    });
    expect(blocked.isError).toBe(true);
    expect(JSON.parse((blocked.content[0] as any).text)).toEqual({
      error: {
        code: 'held_by_person',
        message: 'a person has control of this tab; retry later',
      },
    });

    // Read-only tool on the same held tab is not refused by held-tab gate.
    const readRes = await handleCallTool({
      name: 'chrome_read_page',
      args: { tabId: 42 },
      heldTabs: [42],
      readOnly: true,
    });
    expect((readRes.content?.[0] as any)?.text || '').not.toContain('held_by_person');
  });
});
