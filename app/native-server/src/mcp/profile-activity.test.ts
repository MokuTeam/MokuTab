import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { WatchManager } from './browser-watch';
import { FN_RUN_TOOL, handleFnToolCall, profileDriver, resetFnRuntime } from './browser-functions';
import { ActionLog, ActionLogSwitch } from './action-log';
import { FnRegistry, toYaml } from './fn-registry';
import { FnRunsLog } from './fn-runs-log';
import type { BridgeModule } from './module-api';
import { createToolRouter, resetFnDepsForTest } from './register-tools';
import { resetReloadExtensionState } from './reload-extension';
import { resetBridgeTabHygiene, scheduleBridgeSweep } from './tab-hygiene';
import { bridgeTrackedTabs } from './tab-leases';
import { profileActivity, requestedInventorySession } from '../server/profile-activity';
import { profileRegistry } from '../server/profile-registry';
import { viewerStreamManager } from '../server/viewer-stream';

class FakeProfileSocket extends EventEmitter {
  public sent: Array<{ type: string; payload: any; requestId?: string }> = [];
  public closed = false;
  public onCallTool?: (
    msg: { type: string; payload: any; requestId: string },
    reply: (payload: any) => void,
  ) => void;
  public onReload?: (
    msg: { type: string; payload: any; requestId: string },
    reply: (payload: any) => void,
  ) => void;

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

    if (msg.type === NativeMessageType.AGENT_TAB_OPEN) {
      reply({ status: 'success', data: { tabId: 101, windowId: 7 } });
      return;
    }
    if (msg.type === NativeMessageType.AGENT_TAB_NAVIGATE) {
      reply({
        status: 'success',
        data: {
          exists: true,
          tabId: msg.payload?.tabId ?? 101,
          url: 'https://example.com/',
          status: 'complete',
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
          active: false,
          window_focused: false,
        },
      });
      return;
    }
    if (msg.type === NativeMessageType.AGENT_TAB_CLOSE) {
      reply({ status: 'success', data: { closed: true } });
      return;
    }
    if (msg.type === NativeMessageType.DEV_EXTENSION_INFO) {
      reply({
        status: 'success',
        data: { version: '2.11.0', built_at: '2026-12-14T00:00:00.000Z', owns_bridge: false },
      });
      return;
    }
    if (msg.type === NativeMessageType.DEV_RELOAD_EXTENSION) {
      if (this.onReload) {
        this.onReload(msg, reply);
        return;
      }
      reply({ status: 'success', data: {} });
      return;
    }
    if (msg.type === NativeMessageType.WATCH_PROBE) {
      const tabIds: number[] = Array.isArray(msg.payload?.tabIds) ? msg.payload.tabIds : [101];
      reply({
        status: 'success',
        data: {
          engine: 'userScripts',
          results: tabIds.map((tabId) => ({
            tabId,
            url: 'https://example.com/',
            title: 'Example',
            ok: true,
            value: { count: 1 },
          })),
        },
      });
      return;
    }
    if (msg.type === NativeMessageType.CALL_TOOL) {
      if (this.onCallTool) {
        this.onCallTool(msg, reply);
        return;
      }
      reply({ status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } });
      return;
    }
    reply({ status: 'success', data: {} });
  }
}

function memorySwitch(off: string[] = []) {
  const disabled = new Set(off);
  return {
    isEnabled: (id: string) => !disabled.has(id),
  };
}

const parseText = (result: any): any => JSON.parse((result.content?.[0] as any).text);

