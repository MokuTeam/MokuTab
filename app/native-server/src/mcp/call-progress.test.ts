import { execFile } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { resetFnRuntime, waitForFocusQueueForTest } from './browser-functions';
import {
  createCallProgress,
  createCallProgressFromExtra,
  normalizeProgressToken,
  NOOP_CALL_PROGRESS,
  type ProgressNotification,
} from './call-progress';
import {
  createIdleRestartPoller,
  getInFlightMcpCallCount,
  resetInFlightMcpCallsForTest,
  writeFlag,
} from '../update-checker';
import { FnRegistry, toYaml } from './fn-registry';
import type { BridgeModule } from './module-api';
import { createToolRouter, resetFnDepsForTest } from './register-tools';
import { resetBridgeTabHygiene } from './tab-hygiene';
import { resetReloadExtensionState } from './reload-extension';
import { profileActivity } from '../server/profile-activity';
import { profileRegistry } from '../server/profile-registry';

const execFileAsync = promisify(execFile);

class FakeProfileSocket extends EventEmitter {
  public sent: Array<{ type: string; payload: any; requestId?: string }> = [];
  public closed = false;
  public onMessage?: (
    msg: { type: string; payload: any; requestId: string },
    reply: (payload: any) => void,
  ) => boolean | void;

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

    if (this.onMessage?.(msg, reply)) {
      return;
    }

