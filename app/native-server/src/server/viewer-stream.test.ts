import { EventEmitter } from 'node:events';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import supertest from 'supertest';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { Server as ServerClass } from './index';
import { profileRegistry } from './profile-registry';
import { clearViewerTabsCache } from './viewer';
import {
  HOLD_IDLE_TIMEOUT_MS,
  MAX_VIEWER_STREAMS,
  NOT_PAINTING_TIMEOUT_MS,
  ViewerStreamManager,
  parseStreamQuery,
  viewerStreamManager,
} from './viewer-stream';
import { createToolRouter, resetFnDepsForTest } from '../mcp/register-tools';
import { bridgeLeases, bridgeTrackedTabs } from '../mcp/tab-leases';
import { resetBridgeTabHygiene, safeAutoCloseTab } from '../mcp/tab-hygiene';
import { watchManager } from '../mcp/watch-instance';
import {
  resetFnRuntime,
  handleFnToolCall,
  FN_RUN_TOOL,
  type FnDeps,
} from '../mcp/browser-functions';
import { FnRegistry, toYaml } from '../mcp/fn-registry';
import { FnRunsLog } from '../mcp/fn-runs-log';
import type { FnDefinition } from '../mcp/fn-definition';
import type { ViewerWebSocket } from './viewer-stream';

const execFileAsync = promisify(execFile);

class FakeProfileSocket extends EventEmitter {
  public sent: any[] = [];
  public onViewerStart?: (payload: any, reply: (data: any) => void) => void;
  public onViewerInput?: (
    payload: any,
  ) => { status: 'success'; data: any } | { status: 'error'; error: string };
  public nextOpenTabId = 101;
  public closed = false;

  send(raw: string): void {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (!msg.requestId) return;

    const reply = (payload: any) => {
      queueMicrotask(() => {
        if (this.closed) return;
        this.emit(
          'message',
          Buffer.from(JSON.stringify({ responseToRequestId: msg.requestId, payload })),
        );
      });
    };

    if (msg.type === NativeMessageType.VIEWER_START) {
      if (this.onViewerStart) {
        this.onViewerStart(msg.payload, (data) => reply({ status: 'success', data }));
        return;
      }
      reply({
        status: 'success',
        data: { ok: true, url: 'https://example.com/', title: 'Example' },
      });
      return;
    }

    if (msg.type === NativeMessageType.VIEWER_INPUT && this.onViewerInput) {
      reply(this.onViewerInput(msg.payload));
      return;
    }

    if (
      msg.type === NativeMessageType.VIEWER_STOP ||
      msg.type === NativeMessageType.VIEWER_SET_HELD ||
      msg.type === NativeMessageType.VIEWER_INPUT
    ) {
      reply({ status: 'success', data: { ok: true } });
      return;
    }

    if (msg.type === NativeMessageType.AGENT_TAB_OPEN) {
      reply({
        status: 'success',
        data: {
          tabId: this.nextOpenTabId,
          windowId: 7,
          ...(msg.payload?.focused === true ? { focused: true } : {}),
        },
      });
      return;
    }

    if (msg.type === NativeMessageType.AGENT_TAB_INFO) {
      reply({
        status: 'success',
        data: {
          exists: true,
          tabId: msg.payload?.tabId ?? 101,
          url: 'https://example.com/',
          status: 'complete',
          title: 'Example',
        },
      });
      return;
    }

    if (msg.type === NativeMessageType.AGENT_TAB_NAVIGATE) {
      reply({
        status: 'success',
        data: {
          exists: true,
          tabId: msg.payload?.tabId ?? 101,
          url: msg.payload?.url ?? 'https://example.com/',
          status: 'complete',
        },
      });
      return;
    }

    if (msg.type === NativeMessageType.AGENT_TAB_CLOSE) {
      reply({ status: 'success', data: { closed: true, gone: true } });
      return;
    }

    if (msg.type === NativeMessageType.AGENT_TAB_PASTE) {
      reply({ status: 'success', data: { length: 6 } });
      return;
    }

    if (msg.type === NativeMessageType.CALL_TOOL) {
      const name = msg.payload?.name;
      if (name === 'get_windows_and_tabs') {
        reply({
          status: 'success',
          data: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  windows: [
                    {
                      windowId: 7,
                      tabs: [
                        { tabId: 101, url: 'https://example.com/', title: 'Example' },
                        { tabId: 102, url: 'https://example.org/', title: 'Other' },
                      ],
                    },
                  ],
                }),
              },
            ],
          },
        });
        return;
      }
      reply({
        status: 'success',
        data: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: name }) }] },
      });
    }
  }

  pushMessage(type: NativeMessageType, payload: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify({ type, payload })));
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }
}

class FakeViewerSocket extends EventEmitter {
  public readyState = 1;
  public messages: any[] = [];
  public closeCode: number | undefined;
  public closeReason: string | undefined;

  send(raw: string): void {
    this.messages.push(JSON.parse(raw));
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    this.emit('close');
  }

  pushClient(msg: Record<string, unknown>): void {
    this.emit('message', Buffer.from(JSON.stringify(msg)));
  }
}

interface WsHarness {
  socket: any;
  nextMessage(timeoutMs?: number): Promise<any>;
  nextMatching(pred: (msg: any) => boolean, timeoutMs?: number): Promise<any>;
  waitClose(timeoutMs?: number): Promise<{ code: number }>;
  sendJson(msg: Record<string, unknown>): void;
  close(): void;
}

function wrapWs(ws: any): WsHarness {
  const queue: any[] = [];
  const waiters: Array<(msg: any) => void> = [];
  let closedInfo: { code: number } | null = null;
  const closeWaiters: Array<(info: { code: number }) => void> = [];

  ws.on('message', (raw: Buffer | string) => {
    const parsed = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });

  ws.on('close', (code: number) => {
    closedInfo = { code };
    while (closeWaiters.length > 0) {
      closeWaiters.shift()!(closedInfo);
    }
    if (typeof ws.terminate === 'function') {
      queueMicrotask(() => {
        try {
          ws.terminate();
        } catch {
          // Ignore already-terminated sockets.
        }
      });
    }
  });

  const nextMessage = (timeoutMs = 2000): Promise<any> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    const callerErr = new Error('timed out waiting for WS message');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(callerErr);
      }, timeoutMs);
      const onMsg = (msg: any) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  };

  const nextMatching = async (pred: (msg: any) => boolean, timeoutMs = 2000): Promise<any> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = await nextMessage(Math.max(50, deadline - Date.now()));
      if (pred(msg)) return msg;
    }
    throw new Error('timed out waiting for matching WS message');
  };

  const waitClose = (timeoutMs = 2000): Promise<{ code: number }> => {
    if (closedInfo) return Promise.resolve(closedInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for WS close')),
        timeoutMs,
      );
      closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  };

  const close = () => {
    try {
      if (typeof ws.terminate === 'function') ws.terminate();
      else ws.close();
    } catch {
      // Ignore already-closed sockets.
    }
  };

  return {
    socket: ws,
    nextMessage,
    nextMatching,
    waitClose,
    sendJson: (msg) => ws.send(JSON.stringify(msg)),
    close,
  };
}

