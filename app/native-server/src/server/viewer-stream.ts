import { randomUUID } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  NativeMessageType,
  type ViewerEventPayload,
  type ViewerFramePayload,
  type ViewerFrameSource,
  type ViewerHeartbeatPayload,
  type ViewerInputPayload,
  type ViewerMetaPayload,
  type ViewerMouseButton,
  type ViewerStartResult,
} from '@mokuhub/mokutab-shared';
import { profileRegistry, type ProfileRegistry } from './profile-registry';

export interface ViewerWebSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: any[]) => void): any;
}

export const MAX_VIEWER_STREAMS = 8;
export const HOLD_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const NOT_PAINTING_TIMEOUT_MS = 10 * 1000;
export const VIEWER_START_TIMEOUT_MS = 15 * 1000;
export const VIEWER_INPUT_TIMEOUT_MS = 5 * 1000;

export const DEFAULT_STREAM_MAX_WIDTH = 1280;
export const DEFAULT_STREAM_MAX_HEIGHT = 800;
export const DEFAULT_STREAM_QUALITY = 60;
const MIN_STREAM_DIMENSION = 100;
const MAX_STREAM_DIMENSION = 3840;
const MIN_STREAM_QUALITY = 1;
const MAX_STREAM_QUALITY = 100;

export const HELD_BY_PERSON_CODE = 'held_by_person';
export const HELD_BY_PERSON_MESSAGE = 'a person has control of this tab; retry later';

export function heldByPersonErrorPayload(): { error: { code: string; message: string } } {
  return {
    error: {
      code: HELD_BY_PERSON_CODE,
      message: HELD_BY_PERSON_MESSAGE,
    },
  };
}

export function heldByPersonResult(): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(heldByPersonErrorPayload()),
      },
    ],
    isError: true,
  };
}

export interface ParsedStreamQuery {
  profile: string;
  tabId: number;
  maxWidth: number;
  maxHeight: number;
  quality: number;
}

export type StreamQueryParseResult =
  | { ok: true; value: ParsedStreamQuery }
  | { ok: false; error: string };

function parseIntParam(
  raw: unknown,
  name: string,
  min: number,
  max: number,
  fallback: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: fallback };
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return { ok: false, error: `invalid ${name}` };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return { ok: false, error: `invalid ${name}` };
  }
  return { ok: true, value: num };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validate `/view/stream` query parameters prior to WebSocket upgrade. */
export function parseStreamQuery(
  query: Record<string, unknown> | undefined,
): StreamQueryParseResult {
  if (!query || typeof query !== 'object') {
    return { ok: false, error: 'missing query parameters' };
  }
  const rawProfile = query.profile;
  if (typeof rawProfile !== 'string') {
    return { ok: false, error: 'missing profile' };
  }
  const profile = rawProfile.trim();
  if (profile.length === 0 || profile.length > 200 || hasControlChar(profile)) {
    return { ok: false, error: 'invalid profile' };
  }

  const rawTabId = query.tab_id;
  if (typeof rawTabId !== 'string' || !/^\d+$/.test(rawTabId)) {
    return { ok: false, error: 'invalid tab_id' };
  }
  const tabId = Number(rawTabId);
  if (!Number.isSafeInteger(tabId) || tabId < 0) {
    return { ok: false, error: 'invalid tab_id' };
  }

  const maxWidth = parseIntParam(
    query.max_width,
    'max_width',
    MIN_STREAM_DIMENSION,
    MAX_STREAM_DIMENSION,
    DEFAULT_STREAM_MAX_WIDTH,
  );
  if (!maxWidth.ok) return maxWidth;

  const maxHeight = parseIntParam(
    query.max_height,
    'max_height',
    MIN_STREAM_DIMENSION,
    MAX_STREAM_DIMENSION,
    DEFAULT_STREAM_MAX_HEIGHT,
  );
  if (!maxHeight.ok) return maxHeight;

  const quality = parseIntParam(
    query.quality,
    'quality',
    MIN_STREAM_QUALITY,
    MAX_STREAM_QUALITY,
    DEFAULT_STREAM_QUALITY,
  );
  if (!quality.ok) return quality;

  return {
    ok: true,
    value: {
      profile,
      tabId,
      maxWidth: maxWidth.value,
      maxHeight: maxHeight.value,
      quality: quality.value,
    },
  };
}