    if (msg.type === NativeMessageType.AGENT_TAB_OPEN) {
      reply({
        status: 'success',
        data: {
          tabId: 101,
          windowId: 7,
          ...(msg.payload?.focused ? { focused: true } : {}),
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
    if (msg.type === NativeMessageType.AGENT_TAB_NAVIGATE) {
      reply({
        status: 'success',
        data: {
          exists: true,
          tabId: msg.payload?.tabId ?? 101,
          url: msg.payload?.url ?? 'https://example.com/',
          title: 'Example',
          status: 'complete',
        },
      });
      return;
    }
    if (msg.type === NativeMessageType.AGENT_TAB_CLOSE) {
      reply({ status: 'success', data: { closed: true } });
      return;
    }
    if (msg.type === NativeMessageType.CALL_TOOL) {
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

describe('MCP notifications/progress reporting', () => {
  const sockets: FakeProfileSocket[] = [];
  const tempDirs: string[] = [];
  let prevFnDir: string | undefined;
  let prevFnStateDir: string | undefined;
  let prevActionLog: string | undefined;
  let prevUpdateStateDir: string | undefined;

  function connectProfile(name: string): FakeProfileSocket {
    const sock = new FakeProfileSocket();
    sockets.push(sock);
    profileRegistry.register(name, sock);
    return sock;
  }

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    prevFnDir = process.env.MOKUTAB_FN_DIR;
    prevFnStateDir = process.env.MOKUTAB_FN_STATE_DIR;
    prevActionLog = process.env.MOKUTAB_ACTION_LOG;
    prevUpdateStateDir = process.env.MOKUTAB_UPDATE_STATE_DIR;
    process.env.MOKUTAB_ACTION_LOG = '0';

    jest.spyOn(console, 'error').mockImplementation(() => {});
    profileActivity.resetForTest();
    resetBridgeTabHygiene();
    resetFnDepsForTest();
    resetFnRuntime();
    resetReloadExtensionState();
    resetInFlightMcpCallsForTest();
  });

  afterEach(() => {
    jest.useRealTimers();
    for (const sock of sockets.splice(0)) {
      sock.closed = true;
      sock.emit('close');
    }
    resetBridgeTabHygiene();
    resetFnDepsForTest();
    resetFnRuntime();
    resetReloadExtensionState();
    resetInFlightMcpCallsForTest();
    jest.restoreAllMocks();

    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('MOKUTAB_FN_DIR', prevFnDir);
    restore('MOKUTAB_FN_STATE_DIR', prevFnStateDir);
    restore('MOKUTAB_ACTION_LOG', prevActionLog);
    restore('MOKUTAB_UPDATE_STATE_DIR', prevUpdateStateDir);

    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('slow router call sends heartbeats at 30, 60, 90 s with rising progress and stops after result (including token 0)', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const workSock = connectProfile('work');
    let releaseReply!: () => void;
    workSock.onMessage = (msg, reply) => {
      if (msg.type !== NativeMessageType.CALL_TOOL) return;
      releaseReply = () =>
        reply({
          status: 'success',
          data: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
        });
      return true;
    };

    const router = createToolRouter({ switch: memorySwitch() });
    const events: ProgressNotification[] = [];
    const progress = createCallProgressFromExtra({
      _meta: { progressToken: 'tok-slow' },
      sendNotification: async (n) => {
        events.push(n);
      },
    });

    const callPromise = router.handleToolCall(
      'get_windows_and_tabs',
      { profile: 'work' },
      undefined,
      progress,
    );

    await jest.advanceTimersByTimeAsync(29_999);
    expect(events).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(1);
    await jest.advanceTimersByTimeAsync(30_000);
    await jest.advanceTimersByTimeAsync(30_000);

    expect(events).toEqual([
      {
        method: 'notifications/progress',
        params: { progressToken: 'tok-slow', progress: 1, message: 'running, 30 s' },
      },
      {
        method: 'notifications/progress',
        params: { progressToken: 'tok-slow', progress: 2, message: 'running, 60 s' },
      },
      {
        method: 'notifications/progress',
        params: { progressToken: 'tok-slow', progress: 3, message: 'running, 90 s' },
      },
    ]);

    releaseReply();
    const res = await callPromise;
    expect(parseText(res)).toEqual({ ok: true });

    // No further heartbeats after completion.
    await jest.advanceTimersByTimeAsync(120_000);
    expect(events).toHaveLength(3);

    // Numeric progressToken 0 is also valid and accepted.
    const zeroEvents: ProgressNotification[] = [];
    const zeroProgress = createCallProgressFromExtra({
      _meta: { progressToken: 0 },
      sendNotification: async (n) => {
        zeroEvents.push(n);
      },
    });
    const zeroCall = router.handleToolCall(
      'get_windows_and_tabs',
      { profile: 'work' },
      undefined,
      zeroProgress,
    );
    await jest.advanceTimersByTimeAsync(30_000);
    expect(zeroEvents).toEqual([
      {
        method: 'notifications/progress',
        params: { progressToken: 0, progress: 1, message: 'running, 30 s' },
      },
    ]);
    releaseReply();
    await zeroCall;

    router.close();
  });

  test('stops heartbeats immediately when the call is cancelled', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const workSock = connectProfile('work');
    let releaseReply!: () => void;
    workSock.onMessage = (msg, reply) => {
      if (msg.type !== NativeMessageType.CALL_TOOL) return;
      releaseReply = () =>
        reply({ status: 'success', data: { content: [{ type: 'text', text: 'late' }] } });
      return true;
    };

    const router = createToolRouter({ switch: memorySwitch() });
    const events: ProgressNotification[] = [];
    const ctrl = new AbortController();
    const progress = createCallProgressFromExtra({
      _meta: { progressToken: 'tok-cancel' },
      sendNotification: async (n) => {
        events.push(n);
      },
    });

    const callPromise = router.handleToolCall(
      'get_windows_and_tabs',
      { profile: 'work' },
      ctrl.signal,
      progress,
    );

    await jest.advanceTimersByTimeAsync(60_000);
    expect(events).toHaveLength(2);

    ctrl.abort();
    const cancelledRes = await callPromise;
    expect(cancelledRes.isError).toBe(true);

    // Underlying socket still has not replied; heartbeats must stay stopped.
    await jest.advanceTimersByTimeAsync(120_000);
    expect(events).toHaveLength(2);

    releaseReply();
    router.close();
  });

  test('sends nothing without a token, sends nothing under 30 s, swallows send failures, and keeps tool result identical', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const workSock = connectProfile('work');
    let pendingReply: (() => void) | null = null;
    let holdCalls = true;
    workSock.onMessage = (msg, reply) => {
      if (msg.type !== NativeMessageType.CALL_TOOL) return;
      const send = () =>
        reply({
          status: 'success',
          data: { content: [{ type: 'text', text: JSON.stringify({ same: 'result' }) }] },
        });
      if (holdCalls) {
        pendingReply = send;
        return true;
      }
      send();
      return true;
    };

    const router = createToolRouter({ switch: memorySwitch() });

    // 1. No token: nothing sent over 90 s.
    const noTokenSent: ProgressNotification[] = [];
    const noTokenProgress = createCallProgressFromExtra({
      _meta: {},
      sendNotification: async (n) => {
        noTokenSent.push(n);
      },
    });
    const noTokCall = router.handleToolCall(
      'get_windows_and_tabs',
      { profile: 'work' },
      undefined,
      noTokenProgress,
    );
    await jest.advanceTimersByTimeAsync(90_000);
    expect(noTokenSent).toHaveLength(0);
    pendingReply!();
    const noTokResult = await noTokCall;

    // 2. Short call (< 30 s) with token: nothing sent.
    const shortEvents: ProgressNotification[] = [];
    const shortProgress = createCallProgressFromExtra({
      _meta: { progressToken: 'tok-short' },
      sendNotification: async (n) => {
        shortEvents.push(n);
      },
    });
    const shortCall = router.handleToolCall(
      'get_windows_and_tabs',
      { profile: 'work' },
      undefined,
      shortProgress,
    );
    await jest.advanceTimersByTimeAsync(15_000);
    pendingReply!();
    const shortResult = await shortCall;
    expect(shortEvents).toHaveLength(0);
    expect(shortResult).toEqual(noTokResult);

    // 3. Failed / rejecting sendNotification does not change the result.
    holdCalls = true;
    const failingProgress = createCallProgressFromExtra({
      _meta: { progressToken: 'tok-fail' },
      sendNotification: async () => {
        throw new Error('notification transport failed');
      },
    });
    const failCall = router.handleToolCall(
      'get_windows_and_tabs',
      { profile: 'work' },
      undefined,
      failingProgress,
    );
    await jest.advanceTimersByTimeAsync(35_000);
    pendingReply!();
    const failResult = await failCall;
    expect(failResult).toEqual(noTokResult);

    router.close();
  });

  test('chrome_fn_run reports non-skipped steps in order, throttles to 1/s without queueing, and never leaks secrets or URLs', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const fnDir = makeTempDir('mokutab-progress-fns-');
    const fnStateDir = makeTempDir('mokutab-progress-fnstate-');
    process.env.MOKUTAB_FN_DIR = fnDir;
    process.env.MOKUTAB_FN_STATE_DIR = fnStateDir;
    resetFnDepsForTest();

    const workSock = connectProfile('work');
    const SENTINEL_URL = 'https://sentinel-secret.example.com/private/token-abc';
    const SENTINEL_VALUE = 'SENTINEL_FILL_SECRET_999';
    const SENTINEL_SELECTOR = '#SENTINEL_SECRET_SELECTOR_777';

    // Space out extension replies on purpose so we can control timing across steps.
    let pendingReply: (() => void) | null = null;
    workSock.onMessage = (msg, reply) => {
      if (msg.type === NativeMessageType.AGENT_TAB_NAVIGATE) {
        pendingReply = () =>
          reply({
            status: 'success',
            data: {
              exists: true,
              tabId: 101,
              url: SENTINEL_URL,
              title: 'Secret Page',
              status: 'complete',
            },
          });
        return true;
      }
      if (msg.type === NativeMessageType.CALL_TOOL) {
        pendingReply = () =>
          reply({
            status: 'success',
            data: { content: [{ type: 'text', text: JSON.stringify({ filled: true }) }] },
          });
        return true;
      }
      return false;
    };

    const router = createToolRouter({ switch: memorySwitch() });
    const events: ProgressNotification[] = [];
    const progress = createCallProgressFromExtra({
      _meta: { progressToken: 'tok-fn' },
      sendNotification: async (n) => {
        events.push(n);
      },
    });

    const callPromise = router.handleToolCall(
      'chrome_fn_run',
      {
        profile: 'work',
        definition: {
          name: 'example.secret_steps',
          description: 'Progress step ordering and throttling test',
          kind: 'read',
          target: { url: 'https://example.com/' },
          steps: [
            { id: 'step_one', type: 'navigate', url: SENTINEL_URL },
            {
              id: 'should_skip',
              type: 'tool',
              when: { step: 'step_one', equals: 'never-matches' },
              tool: 'chrome_fill_or_select',
              args: { selector: '#skip', value: 'SKIP_SECRET' },
            },
            {
              id: 'throttled_drop',
              type: 'tool',
              tool: 'chrome_fill_or_select',
              args: { selector: SENTINEL_SELECTOR, value: SENTINEL_VALUE },
            },
            {
              id: 'step_after_wait',
              type: 'tool',
              tool: 'chrome_click_element',
              args: { selector: '#submit' },
            },
            { id: 'done', type: 'finish', value: { ok: true } },
          ],
        },
      },
      undefined,
      progress,
    );

    // Wait for step_one to reach navigate socket send (openTab + tabInfo settle on microtasks).
    for (let i = 0; i < 20 && !pendingReply; i++) {
      await jest.advanceTimersByTimeAsync(1);
    }
    expect(events.map((e) => e.params.message)).toEqual(['step step_one (navigate)']);

    // Finish step_one within 200 ms: should_skip is skipped, throttled_drop starts inside 1 s window
    // and stays pending instead of emitting right away.
    await jest.advanceTimersByTimeAsync(200);
    const finishNav = pendingReply!;
    pendingReply = null;
    finishNav();

    for (let i = 0; i < 20 && !pendingReply; i++) {
      await jest.advanceTimersByTimeAsync(1);
    }
    expect(events.map((e) => e.params.message)).toEqual(['step step_one (navigate)']);

    // Advance 400 ms (600 ms since step_one): finish throttled_drop so step_after_wait starts inside
    // the same 1 s window, replacing the pending trailing report with step_after_wait.
    await jest.advanceTimersByTimeAsync(400);
    const finishFill = pendingReply!;
    pendingReply = null;
    finishFill();

    for (let i = 0; i < 20 && !pendingReply; i++) {
      await jest.advanceTimersByTimeAsync(1);
    }
    expect(events.map((e) => e.params.message)).toEqual(['step step_one (navigate)']);

    // Advance to the end of the 1 s trailing window: only the latest pending step fires.
    await jest.advanceTimersByTimeAsync(400);
    expect(events.map((e) => e.params.message)).toEqual([
      'step step_one (navigate)',
      'step step_after_wait (tool)',
    ]);

    // Finish step_after_wait >= 1 s later so finish reports immediately as well.
    await jest.advanceTimersByTimeAsync(1_100);
    const finishClick = pendingReply!;
    pendingReply = null;
    finishClick();

    const res = await callPromise;
    expect(res.isError).not.toBe(true);
    expect(events.map((e) => e.params.message)).toEqual([
      'step step_one (navigate)',
      'step step_after_wait (tool)',
      'step done (finish)',
    ]);
    // Skipped step and superseded trailing step never emit.
    expect(events.some((e) => e.params.message?.includes('should_skip'))).toBe(false);
    expect(events.some((e) => e.params.message?.includes('throttled_drop'))).toBe(false);

    // Strictly monotonic progress numbers.
    expect(events.map((e) => e.params.progress)).toEqual([1, 2, 3]);

    // No secrets, selectors, or URLs in any progress message.
    const allText = events.map((e) => JSON.stringify(e)).join('\n');
    expect(allText).not.toContain(SENTINEL_URL);
    expect(allText).not.toContain(SENTINEL_VALUE);
    expect(allText).not.toContain(SENTINEL_SELECTOR);
    expect(allText).not.toContain('SKIP_SECRET');
    expect(allText).not.toContain('sentinel-secret.example.com');

    router.close();
  });

  test('chrome_fn_run reports waiting for another focused run when queued on the focus lock', async () => {
    const fnDir = makeTempDir('mokutab-focus-fns-');
    const fnStateDir = makeTempDir('mokutab-focus-fnstate-');
    process.env.MOKUTAB_FN_DIR = fnDir;
    process.env.MOKUTAB_FN_STATE_DIR = fnStateDir;
    resetFnDepsForTest();

    const def = {
      name: 'example.focus_wait',
      description: 'Focused function wait progress test',
      kind: 'read',
      version: 1,
      target: { url: 'https://example.com/login', focus: true },
      steps: [{ id: 'done', type: 'finish', value: { ok: true } }],
    };
    const file = path.join(fnDir, 'example', 'focus_wait.yaml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, toYaml(def as any));
    await execFileAsync('git', ['init', '-q'], { cwd: fnDir });
    await execFileAsync('git', ['add', '.'], { cwd: fnDir });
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
        'add focused fn by hand',
      ],
      { cwd: fnDir },
    );
    // Ensure registry loads cleanly with person commit.
    expect((await new FnRegistry(fnDir).handCommitted(def.name)) ?? null).toBeNull();

    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });

    const workSock = connectProfile('work');
    let holdFirstOpen = true;
    let releaseFirstOpen: (() => void) | undefined;
    let firstOpenArrived!: () => void;
    const firstOpenPromise = new Promise<void>((resolve) => {
      firstOpenArrived = resolve;
    });
    workSock.onMessage = (msg, reply) => {
      if (msg.type === NativeMessageType.AGENT_TAB_OPEN && holdFirstOpen) {
        holdFirstOpen = false;
        releaseFirstOpen = () =>
          reply({ status: 'success', data: { tabId: 101, windowId: 7, focused: true } });
        firstOpenArrived();
        return true;
      }
      return false;
    };

    const router = createToolRouter({ switch: memorySwitch() });
    const firstCall = router.handleToolCall('chrome_fn_run', {
      name: def.name,
      profile: 'work',
    });
    await firstOpenPromise;
    expect(releaseFirstOpen).toBeDefined();

    const secondEvents: ProgressNotification[] = [];
    const secondProgress = createCallProgressFromExtra({
      _meta: { progressToken: 'tok-wait' },
      sendNotification: async (n) => {
        secondEvents.push(n);
      },
    });
    const secondCall = router.handleToolCall(
      'chrome_fn_run',
      { name: def.name, profile: 'work' },
      undefined,
      secondProgress,
    );

    await waitForFocusQueueForTest('work', 1);
    expect(secondEvents.map((e) => e.params.message)).toContain(
      'waiting for another focused run in this profile',
    );

    // Keep focus held briefly within openTab's 20 s timeout while queued.
    await jest.advanceTimersByTimeAsync(5_000);

    releaseFirstOpen!();
    const [firstRes, secondRes] = await Promise.all([firstCall, secondCall]);
    expect(firstRes.isError).not.toBe(true);
    expect(secondRes.isError).not.toBe(true);

    router.close();
  });