describe('parseStreamQuery', () => {
  test('accepts required profile and tab_id with defaults and valid bounds', () => {
    expect(parseStreamQuery({ profile: 'work', tab_id: '42' })).toEqual({
      ok: true,
      value: { profile: 'work', tabId: 42, maxWidth: 1280, maxHeight: 800, quality: 60 },
    });
    expect(
      parseStreamQuery({
        profile: ' work ',
        tab_id: '0',
        max_width: '100',
        max_height: '3840',
        quality: '1',
      }),
    ).toEqual({
      ok: true,
      value: { profile: 'work', tabId: 0, maxWidth: 100, maxHeight: 3840, quality: 1 },
    });
    expect(
      parseStreamQuery({
        profile: 'work',
        tab_id: '7',
        max_width: '3840',
        max_height: '100',
        quality: '100',
      }),
    ).toEqual({
      ok: true,
      value: { profile: 'work', tabId: 7, maxWidth: 3840, maxHeight: 100, quality: 100 },
    });
  });

  test('rejects missing or invalid params', () => {
    expect(parseStreamQuery({})).toMatchObject({ ok: false });
    expect(parseStreamQuery({ profile: '', tab_id: '1' })).toMatchObject({ ok: false });
    expect(parseStreamQuery({ profile: 'work' })).toMatchObject({ ok: false });
    expect(parseStreamQuery({ profile: 'work', tab_id: '-1' })).toMatchObject({ ok: false });
    expect(parseStreamQuery({ profile: 'work', tab_id: '1.5' })).toMatchObject({ ok: false });
    expect(parseStreamQuery({ profile: 'work', tab_id: 'abc' })).toMatchObject({ ok: false });
    expect(parseStreamQuery({ profile: 'work', tab_id: '1', max_width: '99' })).toMatchObject({
      ok: false,
    });
    expect(parseStreamQuery({ profile: 'work', tab_id: '1', max_width: '3841' })).toMatchObject({
      ok: false,
    });
    expect(parseStreamQuery({ profile: 'work', tab_id: '1', max_height: '99' })).toMatchObject({
      ok: false,
    });
    expect(parseStreamQuery({ profile: 'work', tab_id: '1', quality: '0' })).toMatchObject({
      ok: false,
    });
    expect(parseStreamQuery({ profile: 'work', tab_id: '1', quality: '101' })).toMatchObject({
      ok: false,
    });
  });
});

