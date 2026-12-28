import {
  NativeMessageType,
  type ViewerEventPayload,
  type ViewerFramePayload,
  type ViewerHeartbeatPayload,
  type ViewerInputPayload,
  type ViewerMetaPayload,
  type ViewerMouseButton,
  type ViewerStartPayload,
  type ViewerStartResult,
} from '@mokuhub/mokutab-shared';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { clearHeldTabs, markTabHeld } from './held-tabs';

const VIEWER_CDP_OWNER = 'viewer';
const MIN_SCREENCAST_ACK_INTERVAL_MS = 100; // 10 fps ack pacing
export const MIN_SCREENCAST_FRAME_INTERVAL_MS = 100; // 10 fps forward cap
const SCREENSHOT_POLL_DEFAULT_MS = 500; // 2 fps when watching
const SCREENSHOT_POLL_HELD_MS = 200; // 5 fps while held by a person
export const STALL_PROBE_BACKOFF_MS = [1500, 3000, 6000] as const;
export const SCREENCAST_STALL_PROBE_MS = STALL_PROBE_BACKOFF_MS[0];
export const PROBE_SCREENCAST_WAIT_MS = 500;
export const MAX_VIEWER_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_VIEWPORT_WIDTH = 1280;
const DEFAULT_VIEWPORT_HEIGHT = 800;

export interface ViewerPushSocket {
  readyState: number;
  bufferedAmount?: number;
  send(data: string): void;
}

/**
 * Send a viewer push message over the extension WebSocket, dropping frames when
 * the send buffer exceeds MAX_VIEWER_BUFFERED_BYTES so metadata/control never
 * stall behind backlogged frames.
 */
export function pushViewerMessage(
  socket: ViewerPushSocket | null | undefined,
  type: NativeMessageType,
  payload: unknown,
): boolean {
  if (!socket || socket.readyState !== 1) return false;
  if (
    type === NativeMessageType.VIEWER_FRAME &&
    typeof socket.bufferedAmount === 'number' &&
    socket.bufferedAmount > MAX_VIEWER_BUFFERED_BYTES
  ) {
    return false;
  }
  try {
    socket.send(JSON.stringify({ type, payload }));
    return true;
  } catch {
    return false;
  }
}

export interface ViewerCaptureCallbacks {
  onFrame: (frame: ViewerFramePayload) => void;
  onMeta: (meta: ViewerMetaPayload) => void;
  onEvent: (event: ViewerEventPayload) => void;
  onHeartbeat?: (payload: ViewerHeartbeatPayload) => void;
}

interface TabCaptureEntry {
  tabId: number;
  windowId?: number;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  mode: 'screencast' | 'screenshot';
  held: boolean;
  pressedButtons: number;
  deviceScale: number;
  lastUrl: string;
  lastTitle: string;
  lastProbeHash: string | null;
  screencastFrameSeq: number;
  probeInFlight: boolean;
  probeBackoffIndex: number;
  probeAwaitingScreencast: boolean;
  probeShotDone: boolean;
  probeTriggeredScreencast: boolean;
  probeScreencastFrame: ViewerFramePayload | null;
  probeScreencastResolve: (() => void) | null;
  probeWaitTimer: ReturnType<typeof setTimeout> | null;
  lastWidth?: number;
  lastHeight?: number;
  lastScreencastAckAt: number | null;
  pendingAckSessionIds: number[];
  ackTimer: ReturnType<typeof setTimeout> | null;
  lastForwardedScreencastAt: number | null;
  pendingScreencastFrame: ViewerFramePayload | null;
  frameThrottleTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  pollInFlight: boolean;
  lastScreenshotAt: number | null;
  stallTimer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
}