interface ViewerFrameWire {
  type: 'frame';
  format: 'jpeg';
  data: string;
  width: number;
  height: number;
  device_scale: number;
  viewport_width: number;
  viewport_height: number;
  page_scale_factor: number;
  offset_top: number;
  ts: number;
  source: ViewerFrameSource;
}

interface ViewerConnection {
  id: string;
  socket: ViewerWebSocket;
  profile: string;
  tabId: number;
  maxWidth: number;
  maxHeight: number;
  quality: number;
  awaitingAck: boolean;
  lastSentFrameTs: number | null;
  pendingFrame: ViewerFrameWire | null;
  notPaintingSent: boolean;
  notPaintingTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

interface TabWatchGroup {
  key: string;
  profile: string;
  tabId: number;
  connectionSerial: number;
  viewerIds: Set<string>;
  captureCeiling: { maxWidth: number; maxHeight: number; quality: number } | null;
  startInFlight: Promise<ViewerStartResult> | null;
  holder: {
    viewerId: string;
    since: string;
    idleTimer: ReturnType<typeof setTimeout>;
    onEnd: Set<() => void>;
  } | null;
  lastMeta: { url: string; title: string; width?: number; height?: number } | null;
  lastFrame: ViewerFrameWire | null;
}

function fireHoldEnd(callbacks: Iterable<() => void>): void {
  for (const cb of callbacks) {
    try {
      cb();
    } catch {
      // Ignore teardown listener failures.
    }
  }
}

const VALID_MOUSE_BUTTONS = new Set<ViewerMouseButton>(['left', 'middle', 'right', 'none']);

function parseClientInput(tabId: number, msg: Record<string, unknown>): ViewerInputPayload | null {
  switch (msg.type) {
    case 'mouse': {
      const action = msg.event;
      if (action !== 'down' && action !== 'up' && action !== 'move') return null;
      if (typeof msg.x !== 'number' || !Number.isFinite(msg.x)) return null;
      if (typeof msg.y !== 'number' || !Number.isFinite(msg.y)) return null;
      if (msg.button !== undefined && !VALID_MOUSE_BUTTONS.has(msg.button as ViewerMouseButton)) {
        return null;
      }
      if (
        msg.click_count !== undefined &&
        (typeof msg.click_count !== 'number' ||
          !Number.isInteger(msg.click_count) ||
          msg.click_count < 0)
      ) {
        return null;
      }
      if (
        msg.modifiers !== undefined &&
        (typeof msg.modifiers !== 'number' || !Number.isInteger(msg.modifiers))
      ) {
        return null;
      }
      return {
        tabId,
        type: 'mouse',
        action,
        x: msg.x,
        y: msg.y,
        ...(msg.button !== undefined ? { button: msg.button as ViewerMouseButton } : {}),
        ...(msg.click_count !== undefined ? { click_count: msg.click_count } : {}),
        ...(msg.modifiers !== undefined ? { modifiers: msg.modifiers } : {}),
      };
    }
    case 'wheel': {
      if (typeof msg.x !== 'number' || !Number.isFinite(msg.x)) return null;
      if (typeof msg.y !== 'number' || !Number.isFinite(msg.y)) return null;
      if (typeof msg.delta_x !== 'number' || !Number.isFinite(msg.delta_x)) return null;
      if (typeof msg.delta_y !== 'number' || !Number.isFinite(msg.delta_y)) return null;
      if (
        msg.modifiers !== undefined &&
        (typeof msg.modifiers !== 'number' || !Number.isInteger(msg.modifiers))
      ) {
        return null;
      }
      return {
        tabId,
        type: 'wheel',
        x: msg.x,
        y: msg.y,
        delta_x: msg.delta_x,
        delta_y: msg.delta_y,
        ...(msg.modifiers !== undefined ? { modifiers: msg.modifiers } : {}),
      };
    }
    case 'key': {
      const action = msg.event;
      if (action !== 'down' && action !== 'up') return null;
      if (typeof msg.key !== 'string' || msg.key.length === 0) return null;
      if (msg.code !== undefined && typeof msg.code !== 'string') return null;
      if (msg.text !== undefined && typeof msg.text !== 'string') return null;
      if (
        msg.key_code !== undefined &&
        (typeof msg.key_code !== 'number' || !Number.isInteger(msg.key_code))
      ) {
        return null;
      }
      if (
        msg.modifiers !== undefined &&
        (typeof msg.modifiers !== 'number' || !Number.isInteger(msg.modifiers))
      ) {
        return null;
      }
      return {
        tabId,
        type: 'key',
        action,
        key: msg.key,
        ...(msg.code !== undefined ? { code: msg.code } : {}),
        ...(msg.text !== undefined ? { text: msg.text } : {}),
        ...(msg.key_code !== undefined ? { key_code: msg.key_code } : {}),
        ...(msg.modifiers !== undefined ? { modifiers: msg.modifiers } : {}),
      };
    }
    case 'text': {
      if (typeof msg.text !== 'string' || msg.text.length === 0) return null;
      return {
        tabId,
        type: 'text',
        text: msg.text,
      };
    }
    default:
      return null;
  }
}

function sendJson(socket: ViewerWebSocket, payload: Record<string, unknown>): boolean {
  try {
    // ReadyState 1 === OPEN in ws.
    if (socket.readyState !== 1) return false;
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function closeSocketQuietly(socket: ViewerWebSocket, code = 1000, reason = ''): void {
  try {
    if (socket.readyState === 0 || socket.readyState === 1) {
      socket.close(code, reason);
    }
  } catch {
    // Ignore close errors on torn-down sockets.
  }
}

function groupKey(profile: string, tabId: number): string {
  return `${profile}\0${tabId}`;
}

export class ViewerStreamManager {
  private viewers = new Map<string, ViewerConnection>();
  private tabGroups = new Map<string, TabWatchGroup>();
  /** Tabs in which a person works through /view/turn. */
  private holds = new Map<
    string,
    { profile: string; tabId: number; since: string; onEnd: Set<() => void> }
  >();
  private registry: ProfileRegistry = profileRegistry;
  private installed = false;
  private unsubscribes: Array<() => void> = [];

  /** Subscribe to extension pushes and profile connect/disconnect events once. */
  public install(registry: ProfileRegistry = profileRegistry): void {
    if (this.installed && this.registry === registry) return;
    this.uninstall();
    this.registry = registry;
    this.installed = true;
    this.unsubscribes = [
      registry.onMessage(NativeMessageType.VIEWER_FRAME, (profile, payload) => {
        this.handleFrame(profile, payload as ViewerFramePayload);
      }),
      registry.onMessage(NativeMessageType.VIEWER_META, (profile, payload) => {
        this.handleMeta(profile, payload as ViewerMetaPayload);
      }),
      registry.onMessage(NativeMessageType.VIEWER_EVENT, (profile, payload) => {
        this.handleEvent(profile, payload as ViewerEventPayload);
      }),
      registry.onMessage(NativeMessageType.VIEWER_HEARTBEAT, (profile, payload) => {
        this.handleHeartbeat(profile, payload as ViewerHeartbeatPayload);
      }),
      registry.onRegister((profile) => {
        this.handleProfileRegister(profile);
      }),
      registry.onDeregister((profile) => {
        this.handleProfileDeregister(profile);
      }),
    ];
  }

  public uninstall(): void {
    for (const unsub of this.unsubscribes) {
      try {
        unsub();
      } catch {
        // Ignore cleanup failure.
      }
    }
    this.unsubscribes = [];
    this.installed = false;
  }

  public getHolder(profile: string, tabId: number): { kind: 'person'; since: string } | null {
    const holder = this.holderOf(profile, tabId);
    return holder ? { kind: 'person', since: holder.since } : null;
  }

  public isHeld(profile: string, tabId: number): boolean {
    return Boolean(this.holderOf(profile, tabId));
  }

  private holderOf(profile: string, tabId: number) {
    const key = groupKey(profile, tabId);
    return this.holds.get(key) ?? this.tabGroups.get(key)?.holder;
  }

  /** A person has the tab until the returned function runs. */
  public hold(profile: string, tabId: number): () => void {
    const key = groupKey(profile, tabId);
    const hold = { profile, tabId, since: new Date().toISOString(), onEnd: new Set<() => void>() };
    this.holds.set(key, hold);
    return () => {
      if (this.holds.get(key) !== hold) return;
      this.holds.delete(key);
      fireHoldEnd(hold.onEnd);
    };
  }

  /** Run `cb` once the current person holding this tab releases control; if not held, runs immediately. */
  public onHoldEnd(profile: string, tabId: number, cb: () => void): () => void {
    const holder = this.holderOf(profile, tabId);
    if (!holder) {
      fireHoldEnd([cb]);
      return () => {};
    }
    holder.onEnd.add(cb);
    return () => {
      holder.onEnd.delete(cb);
    };
  }

  public heldTabIdsIn(profile: string): number[] {
    const ids: number[] = [];
    for (const group of this.tabGroups.values()) {
      if (group.profile === profile && group.holder) {
        ids.push(group.tabId);
      }
    }
    for (const hold of this.holds.values()) if (hold.profile === profile) ids.push(hold.tabId);
    return ids;
  }

  public activeStreamCount(): number {
    return this.viewers.size;
  }

  public async attach(socket: ViewerWebSocket, query: ParsedStreamQuery): Promise<void> {
    if (this.viewers.size >= MAX_VIEWER_STREAMS) {
      sendJson(socket, {
        type: 'error',
        code: 'too_many_streams',
        message: `maximum of ${MAX_VIEWER_STREAMS} concurrent viewer streams reached`,
      });
      closeSocketQuietly(socket, 1008, 'too_many_streams');
      return;
    }

    const serial = this.registry.getConnectionSerial(query.profile);
    if (serial === null) {
      sendJson(socket, {
        type: 'error',
        code: 'no_profile',
        message: 'profile is not connected',
      });
      closeSocketQuietly(socket, 1008, 'no_profile');
      return;
    }

    const viewer: ViewerConnection = {
      id: randomUUID(),
      socket,
      profile: query.profile,
      tabId: query.tabId,
      maxWidth: query.maxWidth,
      maxHeight: query.maxHeight,
      quality: query.quality,
      awaitingAck: false,
      lastSentFrameTs: null,
      pendingFrame: null,
      notPaintingSent: false,
      notPaintingTimer: null,
      closed: false,
    };

    const key = groupKey(query.profile, query.tabId);
    let group = this.tabGroups.get(key);
    if (!group) {
      group = {
        key,
        profile: query.profile,
        tabId: query.tabId,
        connectionSerial: serial,
        viewerIds: new Set(),
        captureCeiling: null,
        startInFlight: null,
        holder: null,
        lastMeta: null,
        lastFrame: null,
      };
      this.tabGroups.set(key, group);
    }

    this.viewers.set(viewer.id, viewer);
    group.viewerIds.add(viewer.id);

    socket.on('close', () => {
      this.detachViewer(viewer);
    });
    socket.on('error', () => {
      this.detachViewer(viewer);
    });
    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      this.handleClientMessage(viewer, raw);
    });

    this.armNotPaintingTimer(viewer);

    const started = await this.ensureGroupCapture(group);
    if (viewer.closed) return;

    if (!started.ok) {
      sendJson(viewer.socket, {
        type: 'error',
        code: started.code,
        message: started.message,
      });
      closeSocketQuietly(viewer.socket, 1011, started.code);
      this.detachViewer(viewer);
      return;
    }

    if (group.lastMeta) {
      sendJson(viewer.socket, {
        type: 'meta',
        url: group.lastMeta.url,
        title: group.lastMeta.title,
        ...(group.lastMeta.width !== undefined ? { width: group.lastMeta.width } : {}),
        ...(group.lastMeta.height !== undefined ? { height: group.lastMeta.height } : {}),
      });
    }

    if (group.holder) {
      sendJson(viewer.socket, {
        type: 'control',
        holder: 'person',
        since: group.holder.since,
      });
    } else {
      sendJson(viewer.socket, {
        type: 'control',
        holder: 'agent',
      });
    }

    if (group.lastFrame && !viewer.awaitingAck) {
      this.sendFrameToViewer(viewer, group.lastFrame);
    }
  }

  public closeAll(): void {
    for (const group of this.tabGroups.values()) {
      if (group.holder) group.holder.onEnd.clear();
    }
    const allViewers = [...this.viewers.values()];
    for (const viewer of allViewers) {
      closeSocketQuietly(viewer.socket, 1001, 'server stopping');
      this.detachViewer(viewer);
    }
    for (const group of this.tabGroups.values()) {
      if (group.holder) clearTimeout(group.holder.idleTimer);
    }
    this.viewers.clear();
    this.tabGroups.clear();
  }

  public resetForTests(): void {
    for (const viewer of this.viewers.values()) {
      if (viewer.notPaintingTimer) {
        clearTimeout(viewer.notPaintingTimer);
        viewer.notPaintingTimer = null;
      }
      viewer.closed = true;
      closeSocketQuietly(viewer.socket, 1000, 'test reset');
    }
    for (const group of this.tabGroups.values()) {
      if (group.holder) clearTimeout(group.holder.idleTimer);
    }
    this.viewers.clear();
    this.tabGroups.clear();
  }

  private armNotPaintingTimer(viewer: ViewerConnection): void {
    if (viewer.notPaintingTimer) {
      clearTimeout(viewer.notPaintingTimer);
      viewer.notPaintingTimer = null;
    }
    if (viewer.closed) return;
    viewer.notPaintingTimer = setTimeout(() => {
      viewer.notPaintingTimer = null;
      if (viewer.closed || viewer.notPaintingSent) return;
      viewer.notPaintingSent = true;
      sendJson(viewer.socket, {
        type: 'error',
        code: 'not_painting',
        message: 'no frames received from tab within 10s',
      });
    }, NOT_PAINTING_TIMEOUT_MS);
    viewer.notPaintingTimer.unref?.();
  }

  private sendFrameToViewer(viewer: ViewerConnection, wireFrame: ViewerFrameWire): void {
    if (viewer.closed) return;
    if (sendJson(viewer.socket, wireFrame as unknown as Record<string, unknown>)) {
      viewer.awaitingAck = true;
      viewer.lastSentFrameTs = wireFrame.ts;
      viewer.pendingFrame = null;
      viewer.notPaintingSent = false;
      this.armNotPaintingTimer(viewer);
    }
  }

  private computeGroupCeiling(group: TabWatchGroup): {
    maxWidth: number;
    maxHeight: number;
    quality: number;
  } {
    let maxWidth = DEFAULT_STREAM_MAX_WIDTH;
    let maxHeight = DEFAULT_STREAM_MAX_HEIGHT;
    let quality = DEFAULT_STREAM_QUALITY;
    let first = true;
    for (const id of group.viewerIds) {
      const v = this.viewers.get(id);
      if (!v || v.closed) continue;
      if (first) {
        maxWidth = v.maxWidth;
        maxHeight = v.maxHeight;
        quality = v.quality;
        first = false;
      } else {
        maxWidth = Math.max(maxWidth, v.maxWidth);
        maxHeight = Math.max(maxHeight, v.maxHeight);
        quality = Math.max(quality, v.quality);
      }
    }
    return { maxWidth, maxHeight, quality };
  }

  private async ensureGroupCapture(group: TabWatchGroup): Promise<ViewerStartResult> {
    while (group.startInFlight) {
      const prior = await group.startInFlight;
      if (group.viewerIds.size === 0) return prior;
      if (!prior.ok) break;
    }

    const ceiling = this.computeGroupCeiling(group);
    const prev = group.captureCeiling;
    if (
      prev &&
      prev.maxWidth >= ceiling.maxWidth &&
      prev.maxHeight >= ceiling.maxHeight &&
      prev.quality >= ceiling.quality &&
      group.lastMeta
    ) {
      return { ok: true, ...group.lastMeta };
    }

    const startOp = (async (): Promise<ViewerStartResult> => {
      group.captureCeiling = ceiling;
      try {
        const reply = await this.registry.sendRequest(
          group.profile,
          {
            tabId: group.tabId,
            maxWidth: ceiling.maxWidth,
            maxHeight: ceiling.maxHeight,
            quality: ceiling.quality,
          },
          NativeMessageType.VIEWER_START,
          VIEWER_START_TIMEOUT_MS,
        );
        if (reply?.status !== 'success') {
          group.captureCeiling = prev;
          const connected = this.registry.getConnectionSerial(group.profile) !== null;
          return {
            ok: false,
            code: connected ? 'debugger_unavailable' : 'profile_gone',
            message:
              typeof reply?.error === 'string'
                ? reply.error
                : connected
                  ? 'failed to start capture'
                  : 'profile disconnected during start',
          };
        }
        const res = reply.data as ViewerStartResult;
        if (!res || typeof res.ok !== 'boolean') {
          group.captureCeiling = prev;
          return {
            ok: false,
            code: 'debugger_unavailable',
            message: 'extension returned malformed viewer start response',
          };
        }
        if (!res.ok) {
          group.captureCeiling = prev;
          return res;
        }
        // Detach already sent VIEWER_STOP when the last viewer left; never send a
        // duplicate STOP from this continuation or we could kill a newer group's START.
        if (this.tabGroups.get(group.key) !== group || group.viewerIds.size === 0) {
          return res;
        }
        group.lastMeta = {
          url: res.url,
          title: res.title,
          ...(res.width !== undefined ? { width: res.width } : {}),
          ...(res.height !== undefined ? { height: res.height } : {}),
        };
        if (group.holder && this.registry.getConnectionSerial(group.profile) !== null) {
          void this.registry
            .sendRequest(
              group.profile,
              { tabId: group.tabId, held: true },
              NativeMessageType.VIEWER_SET_HELD,
              VIEWER_INPUT_TIMEOUT_MS,
            )
            .catch(() => {});
        }
        return res;
      } catch {
        group.captureCeiling = prev;
        const connected = this.registry.getConnectionSerial(group.profile) !== null;
        return {
          ok: false,
          code: connected ? 'debugger_unavailable' : 'profile_gone',
          message: connected
            ? 'failed to attach viewer to tab'
            : 'profile disconnected during start',
        };
      }
    })();

    group.startInFlight = startOp;
    try {
      return await startOp;
    } finally {
      if (group.startInFlight === startOp) {
        group.startInFlight = null;
      }
    }
  }

  private handleFrame(profile: string, payload: ViewerFramePayload): void {
    if (!payload || typeof payload.tabId !== 'number') return;
    const group = this.tabGroups.get(groupKey(profile, payload.tabId));
    if (!group) return;

    if (group.lastMeta) {
      group.lastMeta.width = payload.width;
      group.lastMeta.height = payload.height;
    }

    const wireFrame: ViewerFrameWire = {
      type: 'frame',
      format: 'jpeg',
      data: payload.data,
      width: payload.width,
      height: payload.height,
      device_scale: payload.device_scale,
      viewport_width: payload.viewport_width,
      viewport_height: payload.viewport_height,
      page_scale_factor: payload.page_scale_factor,
      offset_top: payload.offset_top,
      ts: payload.ts,
      source: payload.source,
    };
    group.lastFrame = wireFrame;

    for (const viewerId of group.viewerIds) {
      const viewer = this.viewers.get(viewerId);
      if (!viewer || viewer.closed) continue;

      if (!viewer.awaitingAck) {
        this.sendFrameToViewer(viewer, wireFrame);
      } else {
        // Flow control: keep only the newest unacked frame per viewer and reset
        // the stall timer since the capture source is still producing frames.
        viewer.pendingFrame = wireFrame;
        viewer.notPaintingSent = false;
        this.armNotPaintingTimer(viewer);
      }
    }
  }

  private handleMeta(profile: string, payload: ViewerMetaPayload): void {
    if (!payload || typeof payload.tabId !== 'number') return;
    const group = this.tabGroups.get(groupKey(profile, payload.tabId));
    if (!group) return;

    group.lastMeta = {
      url: payload.url,
      title: payload.title,
      ...(payload.width !== undefined ? { width: payload.width } : {}),
      ...(payload.height !== undefined ? { height: payload.height } : {}),
    };

    const wire = {
      type: 'meta',
      url: payload.url,
      title: payload.title,
      ...(payload.width !== undefined ? { width: payload.width } : {}),
      ...(payload.height !== undefined ? { height: payload.height } : {}),
    };

    for (const viewerId of group.viewerIds) {
      const viewer = this.viewers.get(viewerId);
      if (!viewer || viewer.closed) continue;
      sendJson(viewer.socket, wire);
    }
  }

  private handleEvent(profile: string, payload: ViewerEventPayload): void {
    if (!payload || typeof payload.tabId !== 'number') return;
    const group = this.tabGroups.get(groupKey(profile, payload.tabId));
    if (!group) return;
    this.closeGroupWithError(group, payload.code, payload.message);
  }

  private handleHeartbeat(profile: string, payload: ViewerHeartbeatPayload): void {
    if (!payload || typeof payload.tabId !== 'number') return;
    const group = this.tabGroups.get(groupKey(profile, payload.tabId));
    if (!group) return;
    for (const viewerId of group.viewerIds) {
      const viewer = this.viewers.get(viewerId);
      if (!viewer || viewer.closed || viewer.notPaintingSent || viewer.lastSentFrameTs === null) {
        continue;
      }
      this.armNotPaintingTimer(viewer);
    }
  }

  private handleProfileRegister(profile: string): void {
    const currentSerial = this.registry.getConnectionSerial(profile);
    if (currentSerial === null) return;
    const stale: TabWatchGroup[] = [];
    for (const group of this.tabGroups.values()) {
      if (group.profile === profile && group.connectionSerial !== currentSerial) {
        stale.push(group);
      }
    }
    for (const group of stale) {
      this.closeGroupWithError(group, 'profile_gone', 'profile reconnected');
    }
  }

  private handleProfileDeregister(profile: string): void {
    const affected: TabWatchGroup[] = [];
    for (const group of this.tabGroups.values()) {
      if (group.profile === profile) affected.push(group);
    }
    for (const group of affected) {
      this.closeGroupWithError(group, 'profile_gone', 'profile disconnected');
    }
  }

  private closeGroupWithError(group: TabWatchGroup, code: string, message: string): void {
    let heldEnded: Array<() => void> = [];
    if (group.holder) {
      clearTimeout(group.holder.idleTimer);
      heldEnded = [...group.holder.onEnd];
      group.holder.onEnd.clear();
      group.holder = null;
    }
    this.tabGroups.delete(group.key);
    const ids = [...group.viewerIds];
    group.viewerIds.clear();
    for (const viewerId of ids) {
      const viewer = this.viewers.get(viewerId);
      if (!viewer) continue;
      this.viewers.delete(viewerId);
      if (viewer.notPaintingTimer) {
        clearTimeout(viewer.notPaintingTimer);
        viewer.notPaintingTimer = null;
      }
      if (!viewer.closed) {
        viewer.closed = true;
        sendJson(viewer.socket, { type: 'error', code, message });
        closeSocketQuietly(viewer.socket, 1000, code);
      }
    }
    if (heldEnded.length > 0 && code !== 'tab_closed' && code !== 'profile_gone') {
      fireHoldEnd(heldEnded);
    }
  }

  private resetIdleTimer(group: TabWatchGroup): void {
    if (!group.holder) return;
    clearTimeout(group.holder.idleTimer);
    group.holder.idleTimer = this.createIdleTimer(group);
  }

  private createIdleTimer(group: TabWatchGroup): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.releaseHold(group, true);
    }, HOLD_IDLE_TIMEOUT_MS);
    timer.unref?.();
    return timer;
  }

  private acquireHold(group: TabWatchGroup, viewer: ViewerConnection): void {
    if (this.holds.has(group.key) || (group.holder && group.holder.viewerId !== viewer.id)) {
      sendJson(viewer.socket, {
        type: 'error',
        code: 'held_by_other_viewer',
        message: 'another viewer holds control of this tab',
      });
      return;
    }
    if (group.holder && group.holder.viewerId === viewer.id) {
      this.resetIdleTimer(group);
      sendJson(viewer.socket, {
        type: 'control',
        holder: 'person',
        since: group.holder.since,
      });
      return;
    }

    const since = new Date().toISOString();
    group.holder = {
      viewerId: viewer.id,
      since,
      idleTimer: this.createIdleTimer(group),
      onEnd: new Set(),
    };

    if (this.registry.getConnectionSerial(group.profile) !== null) {
      void this.registry
        .sendRequest(
          group.profile,
          { tabId: group.tabId, held: true },
          NativeMessageType.VIEWER_SET_HELD,
          VIEWER_INPUT_TIMEOUT_MS,
        )
        .catch(() => {});
    }

    for (const id of group.viewerIds) {
      const v = this.viewers.get(id);
      if (v && !v.closed) {
        sendJson(v.socket, { type: 'control', holder: 'person', since });
      }
    }
  }

  private releaseHold(
    group: TabWatchGroup,
    notifyExtension = true,
    fireEnd = true,
  ): Array<() => void> {
    if (!group.holder) return [];
    clearTimeout(group.holder.idleTimer);
    const onEnd = [...group.holder.onEnd];
    group.holder.onEnd.clear();
    group.holder = null;

    let extDone: Promise<unknown> | null = null;
    if (notifyExtension && this.registry.getConnectionSerial(group.profile) !== null) {
      extDone = this.registry
        .sendRequest(
          group.profile,
          { tabId: group.tabId, held: false },
          NativeMessageType.VIEWER_SET_HELD,
          VIEWER_INPUT_TIMEOUT_MS,
        )
        .catch(() => {});
    }

    for (const id of group.viewerIds) {
      const v = this.viewers.get(id);
      if (v && !v.closed) {
        sendJson(v.socket, { type: 'control', holder: 'agent' });
      }
    }

    if (fireEnd && onEnd.length > 0) {
      if (extDone) void extDone.finally(() => fireHoldEnd(onEnd));
      else fireHoldEnd(onEnd);
    }
    return onEnd;
  }

  private detachViewer(viewer: ViewerConnection): void {
    if (viewer.closed && !this.viewers.has(viewer.id)) return;
    viewer.closed = true;
    viewer.pendingFrame = null;
    if (viewer.notPaintingTimer) {
      clearTimeout(viewer.notPaintingTimer);
      viewer.notPaintingTimer = null;
    }
    this.viewers.delete(viewer.id);

    const key = groupKey(viewer.profile, viewer.tabId);
    const group = this.tabGroups.get(key);
    if (!group) return;

    group.viewerIds.delete(viewer.id);
    const isLastViewer = group.viewerIds.size === 0;
    let deferredHoldEnd: Array<() => void> = [];
    if (group.holder?.viewerId === viewer.id) {
      deferredHoldEnd = this.releaseHold(group, !isLastViewer, !isLastViewer);
    }

    if (isLastViewer) {
      this.tabGroups.delete(key);
      if (this.registry.getConnectionSerial(group.profile) !== null) {
        const stopDone = this.registry
          .sendRequest(
            group.profile,
            { tabId: group.tabId },
            NativeMessageType.VIEWER_STOP,
            VIEWER_INPUT_TIMEOUT_MS,
          )
          .catch(() => {});
        if (deferredHoldEnd.length > 0) {
          void stopDone.finally(() => fireHoldEnd(deferredHoldEnd));
        }
      } else if (deferredHoldEnd.length > 0) {
        fireHoldEnd(deferredHoldEnd);
      }
    }
  }

  private handleClientMessage(
    viewer: ViewerConnection,
    raw: Buffer | ArrayBuffer | Buffer[],
  ): void {
    if (viewer.closed) return;
    const key = groupKey(viewer.profile, viewer.tabId);
    const group = this.tabGroups.get(key);
    if (!group) return;

    let msg: Record<string, unknown>;
    try {
      const text = Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : Buffer.from(raw).toString('utf8');
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('invalid');
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      sendJson(viewer.socket, {
        type: 'error',
        code: 'bad_message',
        message: 'invalid viewer message',
      });
      return;
    }

    switch (msg.type) {
      case 'ack': {
        if (
          typeof msg.ts !== 'number' ||
          viewer.lastSentFrameTs === null ||
          msg.ts !== viewer.lastSentFrameTs
        ) {
          return;
        }
        viewer.awaitingAck = false;
        if (viewer.pendingFrame) {
          const next = viewer.pendingFrame;
          viewer.pendingFrame = null;
          this.sendFrameToViewer(viewer, next);
        }
        return;
      }
      case 'take': {
        this.acquireHold(group, viewer);
        return;
      }
      case 'release': {
        if (group.holder?.viewerId === viewer.id) {
          this.releaseHold(group, true);
        }
        return;
      }
      case 'mouse':
      case 'wheel':
      case 'key':
      case 'text': {
        if (group.holder?.viewerId !== viewer.id) {
          sendJson(viewer.socket, {
            type: 'error',
            code: 'not_holder',
            message: 'take control of the tab before sending input',
          });
          return;
        }
        const input = parseClientInput(viewer.tabId, msg);
        if (!input) {
          sendJson(viewer.socket, {
            type: 'error',
            code: 'invalid_input',
            message: 'invalid input parameters',
          });
          return;
        }
        this.resetIdleTimer(group);
        if (this.registry.getConnectionSerial(group.profile) === null) return;
        void this.registry
          .sendRequest(
            group.profile,
            input,
            NativeMessageType.VIEWER_INPUT,
            VIEWER_INPUT_TIMEOUT_MS,
          )
          .then((reply) => {
            if (reply?.status !== 'success' && !viewer.closed) {
              sendJson(viewer.socket, {
                type: 'error',
                code: 'input_failed',
                message: 'failed to deliver input to tab',
              });
            }
          })
          .catch(() => {
            if (!viewer.closed) {
              sendJson(viewer.socket, {
                type: 'error',
                code: 'input_failed',
                message: 'failed to deliver input to tab',
              });
            }
          });
        return;
      }
      default: {
        sendJson(viewer.socket, {
          type: 'error',
          code: 'bad_message',
          message: 'unknown viewer message type',
        });
      }
    }
  }
}

export const viewerStreamManager = new ViewerStreamManager();