  test('pending self-update idle poller does not restart while a long tool call is in flight, then restarts once it finishes', async () => {
    const stateDir = makeTempDir('mokutab-update-inflight-');
    process.env.MOKUTAB_UPDATE_STATE_DIR = stateDir;
    writeFlag({ version: '2.13.0', detected_at: '2026-12-16T00:00:00.000Z' });

    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });

    let releaseCall: (() => void) | undefined;
    let callStarted!: () => void;
    const callStartedPromise = new Promise<void>((resolve) => {
      callStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    const slowModule: BridgeModule = {
      id: 'slow_mod',
      title: 'SlowMod',
      instructions: '',
      tools: [],
      owns: (name) => name === 'slow_long_tool',
      handle: async () => {
        callStarted();
        await gate;
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
      },
    };

    const t0 = Date.now();
    const requestRestart = jest.fn();
    const poll = createIdleRestartPoller('2.12.0', requestRestart, {
      startedAt: t0 - 10 * 60_000,
      getLastActivityAt: () => t0,
      now: () => Date.now(),
    });

    const router = createToolRouter({ modules: [slowModule], switch: memorySwitch() });
    const events: ProgressNotification[] = [];
    const progress = createCallProgressFromExtra({
      _meta: { progressToken: 'long-call-tok' },
      sendNotification: async (n) => {
        events.push(n);
      },
    });

    expect(getInFlightMcpCallCount()).toBe(0);
    const callPromise = router.handleToolCall('slow_long_tool', {}, undefined, progress);
    await callStartedPromise;
    expect(releaseCall).toBeDefined();
    expect(getInFlightMcpCallCount()).toBe(1);

    // Advance past the 10-minute idle restart threshold (5 min, 10 min, 11 min) with heartbeats running.
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    poll();
    expect(requestRestart).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(5 * 60_000);
    poll();
    expect(requestRestart).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(60_000);
    poll();
    expect(requestRestart).not.toHaveBeenCalled();
    expect(events).toHaveLength(22);

    releaseCall!();
    const res = await callPromise;
    expect(parseText(res)).toEqual({ ok: true });
    expect(getInFlightMcpCallCount()).toBe(0);

    // Next poll sees zero in-flight calls and >= 10 min idle, so restart fires.
    poll();
    expect(requestRestart).toHaveBeenCalledTimes(1);

    router.close();
  });
});