describe('chrome_list_profiles last_call_at, last_call_since, and active_watches', () => {
  const sockets: FakeProfileSocket[] = [];
  const tempDirs: string[] = [];
  const watchManagers: WatchManager[] = [];
  let prevAgentProfiles: string | undefined;
  let prevStrictTabs: string | undefined;
  let prevFnDir: string | undefined;
  let prevFnStateDir: string | undefined;
  let prevActionLog: string | undefined;
  let clock = Date.UTC(2026, 11, 14, 5, 0, 0);

  function connectProfile(name: string): FakeProfileSocket {
    const sock = new FakeProfileSocket();
    sockets.push(sock);
    profileRegistry.register(name, sock);
    return sock;
  }

  function makeWatchManager(): WatchManager {
    const mgr = new WatchManager({
      probe: async (profile, payload) => {
        const reply = await profileRegistry.sendRequest(
          profile,
          payload,
          NativeMessageType.WATCH_PROBE,
          5000,
        );
        if (reply?.status !== 'success') {
          throw new Error(reply?.error || 'watch probe failed');
        }
        return reply.data;
      },
      isConnected: (profile) => profileRegistry.getConnectedProfiles().includes(profile),
      now: () => clock,
      stateFile: null,
    });
    watchManagers.push(mgr);
    return mgr;
  }

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    prevAgentProfiles = process.env.MOKUTAB_AGENT_PROFILES;
    prevStrictTabs = process.env.MOKUTAB_STRICT_TABS;
    prevFnDir = process.env.MOKUTAB_FN_DIR;
    prevFnStateDir = process.env.MOKUTAB_FN_STATE_DIR;
    prevActionLog = process.env.MOKUTAB_ACTION_LOG;

    delete process.env.MOKUTAB_AGENT_PROFILES;
    delete process.env.MOKUTAB_STRICT_TABS;
    process.env.MOKUTAB_ACTION_LOG = '0';

    jest.spyOn(console, 'error').mockImplementation(() => {});
    clock = Date.UTC(2026, 11, 14, 5, 0, 0);
    profileActivity.resetForTest(() => clock);
    resetBridgeTabHygiene();
    resetFnDepsForTest();
    resetFnRuntime();
    resetReloadExtensionState();
  });

  afterEach(() => {
    for (const mgr of watchManagers.splice(0)) {
      mgr.stopAll();
    }
    for (const sock of sockets.splice(0)) {
      sock.closed = true;
      sock.emit('close');
    }
    resetBridgeTabHygiene();
    resetFnDepsForTest();
    resetFnRuntime();
    resetReloadExtensionState();
    jest.restoreAllMocks();

    const restoreEnv = (key: string, val: string | undefined) => {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    };
    restoreEnv('MOKUTAB_AGENT_PROFILES', prevAgentProfiles);
    restoreEnv('MOKUTAB_STRICT_TABS', prevStrictTabs);
    restoreEnv('MOKUTAB_FN_DIR', prevFnDir);
    restoreEnv('MOKUTAB_FN_STATE_DIR', prevFnStateDir);
    restoreEnv('MOKUTAB_ACTION_LOG', prevActionLog);

    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('starts with empty last_call_at, empty active_watches, and last_call_since equal to bridge start time', async () => {
    const router = createToolRouter({
      switch: memorySwitch(),
      watchManager: makeWatchManager(),
    });
    const listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at).toEqual({});
    expect(listed.active_watches).toEqual({});
    expect(listed.last_call_since).toBe('2026-12-14T05:00:00.000Z');
    router.close();
  });

  test('stamps at send immediately while in flight, updates again at finish, survives disconnect, and shows across sessions', async () => {
    const workSock = connectProfile('work');
    let releaseReply: (() => void) | null = null;
    workSock.onCallTool = (_msg, reply) => {
      releaseReply = () =>
        reply({ status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } });
    };

    const mgr = makeWatchManager();
    const sessionA = createToolRouter({ switch: memorySwitch(), watchManager: mgr });
    const sessionB = createToolRouter({ switch: memorySwitch(), watchManager: mgr });

    clock += 10_000;
    const inFlight = sessionA.handleToolCall('chrome_click_element', {
      profile: 'work',
      tabId: 12,
      selector: '#save',
    });

    // While the call is still waiting on the extension reply, last_call_at already reflects send time.
    expect(releaseReply).not.toBeNull();
    const listedInFlight = parseText(await sessionB.handleToolCall('chrome_list_profiles', {}));
    expect(listedInFlight.last_call_at).toEqual({
      work: '2026-12-14T05:00:10.000Z',
    });

    // Advance clock before the reply resolves, then confirm finish moves the timestamp forward again.
    clock += 5_000;
    releaseReply!();
    await inFlight;

    const listedAfterFinish = parseText(await sessionB.handleToolCall('chrome_list_profiles', {}));
    expect(listedAfterFinish.last_call_at).toEqual({
      work: '2026-12-14T05:00:15.000Z',
    });
    expect(listedAfterFinish.last_call_since).toBe('2026-12-14T05:00:00.000Z');

    // A later call moves it forward further, and closing the socket keeps it in last_call_at.
    clock += 30_000;
    workSock.onCallTool = undefined;
    await sessionA.handleToolCall('get_windows_and_tabs', { profile: 'work' });
    workSock.closed = true;
    workSock.emit('close');
    sockets.length = 0;

    const listedAfterDisconnect = parseText(
      await sessionB.handleToolCall('chrome_list_profiles', {}),
    );
    expect(listedAfterDisconnect.connected_profiles).toEqual([]);
    expect(listedAfterDisconnect.last_call_at).toEqual({
      work: '2026-12-14T05:00:45.000Z',
    });

    sessionA.close();
    sessionB.close();
  });

  test('counts extension errors, tool errors, and post-send transport failures when socket closes mid-flight', async () => {
    const workSock = connectProfile('work');
    const router = createToolRouter({
      switch: memorySwitch(),
      watchManager: makeWatchManager(),
    });

    // 1. Extension status error
    workSock.onCallTool = (_msg, reply) => reply({ status: 'error', error: 'ElementNotFound' });
    clock += 20_000;
    const errRes1 = await router.handleToolCall('chrome_click_element', {
      profile: 'work',
      tabId: 10,
      selector: '#missing',
    });
    expect(errRes1.isError).toBe(true);
    let listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at.work).toBe('2026-12-14T05:00:20.000Z');

    // 2. Tool result with isError: true
    workSock.onCallTool = (_msg, reply) =>
      reply({
        status: 'success',
        data: { content: [{ type: 'text', text: 'boom' }], isError: true },
      });
    clock += 25_000;
    const errRes2 = await router.handleToolCall('chrome_click_element', {
      profile: 'work',
      tabId: 10,
      selector: '#boom',
    });
    expect(errRes2.isError).toBe(true);
    listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at.work).toBe('2026-12-14T05:00:45.000Z');

    // 3. Real post-send rejection: socket closes right after socket.send without replying.
    workSock.onCallTool = () => {
      queueMicrotask(() => {
        workSock.closed = true;
        workSock.emit('close');
      });
    };
    clock += 15_000;
    const errRes3 = await router.handleToolCall('chrome_click_element', {
      profile: 'work',
      tabId: 10,
      selector: '#drop',
    });
    sockets.length = 0;
    expect(errRes3.isError).toBe(true);
    expect((errRes3.content[0] as any).text).toContain('ProfileCallFailed');
    listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at.work).toBe('2026-12-14T05:01:00.000Z');

    router.close();
  });

  test('does not count pre-send refusals, held tabs answered in bridge, disabled modules, or pre-aborted non-lease cancels', async () => {
    const workSock = connectProfile('work');
    const switches = memorySwitch(['workato']);
    const router = createToolRouter({ switch: switches, watchManager: makeWatchManager() });
    clock += 10_000;

    // 1. ProfileNotConnected
    const rMissing = await router.handleToolCall('get_windows_and_tabs', { profile: 'missing' });
    expect(rMissing.isError).toBe(true);

    // 2. Argument errors (empty profile, invalid tabId)
    const rBadProfile = await router.handleToolCall('get_windows_and_tabs', { profile: '' });
    const rBadTab = await router.handleToolCall('chrome_switch_profile', {
      profile: 'work',
      tabId: -1,
    });
    expect(rBadProfile.isError).toBe(true);
    expect(rBadTab.isError).toBe(true);

    // 3. Switched-off module tool
    const rOff = await router.handleToolCall('workato_whoami', { profile: 'work' });
    expect(rOff.isError).toBe(true);

    // 4. Held tab answered in the bridge (held_by_person)
    jest
      .spyOn(viewerStreamManager, 'isHeld')
      .mockImplementation((p, id) => p === 'work' && id === 55);
    const rHeld = await router.handleToolCall('chrome_click_element', {
      profile: 'work',
      tabId: 55,
      selector: '#go',
    });
    expect(rHeld.isError).toBe(true);
    expect(JSON.stringify(rHeld)).toContain('held_by_person');

    // 5. ProfileLocked refusal
    await router.handleToolCall('chrome_switch_profile', { profile: 'work', lock: true });
    const rLocked = await router.handleToolCall('get_windows_and_tabs', { profile: 'other' });
    expect(rLocked.isError).toBe(true);

    // 6. StrictTabs refusal
    process.env.MOKUTAB_STRICT_TABS = '1';
    const rStrict = await router.handleToolCall('chrome_get_web_content', {});
    expect(rStrict.isError).toBe(true);
    delete process.env.MOKUTAB_STRICT_TABS;

    // 7. Cancelled before send on a non-lease tool: distinct message, nothing sent
    const ctrl = new AbortController();
    ctrl.abort();
    const rCancelled = await router.handleToolCall(
      'chrome_click_element',
      { profile: 'work', tabId: 12, selector: '#cancel' },
      ctrl.signal,
    );
    expect(rCancelled.isError).toBe(true);
    expect((rCancelled.content[0] as any).text).toContain('nothing was run');

    // 8. ProfileNotAllowed refusal
    process.env.MOKUTAB_AGENT_PROFILES = 'other';
    const rNotAllowed = await router.handleToolCall('get_windows_and_tabs', { profile: 'work' });
    expect(rNotAllowed.isError).toBe(true);
    delete process.env.MOKUTAB_AGENT_PROFILES;

    expect(workSock.sent.filter((m) => Boolean(m.requestId))).toHaveLength(0);
    const listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at).toEqual({});
    router.close();
  });

  test('counts pre-aborted chrome_lease_tab open/close cleanup and mid-flight cancels whose work finishes later', async () => {
    const workSock = connectProfile('work');
    const stagingSock = connectProfile('staging');
    const mgr = makeWatchManager();

    // Pre-aborted chrome_lease_tab on "work"
    const leaseRouter = createToolRouter({ switch: memorySwitch(), watchManager: mgr });
    clock += 10_000;
    const preAbort = new AbortController();
    preAbort.abort();
    const leaseCancelled = await leaseRouter.handleToolCall(
      'chrome_lease_tab',
      { profile: 'work' },
      preAbort.signal,
    );
    expect(leaseCancelled.isError).toBe(true);
    // Handler keeps running to close the opened tab.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(workSock.sent.some((m) => m.type === NativeMessageType.AGENT_TAB_OPEN)).toBe(true);
    expect(workSock.sent.some((m) => m.type === NativeMessageType.AGENT_TAB_CLOSE)).toBe(true);
    const afterLease = parseText(await leaseRouter.handleToolCall('chrome_list_profiles', {}));
    expect(afterLease.last_call_at).toEqual({ work: '2026-12-14T05:00:10.000Z' });
    leaseRouter.close();

    // Mid-flight cancel while a module handler continues running inside trackCall
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let handlerFinished!: () => void;
    const handlerDone = new Promise<void>((resolve) => {
      handlerFinished = resolve;
    });
    let releaseExtensionReply: (() => void) | null = null;
    stagingSock.onCallTool = (_msg, reply) => {
      releaseExtensionReply = () =>
        reply({ status: 'success', data: { content: [{ type: 'text', text: 'late-ok' }] } });
    };

    const slowModule: BridgeModule = {
      id: 'slow_mod',
      title: 'SlowMod',
      instructions: '',
      tools: [],
      owns: (name) => name === 'slow_tool',
      handle: async (_name, _args, ctx) => {
        await gate;
        const res = await ctx.callExtension('get_windows_and_tabs', {});
        handlerFinished();
        return res;
      },
    };

    const router = createToolRouter({
      modules: [slowModule],
      switch: memorySwitch(),
      watchManager: mgr,
    });
    const observer = createToolRouter({ switch: memorySwitch(), watchManager: mgr });

    const cancelCtrl = new AbortController();
    const pendingCall = router.handleToolCall(
      'slow_tool',
      { profile: 'staging' },
      cancelCtrl.signal,
    );
    cancelCtrl.abort();
    const clientRes = await pendingCall;
    expect(clientRes.isError).toBe(true);
    expect((clientRes.content[0] as any).text).toContain('the browser may still finish the action');

    // Now the underlying call continues after client cancel: reaches staging via callExtension.
    clock += 7_000;
    releaseGate();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(releaseExtensionReply).not.toBeNull();
    expect(
      parseText(await observer.handleToolCall('chrome_list_profiles', {})).last_call_at.staging,
    ).toBe('2026-12-14T05:00:17.000Z');

    clock += 3_000;
    releaseExtensionReply!();
    await handlerDone;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      parseText(await observer.handleToolCall('chrome_list_profiles', {})).last_call_at.staging,
    ).toBe('2026-12-14T05:00:20.000Z');

    router.close();
    observer.close();
  });

  test('does not count chrome_list_profiles, chrome_bridge_info, direct background sends, sweepBridgeTabs, or scheduled sweep timers', async () => {
    const workSock = connectProfile('work');
    const router = createToolRouter({
      switch: memorySwitch(),
      watchManager: makeWatchManager(),
    });
    clock += 10_000;

    await router.handleToolCall('chrome_bridge_info', {});
    await router.handleToolCall('chrome_list_profiles', {});

    // Direct background request outside an MCP call
    await profileRegistry.sendRequest(
      'work',
      { tabId: 99 },
      NativeMessageType.AGENT_TAB_INFO,
      5000,
    );

    // 1. Expired tracked tab 777 swept inside chrome_list_profiles
    const oldMs = Date.now() - 60 * 60 * 1000;
    bridgeTrackedTabs.track('work', 777, 'expired-session', oldMs, {
      pane: null,
      session: null,
      mcp_session_started: oldMs,
    });
    const listedRes = await router.handleToolCall('chrome_list_profiles', {});
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(
      workSock.sent.some(
        (m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 777,
      ),
    ).toBe(true);
    expect(parseText(listedRes).last_call_at).toEqual({});

    // 2. Scheduled sweep timer: keep trackCall open across timer firing so only exit() blocks the stamp.
    bridgeTrackedTabs.track('work', 888, 'expired-session-2', oldMs, {
      pane: null,
      session: null,
      mcp_session_started: oldMs,
    });
    await profileActivity.trackCall(async () => {
      scheduleBridgeSweep(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 35));
      expect(
        workSock.sent.some(
          (m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 888,
        ),
      ).toBe(true);
      expect(profileActivity.snapshot().last_call_at).toEqual({});
    });
    expect(parseText(await router.handleToolCall('chrome_list_profiles', {})).last_call_at).toEqual(
      {},
    );
    router.close();
  });

  test('WatchManager.init skips empty-profile entries and scheduled interval exits ALS scope while call stays open', async () => {
    const workSock = connectProfile('work');
    const stateDir = makeTempDir('mokutab-watch-state-');
    const stateFile = path.join(stateDir, 'watches.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        seq: 0,
        events: [],
        watches: [
          {
            id: 'damaged-empty-profile',
            name: null,
            profile: '',
            tabIds: [1],
            urls: [],
            script: 'return 1;',
            everyMs: 10_000,
            key: null,
            createdAt: clock - 1_000,
            expiresAt: clock + 60_000,
          },
          {
            id: 'valid-work-watch',
            name: null,
            profile: 'work',
            tabIds: [11],
            urls: [],
            script: 'return 1;',
            everyMs: 10_000,
            key: null,
            createdAt: clock - 1_000,
            expiresAt: clock + 60_000,
          },
        ],
        tabs: {},
      }),
    );

    const realSetInterval = global.setInterval;
    const intervalSpy = jest
      .spyOn(global, 'setInterval')
      .mockImplementation(((cb: (...args: any[]) => void, _ms?: number, ...args: any[]) =>
        realSetInterval(cb, 10, ...args)) as typeof setInterval);

    const watches = new WatchManager({
      probe: async (profile, payload) => {
        const reply = await profileRegistry.sendRequest(
          profile,
          payload,
          NativeMessageType.WATCH_PROBE,
          5000,
        );
        if (reply?.status !== 'success') throw new Error(reply?.error || 'watch probe failed');
        return reply.data;
      },
      isConnected: (profile) => profileRegistry.getConnectedProfiles().includes(profile),
      now: () => clock,
      stateFile,
    });
    watchManagers.push(watches);

    try {
      await profileActivity.trackCall(async () => {
        watches.init();
        expect(watches.activeCountsByProfile()).toEqual({ work: 1 });
        expect(watches.has('damaged-empty-profile')).toBe(false);

        await new Promise((resolve) => setTimeout(resolve, 35));
        expect(workSock.sent.some((m) => m.type === NativeMessageType.WATCH_PROBE)).toBe(true);
        expect(profileActivity.snapshot().last_call_at).toEqual({});
      });
      expect(profileActivity.snapshot().last_call_at).toEqual({});
    } finally {
      watches.stopAll();
      intervalSpy.mockRestore();
    }
  });

  test('browser-functions ensureSweep interval and onTabHoldEnd callback exit ALS scope while call stays open', async () => {
    const fnDir = makeTempDir('mokutab-fn-exit-');
    const fnStateDir = makeTempDir('mokutab-fn-exit-state-');
    const workSock = connectProfile('work');

    const registry = new FnRegistry(fnDir);
    const log = new FnRunsLog(path.join(fnStateDir, 'fn-runs'));

    // 1. ensureSweep interval exits ALS scope while the call remains open
    const realSetInterval = global.setInterval;
    const intervalSpy = jest
      .spyOn(global, 'setInterval')
      .mockImplementation(((cb: (...args: any[]) => void, _ms?: number, ...args: any[]) =>
        realSetInterval(cb, 10, ...args)) as typeof setInterval);

    try {
      const depsSweep = {
        registry,
        log,
        driverFor: (profile: string) =>
          profileDriver(profile, (target, payload, type, timeoutMs) =>
            profileRegistry.sendRequest(target, payload, type, timeoutMs),
          ),
        connectedProfiles: () => profileRegistry.getConnectedProfiles(),
        activeProfile: () => profileRegistry.getActiveProfile(),
        now: () => clock,
      };

      await profileActivity.trackCall(async () => {
        const preview = await handleFnToolCall(
          FN_RUN_TOOL,
          {
            definition: {
              name: 'example.pause_preview',
              description: 'Pause for sweep exit test',
              kind: 'read',
              params: {
                type: 'object',
                properties: {
                  note: { type: 'string' },
                },
              },
              target: { url: 'https://example.com/' },
              steps: [
                { id: 'go', type: 'navigate', url: 'https://example.com/' },
                { id: 'wait', type: 'pause', needs: ['note'], message: 'Need note' },
                { id: 'done', type: 'finish', value: { note: '{note}' } },
              ],
            },
            params: {},
            profile: 'work',
          },
          {},
          depsSweep,
        );
        expect(preview.isError).not.toBe(true);

        // Clear lastCallAt while the trackCall scope stays open, then advance past PENDING_TTL_MS.
        profileActivity.resetForTest(() => clock);
        workSock.sent.length = 0;
        clock += 11 * 60_000;
        await new Promise((resolve) => setTimeout(resolve, 35));

        expect(
          workSock.sent.some(
            (m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 101,
          ),
        ).toBe(true);
        expect(profileActivity.snapshot().last_call_at).toEqual({});
      });
    } finally {
      resetFnRuntime();
      intervalSpy.mockRestore();
    }

    // 2. onTabHoldEnd callback exits ALS scope when invoked during an open MCP call
    let held = true;
    let capturedHoldEnd: (() => void) | null = null;
    const depsHold = {
      registry,
      log,
      driverFor: (profile: string) =>
        profileDriver(profile, (target, payload, type, timeoutMs) =>
          profileRegistry.sendRequest(target, payload, type, timeoutMs),
        ),
      connectedProfiles: () => profileRegistry.getConnectedProfiles(),
      activeProfile: () => profileRegistry.getActiveProfile(),
      now: () => clock,
      isTabHeld: () => held,
      onTabHoldEnd: (_profile: string, _tabId: number, cb: () => void) => {
        capturedHoldEnd = cb;
        return () => {};
      },
    };

    const heldRes = await handleFnToolCall(
      FN_RUN_TOOL,
      {
        definition: {
          name: 'example.held_read',
          description: 'Read while held',
          kind: 'read',
          target: { url: 'https://example.com/' },
          steps: [
            { id: 'go', type: 'navigate', url: 'https://example.com/' },
            { id: 'done', type: 'finish', value: { ok: true } },
          ],
        },
        profile: 'work',
      },
      {},
      depsHold,
    );
    expect(heldRes.isError).not.toBe(true);
    expect(capturedHoldEnd).not.toBeNull();

    profileActivity.resetForTest(() => clock);
    workSock.sent.length = 0;
    held = false;

    await profileActivity.trackCall(async () => {
      capturedHoldEnd!();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(
        workSock.sent.some(
          (m) => m.type === NativeMessageType.AGENT_TAB_CLOSE && m.payload?.tabId === 101,
        ),
      ).toBe(true);
      expect(profileActivity.snapshot().last_call_at).toEqual({});
    });
    expect(profileActivity.snapshot().last_call_at).toEqual({});
  });

  test('tracks active_watches per profile, ignores watch ticks in last_call_at, filters by agent_profiles, and drops stopped/expired watches', async () => {
    const workSock = connectProfile('work');
    connectProfile('staging');
    const watches = makeWatchManager();
    const router = createToolRouter({ switch: memorySwitch(), watchManager: watches });

    clock += 10_000;
    const w1 = parseText(
      await router.handleToolCall('chrome_watch_start', {
        profile: 'work',
        tabIds: [11],
        script: 'return 1;',
        ttl_minutes: 5,
      }),
    );
    clock += 1_000;
    const w2 = parseText(
      await router.handleToolCall('chrome_watch_start', {
        profile: 'work',
        tabIds: [12],
        script: 'return 2;',
        ttl_minutes: 5,
      }),
    );
    clock += 1_000;
    await router.handleToolCall('chrome_watch_start', {
      profile: 'staging',
      tabIds: [21],
      script: 'return 3;',
      ttl_minutes: 5,
    });

    // Initial probes counted in last_call_at; active_watches reports 2 for work and 1 for staging.
    let listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.active_watches).toEqual({ staging: 1, work: 2 });
    expect(listed.last_call_at).toEqual({
      staging: '2026-12-14T05:00:12.000Z',
      work: '2026-12-14T05:00:11.000Z',
    });

    // agent_profiles filters active_watches too.
    process.env.MOKUTAB_AGENT_PROFILES = 'work';
    const filtered = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(filtered.active_watches).toEqual({ work: 2 });
    expect(filtered.last_call_at).toEqual({ work: '2026-12-14T05:00:11.000Z' });
    delete process.env.MOKUTAB_AGENT_PROFILES;

    // Subsequent watch tick sends WATCH_PROBE to workSock but does NOT move last_call_at.work.
    const probesBefore = workSock.sent.filter(
      (m) => m.type === NativeMessageType.WATCH_PROBE,
    ).length;
    clock += 30_000;
    await watches.tick(w1.watch_id);
    const probesAfter = workSock.sent.filter(
      (m) => m.type === NativeMessageType.WATCH_PROBE,
    ).length;
    expect(probesAfter).toBe(probesBefore + 1);
    listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at.work).toBe('2026-12-14T05:00:11.000Z');

    // Stopping a watch drops active_watches.work from 2 to 1.
    await router.handleToolCall('chrome_watch_stop', { watch_id: w2.watch_id });
    listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.active_watches).toEqual({ staging: 1, work: 1 });

    // Advancing clock past ttl_minutes drops expired watches from active_watches.
    clock += 10 * 60_000;
    listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.active_watches).toEqual({});

    router.close();
  });

  test('counts browser function steps, module extension calls, and calls reaching multiple profiles', async () => {
    const fnDir = makeTempDir('mokutab-lastcall-fns-');
    const fnStateDir = makeTempDir('mokutab-lastcall-fnstate-');
    process.env.MOKUTAB_FN_DIR = fnDir;
    process.env.MOKUTAB_FN_STATE_DIR = fnStateDir;
    resetFnDepsForTest();

    connectProfile('work');
    const stagingSock = connectProfile('staging');

    const fnDef = {
      name: 'example.read',
      description: 'Read example page',
      kind: 'read',
      version: 2,
      target: { url: 'https://example.com/' },
      steps: [
        { id: 'go', type: 'navigate', url: 'https://example.com/' },
        { id: 'done', type: 'finish', value: { ok: true } },
      ],
    };
    const fnPath = path.join(fnDir, 'example', 'read.yaml');
    fs.mkdirSync(path.dirname(fnPath), { recursive: true });
    fs.writeFileSync(fnPath, toYaml(fnDef as any));

    stagingSock.onCallTool = (msg, reply) => {
      if (msg.payload?.name === 'workato_pull_recipe') {
        reply({
          status: 'success',
          data: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  id: 1,
                  name: 'Test recipe',
                  version_no: 1,
                  code: { number: 0, provider: 'clock', name: 'scheduled_event', as: 'a1' },
                }),
              },
            ],
          },
        });
        return;
      }
      reply({ status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } });
    };

    const router = createToolRouter({
      switch: memorySwitch(),
      watchManager: makeWatchManager(),
    });

    // 1. Browser function run targeting "work"
    clock += 10_000;
    const fnRes = await router.handleToolCall('chrome_fn_run', {
      name: 'example.read',
      params: {},
      profile: 'work',
    });
    expect(fnRes.isError).not.toBe(true);
    let listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at).toEqual({ work: '2026-12-14T05:00:10.000Z' });

    // 2. Module bridge tool calling ctx.callExtension -> "staging"
    clock += 15_000;
    const modRes = await router.handleToolCall('workato_recipe_validate', {
      profile: 'staging',
      recipe_id: 1,
      ops: [],
    });
    expect(modRes.isError).not.toBe(true);
    expect(
      stagingSock.sent.some(
        (m) => m.type === NativeMessageType.CALL_TOOL && m.payload?.name === 'workato_pull_recipe',
      ),
    ).toBe(true);
    listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at).toEqual({
      staging: '2026-12-14T05:00:25.000Z',
      work: '2026-12-14T05:00:10.000Z',
    });

    // 3. Single MCP call reaching two profiles updates both ("work" and "staging").
    await router.handleToolCall('chrome_lease_tab', { profile: 'work' });
    await router.handleToolCall('chrome_lease_tab', { profile: 'staging' });
    clock += 20_000;
    const closedBoth = await router.handleToolCall('chrome_session_tabs', { action: 'close' });
    expect(closedBoth.isError).not.toBe(true);
    listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at).toEqual({
      staging: '2026-12-14T05:00:45.000Z',
      work: '2026-12-14T05:00:45.000Z',
    });

    router.close();
  });

  test('inventory session runs calls normally, writes to action log, and leaves last_call_at unchanged', async () => {
    const fnDir = makeTempDir('mokutab-inv-fns-');
    const fnStateDir = makeTempDir('mokutab-inv-fnstate-');
    const logRoot = makeTempDir('mokutab-inv-logroot-');
    const logDir = path.join(logRoot, 'action-log');
    const configPath = path.join(logRoot, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ action_log: true }));
    process.env.MOKUTAB_FN_DIR = fnDir;
    process.env.MOKUTAB_FN_STATE_DIR = fnStateDir;
    resetFnDepsForTest();

    const fnDef = {
      name: 'example.inv_read',
      description: 'Read example page',
      kind: 'read',
      version: 1,
      target: { url: 'https://example.com/' },
      steps: [
        { id: 'go', type: 'navigate', url: 'https://example.com/' },
        { id: 'done', type: 'finish', value: { ok: true } },
      ],
    };
    const fnPath = path.join(fnDir, 'example', 'inv_read.yaml');
    fs.mkdirSync(path.dirname(fnPath), { recursive: true });
    fs.writeFileSync(fnPath, toYaml(fnDef as any));

    const workSock = connectProfile('work');
    workSock.onCallTool = (_msg, reply) => {
      reply({
        status: 'success',
        data: { content: [{ type: 'text', text: JSON.stringify({ windows: [{ id: 1 }] }) }] },
      });
    };
    workSock.onReload = (_msg, reply) => {
      reply({ status: 'success', data: {} });
      setTimeout(() => {
        workSock.closed = true;
        connectProfile('work');
      }, 10);
    };

    const actionLog = new ActionLog({
      dir: () => logDir,
      switch: new ActionLogSwitch({ file: () => configPath, env: () => ({}) }),
      now: () => clock,
      bridgeVersion: () => '2.11.0',
    });

    const mgr = makeWatchManager();
    const inventoryRouter = createToolRouter({
      switch: memorySwitch(),
      watchManager: mgr,
      inventorySession: true,
      actionLog,
    });
    const normalRouter = createToolRouter({
      switch: memorySwitch(),
      watchManager: mgr,
    });

    clock += 5_000;
    const invTabsRes = await inventoryRouter.handleToolCall('get_windows_and_tabs', {
      profile: 'work',
    });
    expect(
      workSock.sent.some(
        (m) => m.type === NativeMessageType.CALL_TOOL && m.payload?.name === 'get_windows_and_tabs',
      ),
    ).toBe(true);
    expect(
      parseText(await normalRouter.handleToolCall('chrome_list_profiles', {})).last_call_at,
    ).toEqual({});

    // Same result as a normal session.
    clock += 5_000;
    const normalTabsRes = await normalRouter.handleToolCall('get_windows_and_tabs', {
      profile: 'work',
    });
    expect(invTabsRes).toEqual(normalTabsRes);
    expect(
      parseText(await normalRouter.handleToolCall('chrome_list_profiles', {})).last_call_at,
    ).toEqual({ work: '2026-12-14T05:00:10.000Z' });

    // Later inventory calls (including browser function steps and a real reload) keep the earlier timestamp intact.
    clock += 15_000;
    const invTabsAfter = await inventoryRouter.handleToolCall('get_windows_and_tabs', {
      profile: 'work',
    });
    expect(invTabsAfter.isError).not.toBe(true);
    const invFnRes = await inventoryRouter.handleToolCall('chrome_fn_run', {
      name: 'example.inv_read',
      params: {},
      profile: 'work',
    });
    expect(invFnRes.isError).not.toBe(true);
    const invReloadRes = await inventoryRouter.handleToolCall('chrome_reload_extension', {
      profile: 'work',
    });
    expect(invReloadRes.isError).not.toBe(true);

    expect(
      parseText(await inventoryRouter.handleToolCall('chrome_list_profiles', {})).last_call_at,
    ).toEqual({ work: '2026-12-14T05:00:10.000Z' });

    await actionLog.flush();
    const dayFiles = fs.readdirSync(logDir).filter((f) => f.endsWith('.jsonl'));
    expect(dayFiles.length).toBeGreaterThan(0);
    const records = dayFiles.flatMap((file) =>
      fs
        .readFileSync(path.join(logDir, file), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
    expect(records.some((r) => r.tool === 'get_windows_and_tabs' && r.profile === 'work')).toBe(
      true,
    );

    inventoryRouter.close();
    normalRouter.close();
  });

  test('normal session in parallel with an inventory session still stamps last_call_at', async () => {
    const workSock = connectProfile('work');
    connectProfile('staging');

    let releaseWork!: () => void;
    workSock.onCallTool = (_msg, reply) => {
      releaseWork = () =>
        reply({ status: 'success', data: { content: [{ type: 'text', text: 'work-tabs' }] } });
    };

    const mgr = makeWatchManager();
    const normalRouter = createToolRouter({ switch: memorySwitch(), watchManager: mgr });
    const inventoryRouter = createToolRouter({
      switch: memorySwitch(),
      watchManager: mgr,
      inventorySession: true,
    });

    clock += 10_000;
    const inFlight = normalRouter.handleToolCall('get_windows_and_tabs', { profile: 'work' });

    clock += 5_000;
    const invRes = await inventoryRouter.handleToolCall('get_windows_and_tabs', {
      profile: 'staging',
    });
    expect(invRes.isError).not.toBe(true);

    clock += 5_000;
    releaseWork();
    const normalRes = await inFlight;
    expect(normalRes.isError).not.toBe(true);

    const listed = parseText(await normalRouter.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at).toEqual({
      work: '2026-12-14T05:00:20.000Z',
    });

    normalRouter.close();
    inventoryRouter.close();
  });

  test('requestedInventorySession accepts 1 and true (case-insensitive, trimmed) and rejects other values', () => {
    for (const val of ['1', 'true', 'TRUE', ' 1 ', ' True ']) {
      expect(requestedInventorySession({ headers: { 'x-mokutab-inventory': val } })).toBe(true);
    }
    for (const val of ['0', '', '   ', 'yes', 'false', ['1']]) {
      expect(requestedInventorySession({ headers: { 'x-mokutab-inventory': val } })).toBe(false);
    }
    expect(requestedInventorySession({ headers: {} })).toBe(false);
    expect(requestedInventorySession({})).toBe(false);
  });

  test('chrome_reload_extension check_only does not stamp in a normal session while a real reload does', async () => {
    const workSock = connectProfile('work');
    const stagingSock = connectProfile('staging');
    workSock.onReload = (_msg, reply) => {
      reply({ status: 'success', data: {} });
      setTimeout(() => {
        workSock.closed = true;
        connectProfile('work');
      }, 10);
    };
    stagingSock.onReload = (_msg, reply) => {
      reply({ status: 'success', data: {} });
      setTimeout(() => {
        stagingSock.closed = true;
        connectProfile('staging');
      }, 10);
    };

    const router = createToolRouter({
      switch: memorySwitch(),
      watchManager: makeWatchManager(),
    });

    clock += 10_000;
    const probeRes = await router.handleToolCall('chrome_reload_extension', { check_only: true });
    expect(probeRes.isError).not.toBe(true);
    expect(workSock.sent.some((m) => m.type === NativeMessageType.DEV_EXTENSION_INFO)).toBe(true);
    expect(stagingSock.sent.some((m) => m.type === NativeMessageType.DEV_EXTENSION_INFO)).toBe(
      true,
    );
    expect(parseText(await router.handleToolCall('chrome_list_profiles', {})).last_call_at).toEqual(
      {},
    );

    // Alias workato_reload_extension with check_only: true also stays excluded.
    clock += 5_000;
    const aliasProbeRes = await router.handleToolCall('workato_reload_extension', {
      check_only: true,
    });
    expect(aliasProbeRes.isError).not.toBe(true);
    expect(parseText(await router.handleToolCall('chrome_list_profiles', {})).last_call_at).toEqual(
      {},
    );

    // Real reload with check_only absent stamps the reloaded profile.
    clock += 5_000;
    const workReload = await router.handleToolCall('chrome_reload_extension', {
      profile: 'work',
    });
    expect(workReload.isError).not.toBe(true);
    expect(parseText(workReload).reloaded).toBe(true);
    expect(parseText(await router.handleToolCall('chrome_list_profiles', {})).last_call_at).toEqual(
      { work: '2026-12-14T05:00:20.000Z' },
    );

    // Real reload with check_only: false also stamps the reloaded profile.
    clock += 5_000;
    const stagingReload = await router.handleToolCall('chrome_reload_extension', {
      profile: 'staging',
      check_only: false,
    });
    expect(stagingReload.isError).not.toBe(true);
    expect(parseText(stagingReload).reloaded).toBe(true);
    expect(parseText(await router.handleToolCall('chrome_list_profiles', {})).last_call_at).toEqual(
      {
        staging: '2026-12-14T05:00:25.000Z',
        work: '2026-12-14T05:00:20.000Z',
      },
    );

    router.close();
  });

  test('chrome_list_profiles sets inventory_session: true only on inventory sessions', async () => {
    const mgr = makeWatchManager();
    const invRouter = createToolRouter({
      switch: memorySwitch(),
      watchManager: mgr,
      inventorySession: true,
    });
    const normalRouter = createToolRouter({
      switch: memorySwitch(),
      watchManager: mgr,
    });

    const invListed = parseText(await invRouter.handleToolCall('chrome_list_profiles', {}));
    const normalListed = parseText(await normalRouter.handleToolCall('chrome_list_profiles', {}));

    expect(invListed.inventory_session).toBe(true);
    expect('inventory_session' in normalListed).toBe(false);

    invRouter.close();
    normalRouter.close();
  });

  test('filters last_call_at and active_watches to agent_profiles when MOKUTAB_AGENT_PROFILES is set', async () => {
    connectProfile('work');
    connectProfile('other');
    const unrestricted = createToolRouter({
      switch: memorySwitch(),
      watchManager: makeWatchManager(),
    });

    clock += 5_000;
    await unrestricted.handleToolCall('get_windows_and_tabs', { profile: 'work' });
    clock += 5_000;
    await unrestricted.handleToolCall('get_windows_and_tabs', { profile: 'other' });

    process.env.MOKUTAB_AGENT_PROFILES = 'work';
    const filtered = parseText(await unrestricted.handleToolCall('chrome_list_profiles', {}));
    expect(filtered.agent_profiles).toEqual(['work']);
    expect(filtered.last_call_at).toEqual({ work: '2026-12-14T05:00:05.000Z' });
    expect(filtered.last_call_since).toBe('2026-12-14T05:00:00.000Z');
    expect(filtered.active_watches).toEqual({});

    unrestricted.close();
  });
});
