import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import {
  MAX_VIEWER_BUFFERED_BYTES,
  MIN_SCREENCAST_FRAME_INTERVAL_MS,
  PROBE_SCREENCAST_WAIT_MS,
  SCREENCAST_STALL_PROBE_MS,
  STALL_PROBE_BACKOFF_MS,
  ViewerCaptureManager,
  parseJpegDimensions,
  pushViewerMessage,
} from '@/entrypoints/background/viewer-capture';
import { clearHeldTabs, isHeldTab, markTabHeld } from '@/entrypoints/background/held-tabs';
import { OWNER_TABS_KEY } from '@/entrypoints/background/owner-tabs';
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
        get: vi.fn(async (windowId: number) => ({ id: windowId, state: 'normal' })),
        create: vi.fn(async () => ({ id: 999 })),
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
    visibilityState = 'hidden';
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

    // Back to visible via the tab itself -> stops screenshot polling and resumes screencast.
    visibilityState = 'visible';
    for (const fn of tabActivatedListeners) {
      fn({ tabId: 42, windowId: 10 });
    }
    await vi.advanceTimersByTimeAsync(0);
    const countBefore = frames.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(frames).toHaveLength(countBefore);

    expect(tabsUpdateMock).not.toHaveBeenCalled();
    expect(windowsUpdateMock).not.toHaveBeenCalled();
    expect(tabsMoveMock).not.toHaveBeenCalled();
  });

  test('forwards no frame that a screenshot asked for while the viewer starts', async () => {
    const frame = (size: number) => ({
      sessionId: 1,
      data: makeMinimalJpeg(size, size),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    await cdpSessionManager.attach(42, 'screenshot');
    await cdpSessionManager.startScreencast(42, 'screenshot');
    const answer = sendCommandMock.getMockImplementation()!;
    sendCommandMock.mockImplementation(async (target: any, method: string) => {
      if (method === 'Runtime.evaluate') {
        emitDebuggerEvent(42, 'Page.screencastFrame', frame(16));
      }
      return answer(target, method);
    });

    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    expect(frames).toEqual([]);

    emitDebuggerEvent(42, 'Page.screencastFrame', frame(800));
    expect(frames).toMatchObject([{ width: 800, height: 800 }]);
    await cdpSessionManager.stopScreencast(42, 'screenshot');
    await cdpSessionManager.detach(42, 'screenshot');
  });

  test('starts in screenshot mode when initially hidden and enforces 10 fps screencast ack cap', async () => {
    visibilityState = 'hidden';
    await manager.start({ tabId: 55, maxWidth: 1280, maxHeight: 800, quality: 70 });
    expect(sendCommandMock).not.toHaveBeenCalledWith(
      { tabId: 55 },
      'Page.startScreencast',
      expect.any(Object),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(1);
    expect(frames[0].source).toBe('screenshot');

    // Switch back to visible via tab activation -> starts screencast.
    visibilityState = 'visible';
    for (const fn of tabActivatedListeners) {
      fn({ tabId: 55, windowId: 10 });
    }
    await vi.advanceTimersByTimeAsync(0);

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
      buttons: 2,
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

  test('drains all queued screencast acks together after 100 ms cap', async () => {
    await manager.start({ tabId: 55, maxWidth: 1280, maxHeight: 800, quality: 60 });
    const acks = () =>
      sendCommandMock.mock.calls.filter((call) => call[1] === 'Page.screencastFrameAck');

    // Frame #1 at t = 0 ms acks immediately.
    emitDebuggerEvent(55, 'Page.screencastFrame', {
      sessionId: 20,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(acks()).toHaveLength(1);
    expect(acks()[0][2]).toEqual({ sessionId: 20 });

    // Frames #2 and #3 inside the 100 ms window are both queued and drained together.
    await vi.advanceTimersByTimeAsync(15);
    emitDebuggerEvent(55, 'Page.screencastFrame', {
      sessionId: 21,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    await vi.advanceTimersByTimeAsync(15);
    emitDebuggerEvent(55, 'Page.screencastFrame', {
      sessionId: 22,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(acks()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(70);
    expect(acks().map((call) => call[2])).toEqual([
      { sessionId: 20 },
      { sessionId: 21 },
      { sessionId: 22 },
    ]);

    // Subsequent frame at t = 200 ms continues flowing immediately.
    await vi.advanceTimersByTimeAsync(100);
    emitDebuggerEvent(55, 'Page.screencastFrame', {
      sessionId: 23,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(acks()).toHaveLength(4);
    expect(acks()[3][2]).toEqual({ sessionId: 23 });
  });

  test('serializes concurrent start and stop calls per tab across tabs.get and debugger.attach', async () => {
    let releaseGet!: () => void;
    let markGetEntered!: () => void;
    const getEntered = new Promise<void>((resolve) => {
      markGetEntered = resolve;
    });
    const baseTabsGet = (chrome.tabs.get as any).getMockImplementation();
    (chrome.tabs.get as any).mockImplementationOnce(async (tabId: number) => {
      markGetEntered();
      await new Promise<void>((resolve) => {
        releaseGet = resolve;
      });
      return baseTabsGet(tabId);
    });

    // Gate before captures.set: two concurrent start() calls must serialize rather than attaching twice.
    const p1 = manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    await getEntered;
    const p2 = manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    expect(chrome.tabs.get).toHaveBeenCalledTimes(1);
    releaseGet();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(attachMock).toHaveBeenCalledTimes(1);

    // A single stop() detaches CDP because only one viewer owner attach happened.
    await manager.stop(42);
    expect(detachMock).toHaveBeenCalledTimes(1);

    // Gate debugger.attach before captures.set and call stop() while attach is still in flight.
    let releaseAttach!: () => void;
    let markAttachEntered!: () => void;
    const attachEntered = new Promise<void>((resolve) => {
      markAttachEntered = resolve;
    });
    attachMock.mockImplementationOnce(async () => {
      markAttachEntered();
      await new Promise<void>((resolve) => {
        releaseAttach = resolve;
      });
    });

    const s1 = manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    await attachEntered;
    const stopPromise = manager.stop(42);
    releaseAttach();
    await Promise.all([s1, stopPromise]);
    expect(manager.hasCapture(42)).toBe(false);
    expect(detachMock).toHaveBeenCalledTimes(2);
  });

  test('cancels queued screencast ack when stop runs before 100 ms flush', async () => {
    await manager.start({ tabId: 55, maxWidth: 1280, maxHeight: 800, quality: 60 });
    const acks = () =>
      sendCommandMock.mock.calls.filter((call) => call[1] === 'Page.screencastFrameAck');

    // Frame #1 at t = 0 ms acks immediately.
    emitDebuggerEvent(55, 'Page.screencastFrame', {
      sessionId: 40,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(acks()).toHaveLength(1);

    // Frame #2 at t = 10 ms waits on ackTimer; stop() at t = 20 ms clears pending acks.
    await vi.advanceTimersByTimeAsync(10);
    emitDebuggerEvent(55, 'Page.screencastFrame', {
      sessionId: 41,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(acks()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10);
    await manager.stop(55);

    await vi.advanceTimersByTimeAsync(200);
    expect(acks().map((call) => call[2])).toEqual([{ sessionId: 40 }]);
  });

  test('stops hidden-tab feedback loop when Page.captureScreenshot flashes visible screencast events', async () => {
    visibilityState = 'hidden';
    const baseImpl = sendCommandMock.getMockImplementation()!;
    let screenshotCalls = 0;
    let fakeSession = 100;
    sendCommandMock.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Page.captureScreenshot') {
        screenshotCalls += 1;
        // Reproduce live Chrome behavior: hidden Page.captureScreenshot briefly reports visible.
        emitDebuggerEvent(42, 'Page.screencastVisibilityChanged', { visible: true });
        emitDebuggerEvent(42, 'Page.screencastFrame', {
          sessionId: fakeSession++,
          data: makeMinimalJpeg(640, 400),
          metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
        });
        emitDebuggerEvent(42, 'Page.screencastVisibilityChanged', { visible: false });
        return { data: makeMinimalJpeg(1280, 800) };
      }
      return baseImpl(target, method, params);
    });

    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    expect(sendCommandMock.mock.calls.filter((c) => c[1] === 'Page.startScreencast')).toHaveLength(
      0,
    );

    // 10 s watching -> only screenshot frames (~20-21 at 2 fps), zero screencast frames or restarts.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(frames.every((f) => f.source === 'screenshot')).toBe(true);
    expect(frames.length).toBeGreaterThanOrEqual(15);
    expect(frames.length).toBeLessThanOrEqual(25);
    expect(screenshotCalls).toBeLessThanOrEqual(30);
    expect(sendCommandMock.mock.calls.filter((c) => c[1] === 'Page.startScreencast')).toHaveLength(
      0,
    );

    // 2 s while held -> 5 fps (~10 frames), still screenshot only.
    const countBeforeHeld = frames.length;
    await manager.setHeld(42, true);
    await vi.advanceTimersByTimeAsync(2000);
    const heldDelta = frames.length - countBeforeHeld;
    expect(heldDelta).toBeGreaterThanOrEqual(9);
    expect(heldDelta).toBeLessThanOrEqual(11);
    expect(frames.every((f) => f.source === 'screenshot')).toBe(true);

    // Activate tab -> switches to screencast within 1 s without moving or focusing anything.
    visibilityState = 'visible';
    for (const fn of tabActivatedListeners) {
      fn({ tabId: 42, windowId: 10 });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(sendCommandMock.mock.calls.filter((c) => c[1] === 'Page.startScreencast')).toHaveLength(
      1,
    );
    expect(tabsUpdateMock).not.toHaveBeenCalled();
    expect(windowsUpdateMock).not.toHaveBeenCalled();
    expect(tabsMoveMock).not.toHaveBeenCalled();
  });

  test('caps screencast forwarding to 10 fps while acking every frame and keeping the newest', async () => {
    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    const acks = () =>
      sendCommandMock.mock.calls.filter((call) => call[1] === 'Page.screencastFrameAck');

    // Simulate a 60 Hz requestAnimationFrame stream (~every 16 ms) for 10 s.
    let sessionId = 1;
    let totalEmitted = 0;
    for (let t = 0; t < 10_000; t += 16) {
      const w = 400 + (totalEmitted % 400);
      emitDebuggerEvent(42, 'Page.screencastFrame', {
        sessionId: sessionId++,
        data: makeMinimalJpeg(w, 300),
        metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
      });
      totalEmitted += 1;
      await vi.advanceTimersByTimeAsync(16);
    }
    await vi.advanceTimersByTimeAsync(MIN_SCREENCAST_FRAME_INTERVAL_MS);

    expect(acks()).toHaveLength(totalEmitted);
    expect(frames.length).toBeGreaterThanOrEqual(90);
    expect(frames.length).toBeLessThanOrEqual(105);
    const expectedLastWidth = 400 + ((totalEmitted - 1) % 400);
    expect(frames.at(-1)?.width).toBe(expectedLastWidth);
  });

  test('backs off idle stall probe across 30 s when screenshot triggers screencast, then resets on real change', async () => {
    const heartbeats: any[] = [];
    const staticFrames: any[] = [];
    const heartbeatTimes: number[] = [];
    const baseImpl = sendCommandMock.getMockImplementation()!;
    let shotSeq = 100;
    sendCommandMock.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Page.captureScreenshot') {
        setTimeout(() => {
          emitDebuggerEvent(42, 'Page.screencastFrame', {
            sessionId: shotSeq++,
            data: makeMinimalJpeg(640, 400),
            metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
          });
        }, 30);
        return { data: makeMinimalJpeg(1280, 800) };
      }
      return baseImpl(target, method, params);
    });
    const localMgr = new ViewerCaptureManager({
      onFrame: (f) => staticFrames.push(f),
      onMeta: () => {},
      onEvent: () => {},
      onHeartbeat: (hb) => {
        heartbeats.push(hb);
        heartbeatTimes.push(Date.now());
      },
    });

    await localMgr.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    emitDebuggerEvent(42, 'Page.screencastFrame', {
      sessionId: 50,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(staticFrames).toHaveLength(1);
    const startTime = Date.now();

    sendCommandMock.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);

    // Static page across 30 s: <= 4 frames (only the initial 1), 0 restarts, backoff up to 6 s (< 10 s).
    expect(staticFrames).toHaveLength(1);
    expect(sendCommandMock.mock.calls.filter((c) => c[1] === 'Page.stopScreencast')).toHaveLength(
      0,
    );
    expect(heartbeats.length).toBeGreaterThanOrEqual(5);
    expect(heartbeatTimes[0] - startTime).toBeGreaterThanOrEqual(STALL_PROBE_BACKOFF_MS[0]);
    expect(heartbeatTimes[1] - heartbeatTimes[0]).toBeGreaterThanOrEqual(STALL_PROBE_BACKOFF_MS[1]);
    expect(heartbeatTimes[2] - heartbeatTimes[1]).toBeGreaterThanOrEqual(STALL_PROBE_BACKOFF_MS[2]);
    for (let i = 1; i < heartbeatTimes.length; i++) {
      expect(heartbeatTimes[i] - heartbeatTimes[i - 1]).toBeLessThan(9000);
    }

    // Real page change arrives immediately (< 200 ms) and resets backoff to 1.5 s.
    const framesBefore = staticFrames.length;
    emitDebuggerEvent(42, 'Page.screencastFrame', {
      sessionId: 200,
      data: makeMinimalJpeg(700, 450),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(staticFrames).toHaveLength(framesBefore + 1);
    const hbCountBefore = heartbeats.length;
    await vi.advanceTimersByTimeAsync(STALL_PROBE_BACKOFF_MS[0] + 100);
    expect(heartbeats.length).toBe(hbCountBefore + 1);

    await localMgr.stopAll();
  });

  test('forwards screenshot and restarts wedged screencast when no screencast frame follows probe', async () => {
    const heartbeats: any[] = [];
    const wedgedFrames: any[] = [];
    const baseImpl = sendCommandMock.getMockImplementation()!;
    sendCommandMock.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Page.captureScreenshot') {
        return { data: makeMinimalJpeg(900, 600) };
      }
      return baseImpl(target, method, params);
    });
    const localMgr = new ViewerCaptureManager({
      onFrame: (f) => wedgedFrames.push(f),
      onMeta: () => {},
      onEvent: () => {},
      onHeartbeat: (hb) => heartbeats.push(hb),
    });

    await localMgr.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    emitDebuggerEvent(42, 'Page.screencastFrame', {
      sessionId: 51,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(wedgedFrames).toHaveLength(1);

    sendCommandMock.mockClear();
    await vi.advanceTimersByTimeAsync(SCREENCAST_STALL_PROBE_MS + PROBE_SCREENCAST_WAIT_MS);
    expect(heartbeats).toEqual([]);
    expect(wedgedFrames).toHaveLength(2);
    expect(wedgedFrames[1]).toMatchObject({ width: 900, height: 600, source: 'screenshot' });
    expect(sendCommandMock.mock.calls.filter((c) => c[1] === 'Page.stopScreencast')).toHaveLength(
      1,
    );
    expect(sendCommandMock.mock.calls.filter((c) => c[1] === 'Page.startScreencast')).toHaveLength(
      1,
    );

    await localMgr.stopAll();
  });

  test('sends no heartbeat when visible stall probe screenshot fails so not_painting fires', async () => {
    const heartbeats: any[] = [];
    const stuckFrames: any[] = [];
    const baseImpl = sendCommandMock.getMockImplementation()!;
    sendCommandMock.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Page.captureScreenshot') {
        throw new Error('screenshot failed');
      }
      return baseImpl(target, method, params);
    });
    const localMgr = new ViewerCaptureManager({
      onFrame: (f) => stuckFrames.push(f),
      onMeta: () => {},
      onEvent: () => {},
      onHeartbeat: (hb) => heartbeats.push(hb),
    });

    await localMgr.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    emitDebuggerEvent(42, 'Page.screencastFrame', {
      sessionId: 53,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });

    await vi.advanceTimersByTimeAsync(SCREENCAST_STALL_PROBE_MS * 4);
    expect(heartbeats).toEqual([]);
    expect(stuckFrames).toHaveLength(1);
    await localMgr.stopAll();
  });

  test('stop during an in-flight stall probe or wait sends nothing and leaves no active capture', async () => {
    const heartbeats: any[] = [];
    const probeFrames: any[] = [];
    const localMgr = new ViewerCaptureManager({
      onFrame: (f) => probeFrames.push(f),
      onMeta: () => {},
      onEvent: () => {},
      onHeartbeat: (hb) => heartbeats.push(hb),
    });

    await localMgr.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    emitDebuggerEvent(42, 'Page.screencastFrame', {
      sessionId: 54,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(probeFrames).toHaveLength(1);

    const startsBefore = sendCommandMock.mock.calls.filter(
      (c) => c[1] === 'Page.startScreencast',
    ).length;
    await vi.advanceTimersByTimeAsync(SCREENCAST_STALL_PROBE_MS);
    await vi.advanceTimersByTimeAsync(100);
    await localMgr.stop(42);
    await vi.advanceTimersByTimeAsync(PROBE_SCREENCAST_WAIT_MS);

    expect(localMgr.hasCapture(42)).toBe(false);
    expect(heartbeats).toEqual([]);
    expect(probeFrames).toHaveLength(1);
    expect(sendCommandMock.mock.calls.filter((c) => c[1] === 'Page.startScreencast')).toHaveLength(
      startsBefore,
    );
  });

  test('includes fitted width and height in start result when initial viewport size is known', async () => {
    const baseImpl = sendCommandMock.getMockImplementation()!;
    sendCommandMock.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { v: 'visible', dpr: 1, w: 1600, h: 1000 } } };
      }
      return baseImpl(target, method, params);
    });

    const res = await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    expect(res).toEqual({
      ok: true,
      url: 'https://example.com/',
      title: 'Example',
      width: 1280,
      height: 800,
    });
  });

  test('applies deferred setHeld once in-flight start finishes', async () => {
    let releaseStart!: () => void;
    const baseImpl = sendCommandMock.getMockImplementation()!;
    sendCommandMock.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Page.startScreencast') {
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
        return {};
      }
      return baseImpl(target, method, params);
    });

    const startPromise = manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    await vi.waitFor(() => {
      expect(releaseStart).toBeDefined();
    });
    const heldPromise = manager.setHeld(42, true);
    releaseStart();
    await Promise.all([startPromise, heldPromise]);

    expect(isHeldTab(42)).toBe(true);
    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 42 },
      'Emulation.setFocusEmulationEnabled',
      { enabled: true },
    );
  });

  test('prevents and clears stale held state across no-capture, stop, failed start, and empty heldTabs', async () => {
    // No active capture: setHeld(true) is ignored.
    await manager.setHeld(99, true);
    expect(isHeldTab(99)).toBe(false);

    // Failed start clears any pending held mark.
    attachMock.mockRejectedValueOnce(new Error('debugger failed'));
    const startFail = manager.start({ tabId: 88, maxWidth: 1280, maxHeight: 800, quality: 60 });
    const heldDuringFail = manager.setHeld(88, true);
    await Promise.all([startFail, heldDuringFail]);
    expect(isHeldTab(88)).toBe(false);

    // stop() clears held state eagerly.
    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    await manager.setHeld(42, true);
    expect(isHeldTab(42)).toBe(true);
    await manager.stop(42);
    expect(isHeldTab(42)).toBe(false);

    // An empty heldTabs list on handleCallTool clears stale held tabs.
    markTabHeld(77, true);
    expect(isHeldTab(77)).toBe(true);
    await handleCallTool({
      name: 'chrome_read_page',
      args: { tabId: 77 },
      heldTabs: [],
      readOnly: true,
    });
    expect(isHeldTab(77)).toBe(false);
  });

  test('ignores screencast events while polling and falls back to screenshot via silent stall probe', async () => {
    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });

    // Tab becomes hidden via visibility event -> stops screencast and switches to polling.
    visibilityState = 'hidden';
    emitDebuggerEvent(42, 'Page.screencastVisibilityChanged', { visible: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(frames.some((f) => f.source === 'screenshot')).toBe(true);

    // Stray screencast frame and visible event in polling mode are acked but ignored.
    emitDebuggerEvent(42, 'Page.screencastVisibilityChanged', { visible: true });
    emitDebuggerEvent(42, 'Page.screencastFrame', {
      sessionId: 30,
      data: makeMinimalJpeg(640, 400),
      metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1, offsetTop: 0 },
    });
    expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 42 }, 'Page.screencastFrameAck', {
      sessionId: 30,
    });
    expect(frames.some((f) => f.source === 'screencast')).toBe(false);

    // Return to visible via tab activation, then hide silently without tab events.
    visibilityState = 'visible';
    for (const fn of tabActivatedListeners) {
      fn({ tabId: 42, windowId: 10 });
    }
    await vi.advanceTimersByTimeAsync(0);

    visibilityState = 'hidden';
    sendCommandMock.mockClear();
    frames.length = 0;
    await vi.advanceTimersByTimeAsync(SCREENCAST_STALL_PROBE_MS);
    await vi.advanceTimersByTimeAsync(10);
    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 42 },
      'Runtime.evaluate',
      expect.any(Object),
    );
    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 42 },
      'Page.captureScreenshot',
      expect.any(Object),
    );
    expect(frames.some((f) => f.source === 'screenshot')).toBe(true);
  });

  test('tracks pressed mouse buttons bitmask across drag and multi-button release', async () => {
    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    sendCommandMock.mockClear();

    await manager.dispatchInput({
      tabId: 42,
      type: 'mouse',
      action: 'down',
      x: 10,
      y: 20,
      button: 'left',
    });
    await manager.dispatchInput({
      tabId: 42,
      type: 'mouse',
      action: 'move',
      x: 50,
      y: 60,
    });
    await manager.dispatchInput({
      tabId: 42,
      type: 'mouse',
      action: 'down',
      x: 50,
      y: 60,
      button: 'right',
    });
    await manager.dispatchInput({
      tabId: 42,
      type: 'mouse',
      action: 'up',
      x: 50,
      y: 60,
      button: 'left',
    });
    await manager.dispatchInput({
      tabId: 42,
      type: 'mouse',
      action: 'up',
      x: 50,
      y: 60,
      button: 'right',
    });

    const mouseCalls = sendCommandMock.mock.calls
      .filter((call) => call[1] === 'Input.dispatchMouseEvent')
      .map((call) => ({ type: call[2].type, button: call[2].button, buttons: call[2].buttons }));
    expect(mouseCalls).toEqual([
      { type: 'mousePressed', button: 'left', buttons: 1 },
      { type: 'mouseMoved', button: 'none', buttons: 1 },
      { type: 'mousePressed', button: 'right', buttons: 3 },
      { type: 'mouseReleased', button: 'left', buttons: 2 },
      { type: 'mouseReleased', button: 'right', buttons: 0 },
    ]);
  });

  test('scales screenshot clip by dpr to fit maxWidth and maxHeight', async () => {
    visibilityState = 'hidden';
    const baseImpl = sendCommandMock.getMockImplementation()!;
    sendCommandMock.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { v: 'hidden', dpr: 2 } } };
      }
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: 1000,
            clientHeight: 800,
            scale: 1,
          },
        };
      }
      return baseImpl(target, method, params);
    });

    await manager.start({ tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 });
    await vi.advanceTimersByTimeAsync(0);
    const shotCall = sendCommandMock.mock.calls.find(
      (call) => call[1] === 'Page.captureScreenshot',
    );
    expect(shotCall?.[2]?.clip).toEqual({
      x: 0,
      y: 0,
      width: 1000,
      height: 800,
      scale: 0.5,
    });
  });

  test('pushViewerMessage drops frames over bufferedAmount limit while keeping control messages', () => {
    const sent: string[] = [];
    const socket = {
      readyState: 1,
      bufferedAmount: MAX_VIEWER_BUFFERED_BYTES + 1,
      send: (data: string) => sent.push(data),
    };

    expect(
      pushViewerMessage(socket, NativeMessageType.VIEWER_FRAME, {
        tabId: 42,
        data: 'abc',
      }),
    ).toBe(false);
    expect(sent).toHaveLength(0);

    expect(
      pushViewerMessage(socket, NativeMessageType.VIEWER_META, {
        tabId: 42,
        held: false,
      }),
    ).toBe(true);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0])).toEqual({
      type: NativeMessageType.VIEWER_META,
      payload: { tabId: 42, held: false },
    });
  });

  test('refuses chrome_owner_tabs close and note on a held tab while allowing list', async () => {
    vi.useRealTimers();
    (chrome.storage.local.get as any).mockImplementation(async (key: string) => {
      if (key === OWNER_TABS_KEY) {
        return {
          [OWNER_TABS_KEY]: {
            default: {
              windowId: 10,
              tabs: { '42': { url: 'https://example.com/page' } },
            },
          },
        };
      }
      return {};
    });

    const closeBlocked = await handleCallTool({
      name: 'chrome_owner_tabs',
      args: { action: 'close', set: 'default' },
      heldTabs: [42],
      readOnly: false,
    });
    expect(closeBlocked.isError).toBe(true);
    expect(JSON.parse((closeBlocked.content[0] as any).text).error.code).toBe('held_by_person');

    const noteBlocked = await handleCallTool({
      name: 'chrome_owner_tabs',
      args: { action: 'note', set: 'default', tab_id: 42, note: 'hi' },
      heldTabs: [42],
      readOnly: false,
    });
    expect(noteBlocked.isError).toBe(true);
    expect(JSON.parse((noteBlocked.content[0] as any).text).error.code).toBe('held_by_person');

    const listAllowed = await handleCallTool({
      name: 'chrome_owner_tabs',
      args: { action: 'list' },
      heldTabs: [42],
      readOnly: true,
    });
    expect((listAllowed.content?.[0] as any)?.text || '').not.toContain('held_by_person');
  });

  test('re-checks held_by_person inside the per-tab execution queue', async () => {
    vi.useRealTimers();
    clearHeldTabs();
    let releaseSlowTool!: () => void;
    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    const baseImpl = sendCommandMock.getMockImplementation()!;
    sendCommandMock.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Runtime.evaluate') {
        markSlowStarted();
        await new Promise<void>((resolve) => {
          releaseSlowTool = resolve;
        });
        return { result: { value: 'ok' } };
      }
      return baseImpl(target, method, params);
    });

    const firstCall = handleCallTool({
      name: 'chrome_javascript',
      args: { tabId: 42, code: '1' },
      heldTabs: [],
      readOnly: false,
    });
    await slowStarted;
    const queuedCall = handleCallTool({
      name: 'chrome_javascript',
      args: { tabId: 42, code: '2' },
      heldTabs: [],
      readOnly: false,
    });
    markTabHeld(42, true);
    releaseSlowTool();
    const [, queuedRes] = await Promise.all([firstCall, queuedCall]);
    expect(queuedRes.isError).toBe(true);
    expect(JSON.parse((queuedRes.content[0] as any).text).error.code).toBe('held_by_person');
  });

  test('refuses URL-resolved tabless browser calls when the resolved tab is held', async () => {
    vi.useRealTimers();
    (chrome.tabs.query as any).mockImplementation(async (query: any) => {
      if (query?.active) {
        return [{ id: 99, windowId: 10, active: true, url: 'https://other.example.com/' }];
      }
      return [
        { id: 42, windowId: 10, active: false, url: 'https://example.com/page' },
        { id: 99, windowId: 10, active: true, url: 'https://other.example.com/' },
      ];
    });

    const tablessCases = [
      { name: 'chrome_navigate', args: { url: 'https://example.com/page' } },
      { name: 'chrome_get_web_content', args: { url: 'https://example.com/page' } },
      { name: 'chrome_console', args: { url: 'https://example.com/page' } },
      {
        name: 'chrome_network_capture',
        args: { action: 'start', url: 'https://example.com/page' },
      },
    ];
    for (const tc of tablessCases) {
      const res = await handleCallTool({
        name: tc.name,
        args: tc.args,
        heldTabs: [42],
        readOnly: false,
      });
      expect(res.isError).toBe(true);
      expect(JSON.parse((res.content[0] as any).text).error.code).toBe('held_by_person');
    }
  });

  test('matches each Workato tool family resolver for held gates including windowId', async () => {
    vi.useRealTimers();
    const workatoTabs = [
      {
        id: 42,
        windowId: 10,
        active: false,
        url: 'https://app.workato.com/recipes/555-demo/edit',
      },
      {
        id: 43,
        windowId: 20,
        active: false,
        url: 'https://app.workato.com/recipes/777-other/edit',
      },
    ];
    (chrome.tabs.query as any).mockImplementation(async (query: any) => {
      if (query?.active) {
        return [{ id: 99, windowId: 10, active: true, url: 'https://other.example.com/' }];
      }
      if (Array.isArray(query?.url) && query.url.some((p: string) => p.includes('workato.com'))) {
        return typeof query.windowId === 'number'
          ? workatoTabs.filter((t) => t.windowId === query.windowId)
          : workatoTabs;
      }
      return workatoTabs;
    });

    // Tabless workato_ui write when Workato tab 42 is inactive + held and active tab 99 is unheld.
    const uiTabless = await handleCallTool({
      name: 'workato_ui_enter_edit_mode',
      args: {},
      heldTabs: [42],
      readOnly: false,
    });
    expect(uiTabless.isError).toBe(true);
    expect(JSON.parse((uiTabless.content[0] as any).text).error.code).toBe('held_by_person');

    // workato_ui_open_recipe ignores unheld explicit tabId and still activates recipe 555's held tab.
    const openRecipe = await handleCallTool({
      name: 'workato_ui_open_recipe',
      args: { recipe_id: 555, tabId: 99 },
      heldTabs: [42],
      readOnly: false,
    });
    expect(openRecipe.isError).toBe(true);
    expect(JSON.parse((openRecipe.content[0] as any).text).error.code).toBe('held_by_person');

    // Core workato_* (findWorkatoTab) ignores windowId, so tab 42 in window 10 is still blocked.
    const coreWithWindow = await handleCallTool({
      name: 'workato_rename_recipe',
      args: { recipe_id: 555, name: 'renamed', windowId: 20 },
      heldTabs: [42],
      readOnly: false,
    });
    expect(coreWithWindow.isError).toBe(true);
    expect(JSON.parse((coreWithWindow.content[0] as any).text).error.code).toBe('held_by_person');

    // workato_ui_* (resolveTabId) honors windowId 20 and targets unheld tab 43 instead of held 42.
    const uiWithWindow = await handleCallTool({
      name: 'workato_ui_enter_edit_mode',
      args: { windowId: 20 },
      heldTabs: [42],
      readOnly: false,
    });
    expect((uiWithWindow.content?.[0] as any)?.text || '').not.toContain('held_by_person');
  });

  test('allows plain chrome_screenshot on a held tab and never moves a hidden one on CDP failure', async () => {
    vi.useRealTimers();
    (chrome.tabs as any).captureVisibleTab = vi.fn(
      async () => 'data:image/png;base64,iVBORw0KGgo=',
    );
    const shotRes = await handleCallTool({
      name: 'chrome_screenshot',
      args: { tabId: 42 },
      heldTabs: [42],
      readOnly: true,
    });
    expect((shotRes.content?.[0] as any)?.text || '').not.toContain('held_by_person');

    (chrome.tabs.get as any).mockImplementation(async (tabId: number) => ({
      id: tabId,
      windowId: 10,
      active: false,
      url: 'https://example.com/hidden',
      title: 'Hidden',
    }));
    sendCommandMock.mockImplementation(async (_target: any, method: string) => {
      if (method === 'Page.getLayoutMetrics') throw new Error('cdp capture failed');
      return {};
    });
    const hiddenShotFallback = await handleCallTool({
      name: 'chrome_screenshot',
      args: { tabId: 42 },
      heldTabs: [42],
      readOnly: true,
    });
    expect(hiddenShotFallback.isError).toBe(true);
    expect((hiddenShotFallback.content[0] as any).text).toMatch(
      /could not be captured there \(cdp capture failed\)/,
    );
    expect((chrome.windows as any).create).not.toHaveBeenCalled();
  });
});