describe('call-progress unit tests', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('normalizeProgressToken accepts finite numbers (including 0) and non-empty strings, and rejects invalid tokens', () => {
    expect(normalizeProgressToken(0)).toBe(0);
    expect(normalizeProgressToken(42)).toBe(42);
    expect(normalizeProgressToken('abc')).toBe('abc');

    for (const invalid of ['', NaN, Infinity, -Infinity, undefined, null, {}, true]) {
      expect(normalizeProgressToken(invalid)).toBeNull();
    }
  });

  test('missing token, invalid token, or missing sendNotification returns no-op and emits nothing', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const sent: ProgressNotification[] = [];
    const sender = (n: ProgressNotification) => {
      sent.push(n);
    };

    expect(createCallProgress({ progressToken: '', sendNotification: sender })).toBe(
      NOOP_CALL_PROGRESS,
    );
    expect(createCallProgress({ progressToken: NaN, sendNotification: sender })).toBe(
      NOOP_CALL_PROGRESS,
    );
    expect(createCallProgress({ progressToken: 'ok' })).toBe(NOOP_CALL_PROGRESS);

    const noop = createCallProgress({ sendNotification: sender });
    noop.start();
    noop.report('step a (tool)');
    await jest.advanceTimersByTimeAsync(90_000);
    noop.stop();
    expect(sent).toHaveLength(0);
  });

  test('heartbeat counter rises at 30, 60, 90 s and works with numeric token 0', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const sent: ProgressNotification[] = [];
    const reporter = createCallProgress({
      progressToken: 0,
      sendNotification: (n) => {
        sent.push(n);
      },
    });

    reporter.start();
    await jest.advanceTimersByTimeAsync(90_000);
    expect(sent).toEqual([
      {
        method: 'notifications/progress',
        params: { progressToken: 0, progress: 1, message: 'running, 30 s' },
      },
      {
        method: 'notifications/progress',
        params: { progressToken: 0, progress: 2, message: 'running, 60 s' },
      },
      {
        method: 'notifications/progress',
        params: { progressToken: 0, progress: 3, message: 'running, 90 s' },
      },
    ]);
    reporter.stop();
  });

  test('trailing-edge throttle emits latest report at exact 1000 ms boundary and stop() cancels pending trailing reports and is idempotent', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const sent: ProgressNotification[] = [];
    const reporter = createCallProgress({
      progressToken: 'throttle-tok',
      sendNotification: (n) => {
        sent.push(n);
      },
    });

    reporter.report('  ');
    expect(sent).toHaveLength(0);

    // t=0: first report fires immediately.
    reporter.report('step a (tool)');
    expect(sent.map((e) => [e.params.progress, e.params.message])).toEqual([[1, 'step a (tool)']]);

    // Within 1 s window: keep only latest pending report.
    await jest.advanceTimersByTimeAsync(200);
    reporter.report('step b (tool)');
    await jest.advanceTimersByTimeAsync(300);
    reporter.report('step c (tool)');

    // Not fired at t=999 ms.
    await jest.advanceTimersByTimeAsync(499);
    expect(sent).toHaveLength(1);

    // Fires at exact t=1000 ms with latest message only.
    await jest.advanceTimersByTimeAsync(1);
    expect(sent.map((e) => [e.params.progress, e.params.message])).toEqual([
      [1, 'step a (tool)'],
      [2, 'step c (tool)'],
    ]);

    // After another full 1000 ms (t=2000 ms), next report sends immediately.
    await jest.advanceTimersByTimeAsync(1_000);
    reporter.report('step d (tool)');
    expect(sent.map((e) => [e.params.progress, e.params.message])).toEqual([
      [1, 'step a (tool)'],
      [2, 'step c (tool)'],
      [3, 'step d (tool)'],
    ]);

    // Queue another trailing report, then call stop() before 1 s expires; stop() is idempotent.
    await jest.advanceTimersByTimeAsync(200);
    reporter.report('step pending (tool)');
    reporter.start();
    reporter.stop();
    reporter.stop();
    reporter.report('step after stop (tool)');
    await jest.advanceTimersByTimeAsync(120_000);
    expect(sent).toHaveLength(3);
  });

  test('sync throws and async rejections from sendNotification are swallowed with zero unhandledRejection', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const syncThrower = createCallProgress({
        progressToken: 'sync-err',
        sendNotification: () => {
          throw new Error('sync failure');
        },
      });
      expect(() => syncThrower.report('step 1 (tool)')).not.toThrow();
      syncThrower.stop();

      const asyncRejecter = createCallProgress({
        progressToken: 'async-err',
        sendNotification: async () => {
          throw new Error('async failure');
        },
      });
      asyncRejecter.start();
      asyncRejecter.report('step 1 (tool)');
      await jest.advanceTimersByTimeAsync(30_000);
      await Promise.resolve();
      asyncRejecter.stop();

      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