export function hashFrameData(data: string): string {
  // Dual 32-bit FNV-1a over full base64 payload + length avoids storing/comparing large strings.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < data.length; i++) {
    const code = data.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${data.length}:${h1 >>> 0}:${h2 >>> 0}`;
}

/**
 * Decode SOF0..SOF3 dimensions from a base64 JPEG string without touching the
 * DOM. Returns null for truncated or non-JPEG payloads.
 */
export function parseJpegDimensions(base64: string): { width: number; height: number } | null {
  if (typeof base64 !== 'string' || base64.length < 12) return null;
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  const len = binary.length;
  if (len < 4 || binary.charCodeAt(0) !== 0xff || binary.charCodeAt(1) !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 <= len) {
    if (binary.charCodeAt(offset) !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < len && binary.charCodeAt(offset) === 0xff) {
      offset += 1;
    }
    if (offset >= len) break;
    const marker = binary.charCodeAt(offset);
    offset += 1;
    // Standalone markers (RST0..RST7, SOI, EOI, TEM) carry no length field.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      continue;
    }
    if (offset + 2 > len) break;
    const segmentLen = (binary.charCodeAt(offset) << 8) | binary.charCodeAt(offset + 1);
    if (segmentLen < 2) break;
    // SOF0 (0xC0), SOF1 (0xC1), SOF2 (0xC2), SOF3 (0xC3) hold height/width.
    if (marker >= 0xc0 && marker <= 0xc3) {
      if (offset + 7 > len) break;
      const height = (binary.charCodeAt(offset + 3) << 8) | binary.charCodeAt(offset + 4);
      const width = (binary.charCodeAt(offset + 5) << 8) | binary.charCodeAt(offset + 6);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += segmentLen;
  }
  return null;
}

function fitDimensions(
  viewportWidth: number,
  viewportHeight: number,
  maxWidth: number,
  maxHeight: number,
  deviceScale = 1,
): { width: number; height: number; scale: number } {
  const vw = Math.max(1, viewportWidth);
  const vh = Math.max(1, viewportHeight);
  const dpr = deviceScale > 0 ? deviceScale : 1;
  const scale = Math.min(1, maxWidth / (vw * dpr), maxHeight / (vh * dpr));
  return {
    width: Math.max(1, Math.round(vw * dpr * scale)),
    height: Math.max(1, Math.round(vh * dpr * scale)),
    scale,
  };
}

function mouseButtonBit(button: ViewerMouseButton): number {
  switch (button) {
    case 'left':
      return 1;
    case 'right':
      return 2;
    case 'middle':
      return 4;
    default:
      return 0;
  }
}

/**
 * Manages live tab capture (screencast when visible, screenshot polling when
 * hidden) and CDP input dispatch for Viewer API phase 2. Never activates,
 * focuses, or moves a tab for a viewer.
 */
export class ViewerCaptureManager {
  private captures = new Map<number, TabCaptureEntry>();
  private tabOps = new Map<number, Promise<unknown>>();
  private startingTabs = new Set<number>();
  private pendingHeld = new Map<number, boolean>();
  private listenersInstalled = false;

  constructor(private readonly callbacks: ViewerCaptureCallbacks) {}

  installListeners(): void {
    if (this.listenersInstalled) return;
    this.listenersInstalled = true;
    try {
      chrome.debugger?.onEvent?.addListener?.(this.onDebuggerEvent);
      chrome.debugger?.onDetach?.addListener?.(this.onDebuggerDetach);
      chrome.tabs?.onRemoved?.addListener?.(this.onTabRemoved);
      chrome.tabs?.onUpdated?.addListener?.(this.onTabUpdated);
      chrome.tabs?.onActivated?.addListener?.(this.onTabActivated);
    } catch {
      /* chrome APIs unavailable outside extension runtime */
    }
  }

  disposeListeners(): void {
    if (!this.listenersInstalled) return;
    this.listenersInstalled = false;
    try {
      chrome.debugger?.onEvent?.removeListener?.(this.onDebuggerEvent);
      chrome.debugger?.onDetach?.removeListener?.(this.onDebuggerDetach);
      chrome.tabs?.onRemoved?.removeListener?.(this.onTabRemoved);
      chrome.tabs?.onUpdated?.removeListener?.(this.onTabUpdated);
      chrome.tabs?.onActivated?.removeListener?.(this.onTabActivated);
    } catch {
      /* ignore */
    }
  }

  hasCapture(tabId: number): boolean {
    return this.captures.has(tabId);
  }

  private serialize<T>(tabId: number, op: () => Promise<T>): Promise<T> {
    const previous = this.tabOps.get(tabId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(op);
    const tail = run.catch(() => undefined);
    this.tabOps.set(tabId, tail);
    void tail.then(() => {
      if (this.tabOps.get(tabId) === tail) {
        this.tabOps.delete(tabId);
      }
    });
    return run;
  }

  start(payload: ViewerStartPayload): Promise<ViewerStartResult> {
    this.installListeners();
    const { tabId } = payload;
    this.startingTabs.add(tabId);
    return this.serialize(tabId, () => this.startSerialized(payload)).finally(() => {
      this.startingTabs.delete(tabId);
    });
  }

  private async startSerialized(payload: ViewerStartPayload): Promise<ViewerStartResult> {
    const { tabId, maxWidth, maxHeight, quality } = payload;

    const existing = this.captures.get(tabId);
    if (existing && !existing.stopped) {
      const changed =
        existing.maxWidth !== maxWidth ||
        existing.maxHeight !== maxHeight ||
        existing.quality !== quality;
      existing.maxWidth = maxWidth;
      existing.maxHeight = maxHeight;
      existing.quality = quality;
      if (changed && existing.mode === 'screencast') {
        await cdpSessionManager
          .startScreencast(tabId, VIEWER_CDP_OWNER, {
            format: 'jpeg',
            quality,
            maxWidth,
            maxHeight,
            everyNthFrame: 1,
          })
          .catch(() => {});
      }
      if (this.pendingHeld.get(tabId) === true) {
        this.pendingHeld.delete(tabId);
        await this.applyHeldToEntry(existing, true);
      }
      return {
        ok: true,
        url: existing.lastUrl,
        title: existing.lastTitle,
        ...(existing.lastWidth !== undefined ? { width: existing.lastWidth } : {}),
        ...(existing.lastHeight !== undefined ? { height: existing.lastHeight } : {}),
      };
    }

    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
      if (!tab) throw new Error('missing');
    } catch {
      this.pendingHeld.delete(tabId);
      markTabHeld(tabId, false);
      return { ok: false, code: 'no_tab', message: 'tab not found' };
    }

    try {
      await cdpSessionManager.attach(tabId, VIEWER_CDP_OWNER);
    } catch {
      this.pendingHeld.delete(tabId);
      markTabHeld(tabId, false);
      return {
        ok: false,
        code: 'debugger_unavailable',
        message: 'debugger is unavailable for this tab',
      };
    }

    const entry: TabCaptureEntry = {
      tabId,
      windowId: tab.windowId,
      maxWidth,
      maxHeight,
      quality,
      mode: 'screencast',
      held: false,
      pressedButtons: 0,
      deviceScale: 1,
      lastUrl: tab.url || tab.pendingUrl || '',
      lastTitle: tab.title || '',
      lastProbeHash: null,
      screencastFrameSeq: 0,
      probeInFlight: false,
      probeBackoffIndex: 0,
      probeAwaitingScreencast: false,
      probeShotDone: false,
      probeTriggeredScreencast: false,
      probeScreencastFrame: null,
      probeScreencastResolve: null,
      probeWaitTimer: null,
      lastScreencastAckAt: null,
      pendingAckSessionIds: [],
      ackTimer: null,
      lastForwardedScreencastAt: null,
      pendingScreencastFrame: null,
      frameThrottleTimer: null,
      pollTimer: null,
      pollInFlight: false,
      lastScreenshotAt: null,
      stallTimer: null,
      stopped: false,
    };
    this.captures.set(tabId, entry);

    try {
      await cdpSessionManager.sendCommand(tabId, 'Page.enable');
      let windowMinimized = false;
      if (typeof tab.windowId === 'number' && chrome.windows?.get) {
        const win = await chrome.windows.get(tab.windowId).catch(() => null);
        windowMinimized = win?.state === 'minimized';
      }
      const initial = await this.probeInitialState(tabId, Boolean(tab.active) && !windowMinimized);
      entry.deviceScale = initial.dpr;
      const vw = initial.width > 0 ? initial.width : typeof tab.width === 'number' ? tab.width : 0;
      const vh =
        initial.height > 0 ? initial.height : typeof tab.height === 'number' ? tab.height : 0;
      if (vw > 0 && vh > 0) {
        const fitted = fitDimensions(vw, vh, maxWidth, maxHeight, entry.deviceScale);
        entry.lastWidth = fitted.width;
        entry.lastHeight = fitted.height;
      }
      const isVisible = Boolean(tab.active) && !windowMinimized && initial.visible;
      entry.mode = isVisible ? 'screencast' : 'screenshot';

      if (entry.mode === 'screencast') {
        await cdpSessionManager.startScreencast(tabId, VIEWER_CDP_OWNER, {
          format: 'jpeg',
          quality,
          maxWidth,
          maxHeight,
          everyNthFrame: 1,
        });
      }

      if (entry.stopped) {
        return { ok: false, code: 'tab_closed', message: 'tab closed during startup' };
      }

      if (this.pendingHeld.get(tabId) === true) {
        this.pendingHeld.delete(tabId);
        await this.applyHeldToEntry(entry, true);
      }

      if (entry.mode === 'screenshot') {
        this.startScreenshotLoop(entry);
      } else {
        this.armStallTimer(entry);
      }

      return {
        ok: true,
        url: entry.lastUrl,
        title: entry.lastTitle,
        ...(entry.lastWidth !== undefined ? { width: entry.lastWidth } : {}),
        ...(entry.lastHeight !== undefined ? { height: entry.lastHeight } : {}),
      };
    } catch {
      this.pendingHeld.delete(tabId);
      await this.stopInternal(tabId, { detachCdp: true });
      return {
        ok: false,
        code: 'debugger_unavailable',
        message: 'failed to start viewer capture',
      };
    }
  }

  stop(tabId: number): Promise<void> {
    // Clear the held mark eagerly so a stop during startup or failure never sticks.
    this.pendingHeld.delete(tabId);
    markTabHeld(tabId, false);
    return this.serialize(tabId, () => this.stopInternal(tabId, { detachCdp: true }));
  }

  async stopAll(): Promise<void> {
    this.pendingHeld.clear();
    clearHeldTabs();
    const tabIds = new Set([...this.captures.keys(), ...this.tabOps.keys()]);
    await Promise.all([...tabIds].map((id) => this.stop(id)));
    clearHeldTabs();
  }

  async setHeld(tabId: number, held: boolean): Promise<void> {
    if (!held) {
      this.pendingHeld.delete(tabId);
      markTabHeld(tabId, false);
      const entry = this.captures.get(tabId);
      if (entry && !entry.stopped) {
        await this.applyHeldToEntry(entry, false);
      }
      return;
    }

    const entry = this.captures.get(tabId);
    if (entry && !entry.stopped) {
      await this.applyHeldToEntry(entry, true);
      return;
    }

    // Defer focus emulation if start() is currently in flight; ignore unknown tabs
    // so heldTabs state cannot stick with no capture.
    if (this.startingTabs.has(tabId)) {
      this.pendingHeld.set(tabId, true);
      markTabHeld(tabId, true);
    }
  }

  private async applyHeldToEntry(entry: TabCaptureEntry, held: boolean): Promise<void> {
    markTabHeld(entry.tabId, held);
    const wasHeld = entry.held;
    entry.held = held;
    if (!held) entry.pressedButtons = 0;
    await cdpSessionManager
      .sendCommand(entry.tabId, 'Emulation.setFocusEmulationEnabled', { enabled: held })
      .catch(() => {});
    if (entry.mode === 'screenshot' && held && !wasHeld && !entry.pollInFlight) {
      this.startScreenshotLoop(entry);
    }
  }

  async dispatchInput(payload: ViewerInputPayload): Promise<void> {
    const entry = this.captures.get(payload.tabId);
    if (!entry || entry.stopped) {
      throw new Error('viewer capture is not active for this tab');
    }
    const tabId = payload.tabId;
    switch (payload.type) {
      case 'mouse': {
        const cdpType =
          payload.action === 'down'
            ? 'mousePressed'
            : payload.action === 'up'
              ? 'mouseReleased'
              : 'mouseMoved';
        const button = payload.button ?? (payload.action === 'move' ? 'none' : 'left');
        const bit = mouseButtonBit(button);
        if (payload.action === 'down') {
          entry.pressedButtons |= bit;
        } else if (payload.action === 'up') {
          entry.pressedButtons &= ~bit;
        }
        const clickCount =
          typeof payload.click_count === 'number'
            ? payload.click_count
            : payload.action === 'move'
              ? 0
              : 1;
        await cdpSessionManager.sendCommand(tabId, 'Input.dispatchMouseEvent', {
          type: cdpType,
          x: payload.x,
          y: payload.y,
          button,
          buttons: entry.pressedButtons,
          clickCount,
          modifiers: (payload.modifiers ?? 0) & 15,
        });
        return;
      }
      case 'wheel': {
        await cdpSessionManager.sendCommand(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: payload.x,
          y: payload.y,
          deltaX: payload.delta_x,
          deltaY: payload.delta_y,
          modifiers: (payload.modifiers ?? 0) & 15,
        });
        return;
      }
      case 'key': {
        const cdpType = payload.action === 'up' ? 'keyUp' : payload.text ? 'keyDown' : 'rawKeyDown';
        const params: Record<string, unknown> = {
          type: cdpType,
          key: payload.key,
          modifiers: (payload.modifiers ?? 0) & 15,
        };
        if (typeof payload.code === 'string') {
          params.code = payload.code;
        }
        if (typeof payload.text === 'string' && payload.text.length > 0) {
          params.text = payload.text;
          params.unmodifiedText = payload.text;
        }
        if (typeof payload.key_code === 'number') {
          params.windowsVirtualKeyCode = payload.key_code;
          params.nativeVirtualKeyCode = payload.key_code;
        }
        await cdpSessionManager.sendCommand(tabId, 'Input.dispatchKeyEvent', params);
        return;
      }
      case 'text': {
        await cdpSessionManager.sendCommand(tabId, 'Input.insertText', {
          text: payload.text,
        });
        return;
      }
    }
  }

  private async probeInitialState(
    tabId: number,
    fallbackVisible: boolean,
  ): Promise<{ visible: boolean; dpr: number; alive: boolean; width: number; height: number }> {
    try {
      const res = await cdpSessionManager.sendCommand(tabId, 'Runtime.evaluate', {
        expression:
          '({ v: document.visibilityState, dpr: window.devicePixelRatio || 1, w: window.innerWidth || 0, h: window.innerHeight || 0 })',
        returnByValue: true,
      });
      const val = res?.result?.value as
        | { v?: unknown; dpr?: unknown; w?: unknown; h?: unknown }
        | undefined;
      const alive = typeof val?.v === 'string';
      const visible = typeof val?.v === 'string' ? val.v === 'visible' : fallbackVisible;
      const dpr = typeof val?.dpr === 'number' && val.dpr > 0 ? val.dpr : 1;
      const width = typeof val?.w === 'number' && val.w > 0 ? val.w : 0;
      const height = typeof val?.h === 'number' && val.h > 0 ? val.h : 0;
      return { visible, dpr, alive, width, height };
    } catch {
      return { visible: fallbackVisible, dpr: 1, alive: false, width: 0, height: 0 };
    }
  }

  private async isTabActuallyVisible(
    entry: TabCaptureEntry,
  ): Promise<{ visible: boolean; dpr: number }> {
    try {
      const tab = await chrome.tabs.get(entry.tabId);
      if (!tab || !tab.active) {
        return { visible: false, dpr: entry.deviceScale };
      }
      if (typeof tab.windowId === 'number') {
        entry.windowId = tab.windowId;
        if (chrome.windows?.get) {
          const win = await chrome.windows.get(tab.windowId).catch(() => null);
          if (win?.state === 'minimized') {
            return { visible: false, dpr: entry.deviceScale };
          }
        }
      }
      const state = await this.probeInitialState(entry.tabId, true);
      return { visible: state.visible, dpr: state.dpr };
    } catch {
      return { visible: false, dpr: entry.deviceScale };
    }
  }

  private async checkReturnToScreencast(entry: TabCaptureEntry): Promise<void> {
    if (entry.stopped || entry.mode !== 'screenshot') return;
    const vis = await this.isTabActuallyVisible(entry);
    if (entry.stopped || entry.mode !== 'screenshot') return;
    if (vis.visible) {
      entry.deviceScale = vis.dpr;
      this.switchToScreencast(entry);
    }
  }

  private async stopInternal(tabId: number, options: { detachCdp: boolean }): Promise<void> {
    this.pendingHeld.delete(tabId);
    markTabHeld(tabId, false);
    const entry = this.captures.get(tabId);
    if (!entry) return;
    entry.stopped = true;
    this.captures.delete(tabId);
    this.clearTimers(entry);
    entry.pendingAckSessionIds = [];
    const wasHeld = entry.held;
    entry.held = false;
    entry.pressedButtons = 0;

    if (options.detachCdp) {
      if (wasHeld) {
        await cdpSessionManager
          .sendCommand(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false })
          .catch(() => {});
      }
      await cdpSessionManager.stopScreencast(tabId, VIEWER_CDP_OWNER).catch(() => {});
      await cdpSessionManager.detach(tabId, VIEWER_CDP_OWNER).catch(() => {});
    }
  }

  private clearScreencastForwardThrottle(entry: TabCaptureEntry): void {
    if (entry.frameThrottleTimer !== null) {
      clearTimeout(entry.frameThrottleTimer);
      entry.frameThrottleTimer = null;
    }
    entry.pendingScreencastFrame = null;
  }

  private clearProbeWait(entry: TabCaptureEntry): void {
    if (entry.probeWaitTimer !== null) {
      clearTimeout(entry.probeWaitTimer);
      entry.probeWaitTimer = null;
    }
    entry.probeAwaitingScreencast = false;
    entry.probeShotDone = false;
    const resolve = entry.probeScreencastResolve;
    entry.probeScreencastResolve = null;
    resolve?.();
  }

  private clearTimers(entry: TabCaptureEntry): void {
    if (entry.ackTimer !== null) {
      clearTimeout(entry.ackTimer);
      entry.ackTimer = null;
    }
    this.clearScreencastForwardThrottle(entry);
    this.clearProbeWait(entry);
    this.clearStallTimer(entry);
    this.stopScreenshotLoop(entry);
  }

  private clearStallTimer(entry: TabCaptureEntry): void {
    if (entry.stallTimer !== null) {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = null;
    }
  }

  private armStallTimer(entry: TabCaptureEntry): void {
    this.clearStallTimer(entry);
    if (entry.stopped || entry.mode !== 'screencast') return;
    const delay =
      STALL_PROBE_BACKOFF_MS[Math.min(entry.probeBackoffIndex, STALL_PROBE_BACKOFF_MS.length - 1)];
    entry.stallTimer = setTimeout(() => {
      entry.stallTimer = null;
      void this.runStallProbe(entry);
    }, delay);
  }

  private waitForProbeScreencast(entry: TabCaptureEntry): Promise<void> {
    if (entry.stopped || entry.mode !== 'screencast' || entry.probeTriggeredScreencast) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      entry.probeScreencastResolve = resolve;
      entry.probeWaitTimer = setTimeout(() => {
        entry.probeWaitTimer = null;
        if (entry.probeScreencastResolve === resolve) {
          entry.probeScreencastResolve = null;
        }
        resolve();
      }, PROBE_SCREENCAST_WAIT_MS);
    });
  }

  private async runStallProbe(entry: TabCaptureEntry): Promise<void> {
    if (entry.stopped || entry.mode !== 'screencast' || entry.probeInFlight) return;
    entry.probeInFlight = true;
    const seq = entry.screencastFrameSeq;
    try {
      const state = await this.probeInitialState(entry.tabId, true);
      if (entry.stopped || entry.mode !== 'screencast' || entry.screencastFrameSeq !== seq) {
        return;
      }
      entry.deviceScale = state.dpr;
      if (!state.visible) {
        this.switchToScreenshot(entry);
        return;
      }
      if (!state.alive) return;

      // Capture one viewport screenshot and watch up to 500 ms for Chrome's triggered
      // screencast frame: seeing that frame proves the screencast pipeline is alive.
      entry.probeAwaitingScreencast = true;
      entry.probeShotDone = false;
      entry.probeTriggeredScreencast = false;
      entry.probeScreencastFrame = null;

      let shot: Awaited<ReturnType<ViewerCaptureManager['captureViewportScreenshot']>> = null;
      try {
        shot = await this.captureViewportScreenshot(entry);
      } catch {
        // Failed screenshot proves nothing; leave not_painting timer running.
        return;
      }
      if (entry.stopped || entry.mode !== 'screencast' || entry.screencastFrameSeq !== seq) {
        return;
      }
      if (!shot) return;

      entry.probeShotDone = true;
      await this.waitForProbeScreencast(entry);
      if (entry.stopped || entry.mode !== 'screencast' || entry.screencastFrameSeq !== seq) {
        return;
      }

      const shotHash = hashFrameData(shot.data);
      const triggered = entry.probeTriggeredScreencast;
      const triggeredFrame = entry.probeScreencastFrame;
      this.clearProbeWait(entry);
      entry.probeTriggeredScreencast = false;
      entry.probeScreencastFrame = null;

      if (triggered) {
        if (entry.lastProbeHash !== null && shotHash !== entry.lastProbeHash) {
          entry.lastProbeHash = shotHash;
          entry.probeBackoffIndex = 0;
          if (triggeredFrame) {
            entry.lastWidth = triggeredFrame.width;
            entry.lastHeight = triggeredFrame.height;
            this.enqueueScreencastFrame(entry, triggeredFrame);
          } else {
            entry.lastWidth = shot.width;
            entry.lastHeight = shot.height;
            this.callbacks.onFrame({
              tabId: entry.tabId,
              data: shot.data,
              width: shot.width,
              height: shot.height,
              device_scale: entry.deviceScale,
              viewport_width: shot.vw,
              viewport_height: shot.vh,
              page_scale_factor: shot.pageScaleFactor,
              offset_top: 0,
              ts: Date.now(),
              source: 'screenshot',
            });
          }
          return;
        }
        entry.lastProbeHash = shotHash;
        entry.probeBackoffIndex = Math.min(
          entry.probeBackoffIndex + 1,
          STALL_PROBE_BACKOFF_MS.length - 1,
        );
        this.callbacks.onHeartbeat?.({ tabId: entry.tabId });
        return;
      }

      // No screencast frame arrived after the screenshot: either unchanged (older/mocked
      // driver) or wedged while changing.
      if (entry.lastProbeHash !== null && shotHash === entry.lastProbeHash) {
        entry.probeBackoffIndex = Math.min(
          entry.probeBackoffIndex + 1,
          STALL_PROBE_BACKOFF_MS.length - 1,
        );
        this.callbacks.onHeartbeat?.({ tabId: entry.tabId });
        return;
      }

      entry.lastProbeHash = shotHash;
      entry.probeBackoffIndex = 0;
      entry.lastWidth = shot.width;
      entry.lastHeight = shot.height;
      this.callbacks.onFrame({
        tabId: entry.tabId,
        data: shot.data,
        width: shot.width,
        height: shot.height,
        device_scale: entry.deviceScale,
        viewport_width: shot.vw,
        viewport_height: shot.vh,
        page_scale_factor: shot.pageScaleFactor,
        offset_top: 0,
        ts: Date.now(),
        source: 'screenshot',
      });
      await this.restartScreencast(entry);
    } catch {
      // Transient failures leave not_painting armed rather than faking liveness.
    } finally {
      this.clearProbeWait(entry);
      entry.probeTriggeredScreencast = false;
      entry.probeScreencastFrame = null;
      entry.probeInFlight = false;
      if (!entry.stopped && entry.mode === 'screencast' && entry.stallTimer === null) {
        this.armStallTimer(entry);
      }
    }
  }

  private async restartScreencast(entry: TabCaptureEntry): Promise<void> {
    this.clearScreencastForwardThrottle(entry);
    entry.pendingAckSessionIds.length = 0;
    if (entry.ackTimer !== null) {
      clearTimeout(entry.ackTimer);
      entry.ackTimer = null;
    }
    entry.lastScreencastAckAt = null;
    try {
      await cdpSessionManager.stopScreencast(entry.tabId, VIEWER_CDP_OWNER);
    } catch {
      // Ignore stop errors if screencast was already stopped.
    }
    if (entry.stopped || entry.mode !== 'screencast') return;
    try {
      await cdpSessionManager.startScreencast(entry.tabId, VIEWER_CDP_OWNER, {
        format: 'jpeg',
        quality: entry.quality,
        maxWidth: entry.maxWidth,
        maxHeight: entry.maxHeight,
        everyNthFrame: 1,
      });
    } catch {
      // Next probe or lifecycle event handles recovery or failure.
    }
  }

  private async captureViewportScreenshot(entry: TabCaptureEntry): Promise<{
    data: string;
    width: number;
    height: number;
    vw: number;
    vh: number;
    pageScaleFactor: number;
  } | null> {
    const metrics = await cdpSessionManager.sendCommand(entry.tabId, 'Page.getLayoutMetrics');
    if (entry.stopped) return null;

    const vp = metrics?.cssVisualViewport || metrics?.visualViewport || metrics?.layoutViewport;
    const pageX = typeof vp?.pageX === 'number' ? vp.pageX : 0;
    const pageY = typeof vp?.pageY === 'number' ? vp.pageY : 0;
    const vw =
      typeof vp?.clientWidth === 'number' && vp.clientWidth > 0
        ? vp.clientWidth
        : DEFAULT_VIEWPORT_WIDTH;
    const vh =
      typeof vp?.clientHeight === 'number' && vp.clientHeight > 0
        ? vp.clientHeight
        : DEFAULT_VIEWPORT_HEIGHT;
    const pageScaleFactor = typeof vp?.scale === 'number' && vp.scale > 0 ? vp.scale : 1;

    const fitted = fitDimensions(vw, vh, entry.maxWidth, entry.maxHeight, entry.deviceScale);
    const shot = await cdpSessionManager.sendCommand(entry.tabId, 'Page.captureScreenshot', {
      format: 'jpeg',
      quality: entry.quality,
      clip: {
        x: pageX,
        y: pageY,
        width: vw,
        height: vh,
        scale: fitted.scale,
      },
    });
    if (!shot || typeof shot.data !== 'string' || shot.data.length === 0) {
      return null;
    }
    const parsed = parseJpegDimensions(shot.data);
    return {
      data: shot.data,
      width: parsed?.width ?? fitted.width,
      height: parsed?.height ?? fitted.height,
      vw,
      vh,
      pageScaleFactor,
    };
  }

  private stopScreenshotLoop(entry: TabCaptureEntry): void {
    if (entry.pollTimer !== null) {
      clearTimeout(entry.pollTimer);
      entry.pollTimer = null;
    }
  }

  private switchToScreencast(entry: TabCaptureEntry): void {
    if (entry.stopped) return;
    if (entry.mode === 'screencast') return;
    entry.mode = 'screencast';
    entry.lastProbeHash = null;
    entry.probeBackoffIndex = 0;
    this.stopScreenshotLoop(entry);
    this.clearScreencastForwardThrottle(entry);
    entry.pendingAckSessionIds.length = 0;
    if (entry.ackTimer !== null) {
      clearTimeout(entry.ackTimer);
      entry.ackTimer = null;
    }
    entry.lastScreencastAckAt = null;
    void cdpSessionManager
      .startScreencast(entry.tabId, VIEWER_CDP_OWNER, {
        format: 'jpeg',
        quality: entry.quality,
        maxWidth: entry.maxWidth,
        maxHeight: entry.maxHeight,
        everyNthFrame: 1,
      })
      .catch(() => {});
    this.armStallTimer(entry);
  }

  private switchToScreenshot(entry: TabCaptureEntry): void {
    if (entry.stopped) return;
    this.clearStallTimer(entry);
    this.clearProbeWait(entry);
    entry.probeTriggeredScreencast = false;
    entry.probeScreencastFrame = null;
    this.clearScreencastForwardThrottle(entry);
    entry.pendingAckSessionIds.length = 0;
    if (entry.ackTimer !== null) {
      clearTimeout(entry.ackTimer);
      entry.ackTimer = null;
    }
    entry.lastScreencastAckAt = null;
    if (entry.mode === 'screenshot') return;
    entry.mode = 'screenshot';
    void cdpSessionManager.stopScreencast(entry.tabId, VIEWER_CDP_OWNER).catch(() => {});
    this.startScreenshotLoop(entry);
  }

  private startScreenshotLoop(entry: TabCaptureEntry): void {
    this.stopScreenshotLoop(entry);
    if (entry.stopped || entry.mode !== 'screenshot') return;
    if (entry.pollInFlight) return;
    const interval = entry.held ? SCREENSHOT_POLL_HELD_MS : SCREENSHOT_POLL_DEFAULT_MS;
    const delay =
      entry.lastScreenshotAt === null
        ? 0
        : Math.max(0, interval - Math.max(0, Date.now() - entry.lastScreenshotAt));
    entry.pollTimer = setTimeout(() => {
      entry.pollTimer = null;
      void this.runScreenshotTick(entry);
    }, delay);
  }

  private async runScreenshotTick(entry: TabCaptureEntry): Promise<void> {
    if (entry.stopped || entry.mode !== 'screenshot' || entry.pollInFlight) return;
    entry.pollInFlight = true;
    const startedAt = Date.now();
    try {
      const vis = await this.isTabActuallyVisible(entry);
      if (entry.stopped || entry.mode !== 'screenshot') return;
      if (vis.visible) {
        entry.deviceScale = vis.dpr;
        this.switchToScreencast(entry);
        return;
      }

      entry.lastScreenshotAt = Date.now();
      const shot = await this.captureViewportScreenshot(entry);
      if (entry.stopped || entry.mode !== 'screenshot') return;

      if (shot) {
        entry.lastWidth = shot.width;
        entry.lastHeight = shot.height;
        this.callbacks.onFrame({
          tabId: entry.tabId,
          data: shot.data,
          width: shot.width,
          height: shot.height,
          device_scale: entry.deviceScale,
          viewport_width: shot.vw,
          viewport_height: shot.vh,
          page_scale_factor: shot.pageScaleFactor,
          offset_top: 0,
          ts: Date.now(),
          source: 'screenshot',
        });
      }
    } catch {
      // Transient failures during navigation or closing are ignored while active.
    } finally {
      entry.pollInFlight = false;
      if (!entry.stopped && entry.mode === 'screenshot' && entry.pollTimer === null) {
        const interval = entry.held ? SCREENSHOT_POLL_HELD_MS : SCREENSHOT_POLL_DEFAULT_MS;
        const elapsed = Math.max(0, Date.now() - startedAt);
        const remaining = Math.max(0, interval - elapsed);
        entry.pollTimer = setTimeout(() => {
          entry.pollTimer = null;
          void this.runScreenshotTick(entry);
        }, remaining);
      }
    }
  }

  private flushScreencastAcks(entry: TabCaptureEntry): void {
    const sessionIds = entry.pendingAckSessionIds.splice(0, entry.pendingAckSessionIds.length);
    if (entry.stopped || sessionIds.length === 0) return;
    entry.lastScreencastAckAt = Date.now();
    for (const sessionId of sessionIds) {
      cdpSessionManager
        .sendCommand(entry.tabId, 'Page.screencastFrameAck', { sessionId })
        .catch(() => {});
    }
  }

  private scheduleScreencastAck(entry: TabCaptureEntry, sessionId: number): void {
    entry.pendingAckSessionIds.push(sessionId);
    const now = Date.now();
    const waitMs =
      entry.lastScreencastAckAt === null
        ? 0
        : Math.max(0, MIN_SCREENCAST_ACK_INTERVAL_MS - (now - entry.lastScreencastAckAt));

    if (waitMs === 0 && entry.ackTimer === null) {
      this.flushScreencastAcks(entry);
      return;
    }

    if (entry.ackTimer === null) {
      entry.ackTimer = setTimeout(() => {
        entry.ackTimer = null;
        this.flushScreencastAcks(entry);
      }, waitMs);
    }
  }

  private enqueueScreencastFrame(entry: TabCaptureEntry, frame: ViewerFramePayload): void {
    const now = Date.now();
    const waitMs =
      entry.lastForwardedScreencastAt === null
        ? 0
        : Math.max(0, MIN_SCREENCAST_FRAME_INTERVAL_MS - (now - entry.lastForwardedScreencastAt));
    if (waitMs === 0 && entry.frameThrottleTimer === null) {
      entry.lastForwardedScreencastAt = now;
      this.callbacks.onFrame(frame);
      return;
    }
    entry.pendingScreencastFrame = frame;
    if (entry.frameThrottleTimer === null) {
      entry.frameThrottleTimer = setTimeout(() => {
        entry.frameThrottleTimer = null;
        const next = entry.pendingScreencastFrame;
        entry.pendingScreencastFrame = null;
        if (!next || entry.stopped || entry.mode !== 'screencast') return;
        entry.lastForwardedScreencastAt = Date.now();
        this.callbacks.onFrame(next);
      }, waitMs);
    }
  }

  private buildScreencastFrame(
    entry: TabCaptureEntry,
    data: string,
    meta: any,
  ): ViewerFramePayload {
    const viewportWidth =
      typeof meta?.deviceWidth === 'number' && meta.deviceWidth > 0
        ? meta.deviceWidth
        : DEFAULT_VIEWPORT_WIDTH;
    const viewportHeight =
      typeof meta?.deviceHeight === 'number' && meta.deviceHeight > 0
        ? meta.deviceHeight
        : DEFAULT_VIEWPORT_HEIGHT;
    const pageScaleFactor =
      typeof meta?.pageScaleFactor === 'number' && meta.pageScaleFactor > 0
        ? meta.pageScaleFactor
        : 1;
    const offsetTop = typeof meta?.offsetTop === 'number' ? meta.offsetTop : 0;

    const parsed = parseJpegDimensions(data);
    const fallback = fitDimensions(
      viewportWidth,
      viewportHeight,
      entry.maxWidth,
      entry.maxHeight,
      entry.deviceScale,
    );
    return {
      tabId: entry.tabId,
      data,
      width: parsed?.width ?? fallback.width,
      height: parsed?.height ?? fallback.height,
      device_scale: entry.deviceScale,
      viewport_width: viewportWidth,
      viewport_height: viewportHeight,
      page_scale_factor: pageScaleFactor,
      offset_top: offsetTop,
      ts: Date.now(),
      source: 'screencast',
    };
  }

  private onDebuggerEvent = (
    source: chrome.debugger.Debuggee,
    method: string,
    params?: any,
  ): void => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    const entry = this.captures.get(tabId);
    if (!entry || entry.stopped) return;

    if (method === 'Page.screencastVisibilityChanged') {
      // Ignore screencast visibility events while in screenshot mode: Page.captureScreenshot
      // momentarily renders hidden tabs as visible, which would loop if trusted here.
      if (entry.mode === 'screencast' && params?.visible === false) {
        this.switchToScreenshot(entry);
      }
      return;
    }

    if (method === 'Page.screencastFrame') {
      const sessionId = params?.sessionId;
      if (typeof sessionId === 'number') {
        this.scheduleScreencastAck(entry, sessionId);
      }
      // While this viewer starts, the frames can be the tiny ones that a
      // screenshot of the tab asked for.
      if (
        entry.mode === 'screenshot' ||
        !cdpSessionManager.usesScreencast(tabId, VIEWER_CDP_OWNER)
      ) {
        return;
      }

      const data = params?.data;
      const frame =
        typeof data === 'string' && data.length > 0
          ? this.buildScreencastFrame(entry, data, params?.metadata)
          : null;

      if (entry.probeAwaitingScreencast) {
        entry.probeTriggeredScreencast = true;
        entry.probeScreencastFrame = frame;
        if (entry.probeShotDone) {
          const resolve = entry.probeScreencastResolve;
          entry.probeScreencastResolve = null;
          if (entry.probeWaitTimer !== null) {
            clearTimeout(entry.probeWaitTimer);
            entry.probeWaitTimer = null;
          }
          resolve?.();
        }
        return;
      }

      entry.screencastFrameSeq += 1;
      entry.lastProbeHash = null;
      entry.probeBackoffIndex = 0;
      this.armStallTimer(entry);

      if (!frame) return;
      entry.lastWidth = frame.width;
      entry.lastHeight = frame.height;
      this.enqueueScreencastFrame(entry, frame);
    }
  };

  private onDebuggerDetach = (source: chrome.debugger.Debuggee): void => {
    const tabId = source?.tabId;
    if (typeof tabId !== 'number') return;
    const entry = this.captures.get(tabId);
    if (!entry || entry.stopped) return;
    void this.stopInternal(tabId, { detachCdp: false });
    this.callbacks.onEvent({
      tabId,
      code: 'debugger_unavailable',
      message: 'debugger detached from tab',
    });
  };

  private onTabRemoved = (tabId: number): void => {
    const entry = this.captures.get(tabId);
    if (!entry || entry.stopped) return;
    void this.stopInternal(tabId, { detachCdp: false });
    this.callbacks.onEvent({
      tabId,
      code: 'tab_closed',
      message: 'tab was closed',
    });
  };

  private onTabUpdated = (
    tabId: number,
    changeInfo: chrome.tabs.TabChangeInfo,
    tab: chrome.tabs.Tab,
  ): void => {
    const entry = this.captures.get(tabId);
    if (!entry || entry.stopped) return;
    if (typeof tab.windowId === 'number') {
      entry.windowId = tab.windowId;
    }
    if (changeInfo.url === undefined && changeInfo.title === undefined) return;
    const nextUrl = tab.url || tab.pendingUrl || entry.lastUrl;
    const nextTitle = tab.title ?? entry.lastTitle;
    if (nextUrl === entry.lastUrl && nextTitle === entry.lastTitle) return;
    entry.lastUrl = nextUrl;
    entry.lastTitle = nextTitle;
    this.callbacks.onMeta({
      tabId,
      url: nextUrl,
      title: nextTitle,
      ...(entry.lastWidth !== undefined ? { width: entry.lastWidth } : {}),
      ...(entry.lastHeight !== undefined ? { height: entry.lastHeight } : {}),
    });
  };

  private onTabActivated = (activeInfo: chrome.tabs.TabActiveInfo): void => {
    for (const entry of this.captures.values()) {
      if (entry.stopped) continue;
      if (entry.windowId !== activeInfo.windowId) continue;
      if (entry.tabId === activeInfo.tabId) {
        if (entry.mode === 'screenshot') {
          void this.checkReturnToScreencast(entry);
        }
        continue;
      }
      if (entry.mode === 'screencast') {
        this.switchToScreenshot(entry);
      }
    }
  };
}