describe('Viewer API phase 2 (WS /view/stream, input, takeover)', () => {
  let tmpDataDir: string;
  let prevDataDir: string | undefined;
  let prevChromePort: string | undefined;
  let prevMcpPort: string | undefined;
  let prevFnDir: string | undefined;
  let prevFnStateDir: string | undefined;
  let srv: ServerClass;
  let activeToken: string;
  let initSpy: ReturnType<typeof jest.spyOn>;
  let flushSpy: ReturnType<typeof jest.spyOn>;
  const openSockets: Array<{ close: () => void }> = [];
  const connectedProfiles: Array<{ name: string; sock: FakeProfileSocket }> = [];

  const connectProfile = (name: string) => {
    const sock = new FakeProfileSocket();
    profileRegistry.register(name, sock);
    connectedProfiles.push({ name, sock });
    return sock;
  };

  const connectViewer = async (qs: string, headers: Record<string, string> = {}) => {
    let wrapped!: WsHarness;
    await (srv.getInstance() as any).injectWS(
      `/view/stream?${qs}`,
      {
        headers: {
          authorization: `Bearer ${activeToken}`,
          ...headers,
        },
      },
      {
        onInit: (ws: any) => {
          wrapped = wrapWs(ws);
        },
      },
    );
    openSockets.push(wrapped);
    return wrapped;
  };

  beforeAll(async () => {
    prevDataDir = process.env.MOKUTAB_DATA_DIR;
    prevChromePort = process.env.CHROME_MCP_PORT;
    prevMcpPort = process.env.MCP_HTTP_PORT;
    prevFnDir = process.env.MOKUTAB_FN_DIR;
    prevFnStateDir = process.env.MOKUTAB_FN_STATE_DIR;
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-viewer-stream-'));
    process.env.MOKUTAB_DATA_DIR = tmpDataDir;
    process.env.MOKUTAB_FN_DIR = path.join(tmpDataDir, 'fns');
    process.env.MOKUTAB_FN_STATE_DIR = path.join(tmpDataDir, 'fn-runs');
    initSpy = jest.spyOn(watchManager, 'init').mockImplementation(() => undefined);
    flushSpy = jest.spyOn(watchManager, 'flush').mockImplementation(() => undefined);

    srv = new ServerClass({ transportCloseTimeoutMs: 200 });
    await srv.start(0, {} as any);
    activeToken = fs.readFileSync(path.join(tmpDataDir, 'view-token'), 'utf8').trim();
  });

  afterAll(async () => {
    await srv.stop();
    initSpy.mockRestore();
    flushSpy.mockRestore();
    if (prevDataDir === undefined) delete process.env.MOKUTAB_DATA_DIR;
    else process.env.MOKUTAB_DATA_DIR = prevDataDir;
    if (prevChromePort === undefined) delete process.env.CHROME_MCP_PORT;
    else process.env.CHROME_MCP_PORT = prevChromePort;
    if (prevMcpPort === undefined) delete process.env.MCP_HTTP_PORT;
    else process.env.MCP_HTTP_PORT = prevMcpPort;
    if (prevFnDir === undefined) delete process.env.MOKUTAB_FN_DIR;
    else process.env.MOKUTAB_FN_DIR = prevFnDir;
    if (prevFnStateDir === undefined) delete process.env.MOKUTAB_FN_STATE_DIR;
    else process.env.MOKUTAB_FN_STATE_DIR = prevFnStateDir;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    viewerStreamManager.resetForTests();
    clearViewerTabsCache(profileRegistry);
    resetBridgeTabHygiene();
  });

  afterEach(() => {
    while (openSockets.length > 0) {
      openSockets.pop()!.close();
    }
    viewerStreamManager.resetForTests();
    while (connectedProfiles.length > 0) {
      const { name } = connectedProfiles.pop()!;
      profileRegistry.deregister(name);
    }
    clearViewerTabsCache(profileRegistry);
    resetBridgeTabHygiene();
    jest.restoreAllMocks();
  });

  test('refuses upgrade without valid token (401), with Origin (403), or bad params (400)', async () => {
    await expect(
      (srv.getInstance() as any).injectWS('/view/stream?profile=work&tab_id=101'),
    ).rejects.toThrow(/401/);

    await expect(
      (srv.getInstance() as any).injectWS('/view/stream?profile=work&tab_id=101', {
        headers: { authorization: 'Bearer wrong-token' },
      }),
    ).rejects.toThrow(/401/);

    await expect(
      (srv.getInstance() as any).injectWS('/view/stream?profile=work&tab_id=101', {
        headers: {
          authorization: `Bearer ${activeToken}`,
          origin: 'http://127.0.0.1:5173',
        },
      }),
    ).rejects.toThrow(/403/);

    await expect(
      (srv.getInstance() as any).injectWS('/view/stream?profile=work&quality=500', {
        headers: { authorization: `Bearer ${activeToken}` },
      }),
    ).rejects.toThrow(/400/);

    await expect(
      (srv.getInstance() as any).injectWS('/view/stream?tab_id=101', {
        headers: { authorization: `Bearer ${activeToken}` },
      }),
    ).rejects.toThrow(/400/);
  });

  test('relays frames with ack flow control (newest-frame-wins) and meta updates', async () => {
    const ext = connectProfile('work');
    const viewer = await connectViewer('profile=work&tab_id=101');

    expect(await viewer.nextMessage()).toEqual({
      type: 'meta',
      url: 'https://example.com/',
      title: 'Example',
    });
    expect(await viewer.nextMessage()).toEqual({ type: 'control', holder: 'agent' });

    const frame = (ts: number, source: 'screencast' | 'screenshot' = 'screencast') => ({
      tabId: 101,
      data: `frame-${ts}`,
      width: 640,
      height: 400,
      device_scale: 1,
      viewport_width: 1280,
      viewport_height: 800,
      page_scale_factor: 1,
      offset_top: 0,
      ts,
      source,
    });

    ext.pushMessage(NativeMessageType.VIEWER_FRAME, frame(1, 'screencast'));
    const f1 = await viewer.nextMessage();
    expect(f1).toMatchObject({ type: 'frame', data: 'frame-1', ts: 1, source: 'screencast' });

    // Unacked: ack with wrong ts is ignored (no frame delivered during wait); frame 2 is overwritten by frame 3.
    ext.pushMessage(NativeMessageType.VIEWER_FRAME, frame(2, 'screencast'));
    ext.pushMessage(NativeMessageType.VIEWER_FRAME, frame(3, 'screenshot'));
    viewer.sendJson({ type: 'ack', ts: 999 });
    await expect(viewer.nextMessage(60)).rejects.toThrow(/timed out/i);
    viewer.sendJson({ type: 'ack', ts: 1 });

    const f3 = await viewer.nextMessage();
    expect(f3).toMatchObject({ type: 'frame', data: 'frame-3', ts: 3, source: 'screenshot' });

    // Late joiner on a static tab receives cached latest frame (frame 3) immediately.
    const lateViewer = await connectViewer('profile=work&tab_id=101');
    expect(await lateViewer.nextMessage()).toMatchObject({ type: 'meta' });
    expect(await lateViewer.nextMessage()).toEqual({ type: 'control', holder: 'agent' });
    expect(await lateViewer.nextMessage()).toMatchObject({
      type: 'frame',
      data: 'frame-3',
      ts: 3,
      source: 'screenshot',
    });

    ext.pushMessage(NativeMessageType.VIEWER_META, {
      tabId: 101,
      url: 'https://example.com/next',
      title: 'Next',
    });
    expect(await viewer.nextMessage()).toEqual({
      type: 'meta',
      url: 'https://example.com/next',
      title: 'Next',
    });
  });

  test('shares one capture for two viewers, enforces takeover, input gating, privacy, and GET /view/tabs', async () => {
    const ext = connectProfile('work');
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const v1 = await connectViewer('profile=work&tab_id=101');
    await v1.nextMessage(); // meta
    await v1.nextMessage(); // control

    const v2 = await connectViewer('profile=work&tab_id=101');
    await v2.nextMessage(); // meta
    await v2.nextMessage(); // control

    const startMsgs = ext.sent.filter((m) => m.type === NativeMessageType.VIEWER_START);
    expect(startMsgs).toHaveLength(1);

    // Non-holder input is refused with not_holder and never forwarded.
    v1.sendJson({ type: 'mouse', event: 'down', x: 10, y: 20, button: 'left', click_count: 1 });
    expect(await v1.nextMessage()).toMatchObject({ type: 'error', code: 'not_holder' });
    expect(ext.sent.filter((m) => m.type === NativeMessageType.VIEWER_INPUT)).toHaveLength(0);

    // v1 takes control -> both viewers see control: person.
    v1.sendJson({ type: 'take' });
    const c1 = await v1.nextMessage();
    const c2 = await v2.nextMessage();
    expect(c1).toMatchObject({ type: 'control', holder: 'person' });
    expect(c2).toEqual(c1);
    expect(ext.sent.filter((m) => m.type === NativeMessageType.VIEWER_SET_HELD)).toEqual([
      expect.objectContaining({ payload: { tabId: 101, held: true } }),
    ]);

    // v2 cannot take control while v1 holds it, nor send input.
    v2.sendJson({ type: 'take' });
    expect(await v2.nextMessage()).toMatchObject({ type: 'error', code: 'held_by_other_viewer' });
    v2.sendJson({ type: 'text', text: '2fa-secret-999' });
    expect(await v2.nextMessage()).toMatchObject({ type: 'error', code: 'not_holder' });

    // v1 can send input (rejects legacy "action" alias on wire); failed input sends input_failed without echo.
    v1.sendJson({ type: 'mouse', action: 'down', x: 10, y: 20 });
    expect(await v1.nextMessage()).toMatchObject({ type: 'error', code: 'invalid_input' });

    v1.sendJson({ type: 'text', text: '2fa-secret-999' });
    v1.sendJson({ type: 'bad_kind', text: 'do-not-echo-secret' });
    expect(await v1.nextMessage()).toMatchObject({ type: 'error', code: 'bad_message' });
    ext.onViewerInput = () => ({ status: 'error', error: 'tab crashed' });
    v1.sendJson({ type: 'text', text: 'secret-otp-42' });
    expect(await v1.nextMessage()).toEqual({
      type: 'error',
      code: 'input_failed',
      message: 'failed to deliver input to tab',
    });
    ext.onViewerInput = undefined;
    const allLogs = [...logSpy.mock.calls.flat(), ...errSpy.mock.calls.flat()].join('\n');
    expect(allLogs).not.toContain('2fa-secret-999');
    expect(allLogs).not.toContain('do-not-echo-secret');
    expect(allLogs).not.toContain('secret-otp-42');

    // Lease a tab so GET /view/tabs lists tab 101 (also fills the 2s cache before take).
    const router = createToolRouter({ sessionProfile: 'work' });
    const leased = await router.handleToolCall('chrome_lease_tab', { adopt_tab_id: 101 });
    // Already held by person, so adopting is refused; release temporarily to adopt.
    expect(leased.isError).toBe(true);
    expect(JSON.parse((leased.content[0] as any).text)).toMatchObject({
      error: { code: 'held_by_person', message: 'a person has control of this tab; retry later' },
    });

    v1.sendJson({ type: 'release' });
    expect(await v1.nextMessage()).toEqual({ type: 'control', holder: 'agent' });
    expect(await v2.nextMessage()).toEqual({ type: 'control', holder: 'agent' });

    const adoptRes = await router.handleToolCall('chrome_lease_tab', { adopt_tab_id: 101 });
    expect(adoptRes.isError).not.toBe(true);

    // Warm the /view/tabs 2s cache while held by agent.
    const tabsAgent = await supertest(srv.getInstance().server)
      .get('/view/tabs')
      .set('Authorization', `Bearer ${activeToken}`)
      .expect(200);
    expect(tabsAgent.body.tabs[0].holder.kind).toBe('agent');

    // Takeover via v1 -> GET /view/tabs reflects person immediately even inside 2s cache window.
    v1.sendJson({ type: 'take' });
    const takeCtrl = await v1.nextMessage();
    await v2.nextMessage();
    const tabsPerson = await supertest(srv.getInstance().server)
      .get('/view/tabs')
      .set('Authorization', `Bearer ${activeToken}`)
      .expect(200);
    expect(tabsPerson.body.tabs[0].holder).toEqual({ kind: 'person', since: takeCtrl.since });

    // v1 disconnects -> control reverts to agent, v2 stays open.
    v1.close();
    expect(await v2.nextMessage()).toEqual({ type: 'control', holder: 'agent' });
    const tabsAfterClose = await supertest(srv.getInstance().server)
      .get('/view/tabs')
      .set('Authorization', `Bearer ${activeToken}`)
      .expect(200);
    expect(tabsAfterClose.body.tabs[0].holder.kind).toBe('agent');

    // Last viewer disconnects -> extension receives VIEWER_STOP.
    v2.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(ext.sent.some((m) => m.type === NativeMessageType.VIEWER_STOP)).toBe(true);

    router.close();
  });

  test('refuses acting tools on explicit tabId, lease, release, session pin, and chrome_owner_tabs note while held', async () => {
    const ext = connectProfile('work');
    const now = Date.now();
    bridgeLeases.add({
      lease: 'L1',
      profile: 'work',
      tabId: 101,
      windowId: 7,
      owner: 'sess-1',
      created_at: now,
      last_used: now,
    });

    const viewer = await connectViewer('profile=work&tab_id=101');
    await viewer.nextMessage();
    await viewer.nextMessage();
    viewer.sendJson({ type: 'take' });
    await viewer.nextMessage();

    const router = createToolRouter({ sessionProfile: 'work' });
    const sentBefore = ext.sent.length;

    const jsRes = await router.handleToolCall('chrome_javascript', {
      tabId: 101,
      code: '1 + 1',
    });
    expect(jsRes.isError).toBe(true);
    expect(JSON.parse((jsRes.content[0] as any).text)).toMatchObject({
      error: { code: 'held_by_person', message: 'a person has control of this tab; retry later' },
    });

    const leaseClick = await router.handleToolCall('chrome_click_element', {
      lease: 'L1',
      selector: '#ok',
    });
    expect(leaseClick.isError).toBe(true);
    expect(JSON.parse((leaseClick.content[0] as any).text)).toMatchObject({
      error: { code: 'held_by_person' },
    });

    const noteRes = await router.handleToolCall('chrome_owner_tabs', {
      action: 'note',
      set: 'default',
      tab_id: 101,
      note: 'blocked',
    });
    expect(noteRes.isError).toBe(true);
    expect(JSON.parse((noteRes.content[0] as any).text)).toMatchObject({
      error: { code: 'held_by_person' },
    });

    const relRes = await router.handleToolCall('chrome_release_tab', { lease: 'L1' });
    expect(relRes.isError).toBe(true);
    expect(bridgeLeases.get('L1')).toBeDefined();

    const vPin = await connectViewer('profile=work&tab_id=102');
    await vPin.nextMessage();
    await vPin.nextMessage();
    vPin.sendJson({ type: 'take' });
    await vPin.nextMessage();
    const swRes = await router.handleToolCall('chrome_switch_profile', {
      profile: 'work',
      tabId: 102,
    });
    expect(swRes.isError).not.toBe(true);
    const pinnedClick = await router.handleToolCall('chrome_click_element', { selector: '#ok' });
    expect(pinnedClick.isError).toBe(true);
    expect(JSON.parse((pinnedClick.content[0] as any).text)).toMatchObject({
      error: { code: 'held_by_person' },
    });
    vPin.close();

    expect(
      ext.sent.slice(sentBefore).filter((m) => m.type === NativeMessageType.CALL_TOOL),
    ).toEqual([]);
    router.close();
  });

  test('allows read-only and observe-only calls on a held tab while refusing mutating variants', async () => {
    const ext = connectProfile('work');
    const now = Date.now();
    bridgeLeases.add({
      lease: 'L1',
      profile: 'work',
      tabId: 101,
      windowId: 7,
      owner: 'sess-1',
      created_at: now,
      last_used: now,
    });

    const viewer = await connectViewer('profile=work&tab_id=101');
    await viewer.nextMessage();
    await viewer.nextMessage();
    viewer.sendJson({ type: 'take' });
    await viewer.nextMessage();

    const vObs = await connectViewer('profile=work&tab_id=103');
    await vObs.nextMessage();
    await vObs.nextMessage();
    vObs.sendJson({ type: 'take' });
    await vObs.nextMessage();

    const router = createToolRouter({ sessionProfile: 'work' });

    const observeCases: Array<[string, Record<string, unknown>]> = [
      ['chrome_read_page', { lease: 'L1' }],
      ['chrome_screenshot', { tabId: 103 }],
      ['chrome_console', { tabId: 103 }],
      ['chrome_get_web_content', { tabId: 103 }],
      ['chrome_owner_tabs', { action: 'list' }],
      ['chrome_gif_recorder', { action: 'status' }],
    ];
    for (const [toolName, toolArgs] of observeCases) {
      const okRes = await router.handleToolCall(toolName, toolArgs);
      expect(okRes.isError).not.toBe(true);
    }

    const mutatingObserveVariants: Array<[string, Record<string, unknown>]> = [
      ['chrome_screenshot', { tabId: 103, fullPage: true }],
      ['chrome_screenshot', { tabId: 103, selector: '#main' }],
      ['chrome_console', { tabId: 103, clear: true }],
      ['chrome_console', { tabId: 103, clearAfterRead: true }],
      ['chrome_network_capture', { action: 'stop', tabId: 103 }],
      ['chrome_gif_recorder', { action: 'start', tabId: 103 }],
    ];
    for (const [toolName, toolArgs] of mutatingObserveVariants) {
      const blockedRes = await router.handleToolCall(toolName, toolArgs);
      expect(blockedRes.isError).toBe(true);
      expect(JSON.parse((blockedRes.content[0] as any).text)).toMatchObject({
        error: { code: 'held_by_person' },
      });
    }
    vObs.close();

    // CALL_TOOL always attaches heldTabs (including []) and readOnly after release.
    viewer.sendJson({ type: 'release' });
    await viewer.nextMessage();
    const afterRelease = await router.handleToolCall('chrome_read_page', { lease: 'L1' });
    expect(afterRelease.isError).not.toBe(true);
    const lastCallTool = ext.sent.filter((m) => m.type === NativeMessageType.CALL_TOOL).at(-1);
    expect(lastCallTool?.payload).toMatchObject({
      name: 'chrome_read_page',
      heldTabs: [],
      readOnly: true,
    });
    router.close();
  });

  test('keeps held tabs open across tab hygiene auto-close and chrome_session_tabs close', async () => {
    const ext = connectProfile('work');
    const vHyg = await connectViewer('profile=work&tab_id=104');
    await vHyg.nextMessage();
    await vHyg.nextMessage();
    vHyg.sendJson({ type: 'take' });
    await vHyg.nextMessage();
    const hygieneOutcome = await safeAutoCloseTab('work', 104, { kind: 'tracked', lastUsed: 0 });
    expect(hygieneOutcome).toBe('retry');
    vHyg.close();

    const ownRouter = createToolRouter({ sessionProfile: 'work' });
    ext.nextOpenTabId = 102;
    const vOwn = await connectViewer('profile=work&tab_id=102');
    await vOwn.nextMessage();
    await vOwn.nextMessage();
    const ownLease = JSON.parse(
      (
        (await ownRouter.handleToolCall('chrome_lease_tab', { adopt_tab_id: 102 }))
          .content[0] as any
      ).text,
    );
    expect(ownLease.tabId).toBe(102);
    vOwn.sendJson({ type: 'take' });
    await vOwn.nextMessage();
    const sessionCloseRes = await ownRouter.handleToolCall('chrome_session_tabs', {
      action: 'close',
    });
    expect(sessionCloseRes.isError).not.toBe(true);
    expect(
      ext.sent.some(
        (m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 102,
      ),
    ).toBe(false);
    vOwn.close();
    ownRouter.close();
  });

  test('refuses chrome_fn_run on a held tab via driverFor and allows commit retry with same dedupe key after release', async () => {
    const ext = connectProfile('work');
    const viewer = await connectViewer('profile=work&tab_id=101');
    await viewer.nextMessage();
    await viewer.nextMessage();
    viewer.sendJson({ type: 'take' });
    await viewer.nextMessage();

    const router = createToolRouter({ sessionProfile: 'work' });
    ext.nextOpenTabId = 101;
    try {
      const readFnRes = await router.handleToolCall('chrome_fn_run', {
        definition: {
          name: 'viewer.real.driver.read',
          description: 'Verify real driverFor held tab refusal',
          kind: 'read',
          params: { type: 'object', properties: {} },
          target: { url: 'https://example.com/' },
          steps: [{ id: 's1', type: 'js', code: 'return 1;' }],
        },
      });
      expect(readFnRes.isError).toBe(true);
      expect(JSON.parse((readFnRes.content[0] as any).text)).toMatchObject({
        status: 'failed',
        error: {
          code: 'held_by_person',
          message: 'a person has control of this tab; retry later',
        },
      });

      const commitDef = {
        name: 'viewer.real.driver.commit',
        description: 'Verify refused commit step does not block dedupe retry',
        kind: 'write',
        params: {
          type: 'object',
          properties: { key: { type: 'string' } },
          required: ['key'],
        },
        dedupe_key: '{key}',
        target: { url: 'https://example.com/', host: 'example.com' },
        steps: [
          {
            id: 'c1',
            type: 'tool',
            tool: 'chrome_click_element',
            commit: true,
            args: { selector: '#send' },
          },
        ],
      };

      const commitFnRes = await router.handleToolCall('chrome_fn_run', {
        confirm: true,
        params: { key: 'retry-k1' },
        definition: commitDef,
      });
      expect(commitFnRes.isError).toBe(true);
      expect(JSON.parse((commitFnRes.content[0] as any).text)).toMatchObject({
        status: 'failed',
        error: {
          code: 'held_by_person',
          message: 'a person has control of this tab; retry later',
        },
      });

      // After release, retrying with the same dedupe key runs cleanly.
      viewer.sendJson({ type: 'release' });
      await viewer.nextMessage();
      const retryRes = await router.handleToolCall('chrome_fn_run', {
        confirm: true,
        params: { key: 'retry-k1' },
        definition: commitDef,
      });
      expect(retryRes.isError).not.toBe(true);
      expect(JSON.parse((retryRes.content[0] as any).text)).toMatchObject({
        status: 'ok',
      });

      // Repeating the same dedupe key after a successful commit is refused as a duplicate.
      const dupRes = await router.handleToolCall('chrome_fn_run', {
        confirm: true,
        params: { key: 'retry-k1' },
        definition: commitDef,
      });
      expect(dupRes.isError).toBe(true);
      expect((dupRes.content[0] as any).text).toContain('already committed');

      // A different key value resolves differently and runs cleanly.
      const otherKeyRes = await router.handleToolCall('chrome_fn_run', {
        confirm: true,
        params: { key: 'retry-k2' },
        definition: commitDef,
      });
      expect(otherKeyRes.isError).not.toBe(true);
      expect(JSON.parse((otherKeyRes.content[0] as any).text)).toMatchObject({
        status: 'ok',
      });
    } finally {
      resetFnRuntime();
      router.close();
    }
  });

  test('refuses paste step on a held tab with held_by_person and succeeds after release', async () => {
    const ext = connectProfile('work');
    const viewer = await connectViewer('profile=work&tab_id=101');
    await viewer.nextMessage();
    await viewer.nextMessage();
    viewer.sendJson({ type: 'take' });
    await viewer.nextMessage();

    const pasteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-viewer-paste-'));
    const registryDir = path.join(pasteRoot, 'fns');
    const stateDir = path.join(pasteRoot, 'state');
    const prevFn = process.env.MOKUTAB_FN_DIR;
    const prevState = process.env.MOKUTAB_FN_STATE_DIR;
    process.env.MOKUTAB_FN_DIR = registryDir;
    process.env.MOKUTAB_FN_STATE_DIR = stateDir;
    resetFnDepsForTest();

    const router = createToolRouter({ sessionProfile: 'work' });
    ext.nextOpenTabId = 101;
    try {
      const def: FnDefinition = {
        name: 'viewer.real.driver.paste',
        description: 'Verify paste step held_by_person refusal',
        kind: 'read',
        target: { url: 'https://example.com/', focus: true },
        steps: [
          { id: 'otp', type: 'paste', selector: '#otp' },
          { id: 'done', type: 'finish', value: { len: '{prev.otp.length}' } },
        ],
      };
      const file = path.join(registryDir, 'viewer', 'real.driver.paste.yaml');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, toYaml({ ...def, version: 1 }));
      await execFileAsync('git', ['init', '-q'], { cwd: registryDir });
      await execFileAsync('git', ['add', '.'], { cwd: registryDir });
      await execFileAsync(
        'git',
        [
          '-c',
          'user.name=Person',
          '-c',
          'user.email=user@example.com',
          'commit',
          '-q',
          '-m',
          'add paste fn',
        ],
        { cwd: registryDir },
      );

      const heldPasteRes = await router.handleToolCall('chrome_fn_run', {
        name: def.name,
      });
      expect(heldPasteRes.isError).toBe(true);
      expect(JSON.parse((heldPasteRes.content[0] as any).text)).toMatchObject({
        status: 'failed',
        error: {
          code: 'held_by_person',
          step: 'otp',
          message: 'a person has control of this tab; retry later',
        },
      });
      expect(ext.sent.some((m) => m.type === NativeMessageType.AGENT_TAB_PASTE)).toBe(false);

      viewer.sendJson({ type: 'release' });
      await viewer.nextMessage();

      const releasedPasteRes = await router.handleToolCall('chrome_fn_run', {
        name: def.name,
      });
      expect(releasedPasteRes.isError).not.toBe(true);
      expect(JSON.parse((releasedPasteRes.content[0] as any).text)).toMatchObject({
        status: 'ok',
        result: { len: 6 },
      });
      expect(ext.sent.some((m) => m.type === NativeMessageType.AGENT_TAB_PASTE)).toBe(true);
    } finally {
      resetFnRuntime();
      router.close();
      resetFnDepsForTest();
      if (prevFn === undefined) delete process.env.MOKUTAB_FN_DIR;
      else process.env.MOKUTAB_FN_DIR = prevFn;
      if (prevState === undefined) delete process.env.MOKUTAB_FN_STATE_DIR;
      else process.env.MOKUTAB_FN_STATE_DIR = prevState;
      fs.rmSync(pasteRoot, { recursive: true, force: true });
    }
  });

  test('keeps held function window open until release, closes unheld runs immediately, and closes on socket close', async () => {
    const ext = connectProfile('work');
    const router = createToolRouter({ sessionProfile: 'work' });
    ext.nextOpenTabId = 101;

    try {
      // 1. Run ends while held -> kept for the person, then closed on release after VIEWER_SET_HELD(false).
      const viewer1 = await connectViewer('profile=work&tab_id=101');
      await viewer1.nextMessage();
      await viewer1.nextMessage();
      viewer1.sendJson({ type: 'take' });
      await viewer1.nextMessage();

      const nonFocusFinishDef = {
        name: 'viewer.real.driver.held_finish',
        description: 'Finish while tab is held',
        kind: 'read',
        params: { type: 'object', properties: {} },
        target: { url: 'https://example.com/' },
        steps: [{ id: 's1', type: 'finish', value: { ok: true } }],
      };

      const heldRes = await router.handleToolCall('chrome_fn_run', {
        definition: nonFocusFinishDef,
      });
      expect(heldRes.isError).not.toBe(true);
      expect(JSON.parse((heldRes.content[0] as any).text)).toMatchObject({
        status: 'ok',
        window: {
          tabId: 101,
          profile: 'work',
          kept: true,
          note: 'Left open for the person holding it; it closes when they hand it back.',
        },
      });
      expect(
        ext.sent.some(
          (m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 101,
        ),
      ).toBe(false);

      const sentBeforeRelease = ext.sent.length;
      viewer1.sendJson({ type: 'release' });
      await viewer1.nextMessage(); // control: agent
      await new Promise((r) => setTimeout(r, 20));
      const releaseSlice = ext.sent.slice(sentBeforeRelease);
      const releaseIdx = releaseSlice.findIndex(
        (m) => m.type === NativeMessageType.VIEWER_SET_HELD && m.payload?.held === false,
      );
      const closeIdx = releaseSlice.findIndex(
        (m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 101,
      );
      expect(releaseIdx).toBeGreaterThanOrEqual(0);
      expect(closeIdx).toBeGreaterThan(releaseIdx);

      // Unheld run closes immediately as before.
      const sentBeforeUnheld = ext.sent.length;
      const unheldRes = await router.handleToolCall('chrome_fn_run', {
        definition: nonFocusFinishDef,
      });
      expect(unheldRes.isError).not.toBe(true);
      expect(JSON.parse((unheldRes.content[0] as any).text).window).toBeUndefined();
      expect(
        ext.sent
          .slice(sentBeforeUnheld)
          .some((m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 101),
      ).toBe(true);

      // 2. Run ends while held -> viewer socket closing stops capture and closes the held window.
      viewer1.sendJson({ type: 'take' });
      await viewer1.nextMessage();

      const sentBeforeSocketRun = ext.sent.length;
      const heldJsRes = await router.handleToolCall('chrome_fn_run', {
        definition: {
          name: 'viewer.real.driver.held_socket',
          description: 'Refused step leaves window while held',
          kind: 'read',
          params: { type: 'object', properties: {} },
          target: { url: 'https://example.com/' },
          steps: [{ id: 's1', type: 'js', code: 'return 1;' }],
        },
      });
      expect(heldJsRes.isError).toBe(true);
      expect(JSON.parse((heldJsRes.content[0] as any).text)).toMatchObject({
        status: 'failed',
        error: { code: 'held_by_person' },
        window: {
          tabId: 101,
          profile: 'work',
          kept: true,
          note: 'Left open for the person holding it; it closes when they hand it back.',
        },
      });
      expect(
        ext.sent
          .slice(sentBeforeSocketRun)
          .some((m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 101),
      ).toBe(false);

      const sentBeforeSocketClose = ext.sent.length;
      viewer1.close();
      await new Promise((r) => setTimeout(r, 20));
      const socketCloseSlice = ext.sent.slice(sentBeforeSocketClose);
      const stopIdx = socketCloseSlice.findIndex(
        (m) => m.type === NativeMessageType.VIEWER_STOP && m.payload?.tabId === 101,
      );
      const closeAfterStopIdx = socketCloseSlice.findIndex(
        (m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 101,
      );
      expect(stopIdx).toBeGreaterThanOrEqual(0);
      expect(closeAfterStopIdx).toBeGreaterThan(stopIdx);
    } finally {
      resetFnRuntime();
      router.close();
    }
  });

  test('ignores orphaned START continuation when last viewer leaves and another rejoins mid-start', async () => {
    const ext = connectProfile('work');
    const replies: Array<(data: any) => void> = [];
    ext.onViewerStart = (_payload, reply) => {
      replies.push(reply);
    };

    const p1 = connectViewer('profile=work&tab_id=101');
    await new Promise((r) => setTimeout(r, 20));
    expect(replies).toHaveLength(1);

    // First viewer leaves while START #1 is still in flight -> detach sends VIEWER_STOP.
    const c1 = await p1;
    c1.close();
    await new Promise((r) => setTimeout(r, 20));
    const stopCountAfterDetach = ext.sent.filter(
      (m) => m.type === NativeMessageType.VIEWER_STOP,
    ).length;
    expect(stopCountAfterDetach).toBe(1);

    // Second viewer joins -> START #2 goes out.
    const p2 = connectViewer('profile=work&tab_id=101');
    await new Promise((r) => setTimeout(r, 20));
    expect(replies).toHaveLength(2);

    // Resolving orphaned START #1 must not send another VIEWER_STOP that kills START #2.
    replies[0]({ ok: true, url: 'https://example.com/1', title: 'Stale' });
    await new Promise((r) => setTimeout(r, 20));
    expect(ext.sent.filter((m) => m.type === NativeMessageType.VIEWER_STOP)).toHaveLength(
      stopCountAfterDetach,
    );

    replies[1]({ ok: true, url: 'https://example.com/2', title: 'Fresh' });
    const c2 = await p2;
    expect(await c2.nextMessage()).toMatchObject({ type: 'meta', title: 'Fresh' });
    expect(await c2.nextMessage()).toEqual({ type: 'control', holder: 'agent' });

    ext.pushMessage(NativeMessageType.VIEWER_FRAME, {
      tabId: 101,
      data: 'alive-frame',
      width: 640,
      height: 400,
      device_scale: 1,
      viewport_width: 1280,
      viewport_height: 800,
      page_scale_factor: 1,
      offset_top: 0,
      ts: 55,
      source: 'screencast',
    });
    expect(await c2.nextMessage()).toMatchObject({
      type: 'frame',
      data: 'alive-frame',
      ts: 55,
    });
    c2.close();
  });

  test('serializes concurrent VIEWER_START, handles no_profile, no_tab, reconnect profile_gone, tab_closed, and max 8 streams', async () => {
    // Disconnected profile gets no_profile.
    const vNoProf = await connectViewer('profile=missing&tab_id=101');
    expect(await vNoProf.nextMessage()).toEqual({
      type: 'error',
      code: 'no_profile',
      message: 'profile is not connected',
    });
    await vNoProf.waitClose();

    const ext = connectProfile('work');

    // Slow VIEWER_START + two concurrent viewers -> only ONE VIEWER_START sent.
    let releaseStart!: (data: any) => void;
    ext.onViewerStart = (_payload, reply) => {
      releaseStart = reply;
    };
    const p1 = connectViewer('profile=work&tab_id=101');
    await new Promise((r) => setTimeout(r, 15));
    const p2 = connectViewer('profile=work&tab_id=101');
    await new Promise((r) => setTimeout(r, 15));
    expect(ext.sent.filter((m) => m.type === NativeMessageType.VIEWER_START)).toHaveLength(1);
    releaseStart({ ok: true, url: 'https://example.com/', title: 'Example' });
    const [c1, c2] = await Promise.all([p1, p2]);
    await c1.nextMessage();
    await c1.nextMessage();
    await c2.nextMessage();
    await c2.nextMessage();
    c1.close();
    c2.close();
    await new Promise((r) => setTimeout(r, 20));
    ext.onViewerStart = undefined;

    // Missing tab on start -> no_tab error + close.
    ext.onViewerStart = (_payload, reply) =>
      reply({ ok: false, code: 'no_tab', message: 'tab not found' });
    const vNoTab = await connectViewer('profile=work&tab_id=999');
    expect(await vNoTab.nextMessage()).toEqual({
      type: 'error',
      code: 'no_tab',
      message: 'tab not found',
    });
    await vNoTab.waitClose();
    ext.onViewerStart = undefined;

    // Fill all 8 slots cleanly.
    const filled: WsHarness[] = [];
    for (let i = 0; i < MAX_VIEWER_STREAMS; i++) {
      const v = await connectViewer(`profile=work&tab_id=${200 + i}`);
      await v.nextMessage();
      await v.nextMessage();
      filled.push(v);
    }

    // 9th gets too_many_streams and closes.
    const ninth = await connectViewer('profile=work&tab_id=299');
    expect(await ninth.nextMessage()).toEqual({
      type: 'error',
      code: 'too_many_streams',
      message: `maximum of ${MAX_VIEWER_STREAMS} concurrent viewer streams reached`,
    });
    await ninth.waitClose();

    // Release slots before testing tab_closed, reconnect, and profile_gone.
    for (const v of filled) v.close();
    await new Promise((r) => setTimeout(r, 20));

    const vTab = await connectViewer('profile=work&tab_id=101');
    await vTab.nextMessage();
    await vTab.nextMessage();
    ext.pushMessage(NativeMessageType.VIEWER_EVENT, {
      tabId: 101,
      code: 'tab_closed',
      message: 'tab was closed',
    });
    expect(await vTab.nextMessage()).toEqual({
      type: 'error',
      code: 'tab_closed',
      message: 'tab was closed',
    });
    await vTab.waitClose();

    // Extension reconnects without clean deregister -> closes existing group + releases hold.
    const vReconnect = await connectViewer('profile=work&tab_id=101');
    await vReconnect.nextMessage();
    await vReconnect.nextMessage();
    vReconnect.sendJson({ type: 'take' });
    await vReconnect.nextMessage();
    expect(viewerStreamManager.isHeld('work', 101)).toBe(true);
    connectProfile('work');
    expect(await vReconnect.nextMessage()).toEqual({
      type: 'error',
      code: 'profile_gone',
      message: 'profile reconnected',
    });
    await vReconnect.waitClose();
    expect(viewerStreamManager.isHeld('work', 101)).toBe(false);

    const vProf = await connectViewer('profile=work&tab_id=102');
    await vProf.nextMessage();
    await vProf.nextMessage();
    profileRegistry.deregister('work');
    expect(await vProf.nextMessage()).toEqual({
      type: 'error',
      code: 'profile_gone',
      message: 'profile disconnected',
    });
    await vProf.waitClose();
  });
});

describe('ViewerStreamManager timers (fake timers)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('10-minute idle timeout releases control and resets on input', async () => {
    const mockRegistry = {
      onMessage: () => () => undefined,
      onRegister: () => () => undefined,
      onDeregister: () => () => undefined,
      getConnectionSerial: () => 1,
      sendRequest: jest.fn(async () => ({
        status: 'success',
        data: { ok: true, url: 'https://example.com/', title: 'Example' },
      })),
    } as any;

    const mgr = new ViewerStreamManager();
    mgr.install(mockRegistry);
    const sock = new FakeViewerSocket();
    await mgr.attach(sock as unknown as ViewerWebSocket, {
      profile: 'work',
      tabId: 101,
      maxWidth: 1280,
      maxHeight: 800,
      quality: 60,
    });

    sock.pushClient({ type: 'take' });
    expect(mgr.isHeld('work', 101)).toBe(true);

    jest.advanceTimersByTime(HOLD_IDLE_TIMEOUT_MS - 1000);
    expect(mgr.isHeld('work', 101)).toBe(true);

    // Input resets the 10-minute timer.
    sock.pushClient({ type: 'mouse', event: 'move', x: 50, y: 50 });
    jest.advanceTimersByTime(HOLD_IDLE_TIMEOUT_MS - 1000);
    expect(mgr.isHeld('work', 101)).toBe(true);

    jest.advanceTimersByTime(1000);
    expect(mgr.isHeld('work', 101)).toBe(false);
    expect(sock.messages.at(-1)).toEqual({ type: 'control', holder: 'agent' });

    mgr.resetForTests();
    mgr.uninstall();
  });

  test('emits not_painting after 10s of silence initially or mid-stream', async () => {
    let frameHandler: ((profile: string, payload: any) => void) | null = null;
    const mockRegistry = {
      onMessage: (type: string, fn: any) => {
        if (type === NativeMessageType.VIEWER_FRAME) frameHandler = fn;
        return () => undefined;
      },
      onRegister: () => () => undefined,
      onDeregister: () => () => undefined,
      getConnectionSerial: () => 1,
      sendRequest: jest.fn(async () => ({
        status: 'success',
        data: { ok: true, url: 'https://example.com/', title: 'Example' },
      })),
    } as any;

    const mgr = new ViewerStreamManager();
    mgr.install(mockRegistry);

    const silentSock = new FakeViewerSocket();
    await mgr.attach(silentSock as unknown as ViewerWebSocket, {
      profile: 'work',
      tabId: 301,
      maxWidth: 1280,
      maxHeight: 800,
      quality: 60,
    });

    const paintedSock = new FakeViewerSocket();
    await mgr.attach(paintedSock as unknown as ViewerWebSocket, {
      profile: 'work',
      tabId: 302,
      maxWidth: 1280,
      maxHeight: 800,
      quality: 60,
    });

    jest.advanceTimersByTime(5000);
    frameHandler?.('work', {
      tabId: 302,
      data: 'ok',
      width: 640,
      height: 400,
      device_scale: 1,
      viewport_width: 1280,
      viewport_height: 800,
      page_scale_factor: 1,
      offset_top: 0,
      ts: 5000,
      source: 'screencast',
    });

    // At 10s total (5s after frame): silentSock fired not_painting, paintedSock has not.
    jest.advanceTimersByTime(5000);
    expect(silentSock.messages.some((m) => m.type === 'error' && m.code === 'not_painting')).toBe(
      true,
    );
    expect(paintedSock.messages.some((m) => m.type === 'error' && m.code === 'not_painting')).toBe(
      false,
    );

    // After 10 full seconds with no further frames, paintedSock receives not_painting mid-stream.
    jest.advanceTimersByTime(NOT_PAINTING_TIMEOUT_MS);
    expect(paintedSock.messages.some((m) => m.type === 'error' && m.code === 'not_painting')).toBe(
      true,
    );

    mgr.resetForTests();
    mgr.uninstall();
  });

  test('suppresses false not_painting on a visible static page when extension sends VIEWER_HEARTBEAT', async () => {
    let frameHandler: ((profile: string, payload: any) => void) | null = null;
    let heartbeatHandler: ((profile: string, payload: any) => void) | null = null;
    const mockRegistry = {
      onMessage: (type: string, fn: any) => {
        if (type === NativeMessageType.VIEWER_FRAME) frameHandler = fn;
        if (type === NativeMessageType.VIEWER_HEARTBEAT) heartbeatHandler = fn;
        return () => undefined;
      },
      onRegister: () => () => undefined,
      onDeregister: () => () => undefined,
      getConnectionSerial: () => 1,
      sendRequest: jest.fn(async () => ({
        status: 'success',
        data: { ok: true, url: 'https://example.com/', title: 'Static' },
      })),
    } as any;

    const mgr = new ViewerStreamManager();
    mgr.install(mockRegistry);

    const sock = new FakeViewerSocket();
    await mgr.attach(sock as unknown as ViewerWebSocket, {
      profile: 'work',
      tabId: 303,
      maxWidth: 1280,
      maxHeight: 800,
      quality: 60,
    });

    frameHandler?.('work', {
      tabId: 303,
      data: 'initial',
      width: 640,
      height: 400,
      device_scale: 1,
      viewport_width: 1280,
      viewport_height: 800,
      page_scale_factor: 1,
      offset_top: 0,
      ts: 1000,
      source: 'screencast',
    });

    for (let i = 0; i < 8; i++) {
      jest.advanceTimersByTime(1500);
      heartbeatHandler?.('work', { tabId: 303 });
    }
    expect(sock.messages.filter((m) => m.type === 'frame')).toHaveLength(1);
    expect(sock.messages.some((m) => m.type === 'error' && m.code === 'not_painting')).toBe(false);

    // Once heartbeats stop, 10 s later not_painting fires.
    jest.advanceTimersByTime(NOT_PAINTING_TIMEOUT_MS);
    expect(sock.messages.some((m) => m.type === 'error' && m.code === 'not_painting')).toBe(true);

    mgr.resetForTests();
    mgr.uninstall();
  });

  test('10-minute idle timeout ends hold and closes deferred function window', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-idle-close-'));
    const mockRegistry = {
      onMessage: () => () => undefined,
      onRegister: () => () => undefined,
      onDeregister: () => () => undefined,
      getConnectionSerial: () => 1,
      sendRequest: jest.fn(async () => ({
        status: 'success',
        data: { ok: true, url: 'https://example.com/', title: 'Example' },
      })),
    } as any;

    const mgr = new ViewerStreamManager();
    mgr.install(mockRegistry);
    const closeTab = jest.fn(async () => true);

    try {
      const sock = new FakeViewerSocket();
      await mgr.attach(sock as unknown as ViewerWebSocket, {
        profile: 'work',
        tabId: 101,
        maxWidth: 1280,
        maxHeight: 800,
        quality: 60,
      });
      sock.pushClient({ type: 'take' });
      expect(mgr.isHeld('work', 101)).toBe(true);

      const deps: FnDeps = {
        registry: new FnRegistry(path.join(tmpDir, 'fns')),
        log: new FnRunsLog(path.join(tmpDir, 'runs')),
        driverFor: () => ({
          openTab: async () => ({ tabId: 101, windowId: 7 }),
          closeTab,
          tabInfo: async (tabId) => ({
            exists: true,
            tabId,
            url: 'https://example.com/',
            status: 'complete',
            title: 'Example',
          }),
          navigate: async () => ({
            exists: true,
            tabId: 101,
            url: 'https://example.com/',
            status: 'complete',
          }),
          paste: async () => ({ length: 6 }),
          callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
          sleep: async () => undefined,
          now: () => Date.now(),
        }),
        connectedProfiles: () => ['work'],
        activeProfile: () => 'work',
        now: () => Date.now(),
        isTabHeld: (profile, tabId) => mgr.isHeld(profile, tabId),
        onTabHoldEnd: (profile, tabId, cb) => mgr.onHoldEnd(profile, tabId, cb),
      };

      const res = await handleFnToolCall(
        FN_RUN_TOOL,
        {
          definition: {
            name: 'viewer.timer.held_close',
            description: 'Deferred close on idle timeout',
            kind: 'read',
            target: { url: 'https://example.com/' },
            steps: [{ id: 'done', type: 'finish', value: { ok: true } }],
          },
        },
        { callProfile: 'work', sessionProfile: null },
        deps,
      );
      expect(res.isError).toBeFalsy();
      expect(JSON.parse((res.content[0] as any).text).window).toEqual({
        tabId: 101,
        profile: 'work',
        kept: true,
        note: 'Left open for the person holding it; it closes when they hand it back.',
      });
      expect(closeTab).not.toHaveBeenCalled();

      jest.advanceTimersByTime(HOLD_IDLE_TIMEOUT_MS);
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }

      expect(mgr.isHeld('work', 101)).toBe(false);
      expect(closeTab).toHaveBeenCalledWith(101);
    } finally {
      resetFnRuntime();
      mgr.resetForTests();
      mgr.uninstall();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
