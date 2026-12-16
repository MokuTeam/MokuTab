import { execFile } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { resetFnRuntime, waitForFocusQueueForTest } from './browser-functions';
import { createCallProgressFromExtra, type ProgressNotification } from './call-progress';
import { FnRegistry, toYaml } from './fn-registry';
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
    process.env.MOKUTAB_ACTION_LOG = '0';

    jest.spyOn(console, 'error').mockImplementation(() => {});
    profileActivity.resetForTest();
    resetBridgeTabHygiene();
    resetFnDepsForTest();
    resetFnRuntime();
    resetReloadExtensionState();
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
    jest.restoreAllMocks();

    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('MOKUTAB_FN_DIR', prevFnDir);
    restore('MOKUTAB_FN_STATE_DIR', prevFnStateDir);
    restore('MOKUTAB_ACTION_LOG', prevActionLog);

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

    // Finish step_one within 200 ms: should_skip is skipped, throttled_drop runs < 1 s after step_one so it is dropped!
    await jest.advanceTimersByTimeAsync(200);
    const finishNav = pendingReply!;
    pendingReply = null;
    finishNav();

    for (let i = 0; i < 20 && !pendingReply; i++) {
      await jest.advanceTimersByTimeAsync(1);
    }
    expect(events.map((e) => e.params.message)).toEqual(['step step_one (navigate)']);

    // Advance past the 1 s report throttle window, then finish throttled_drop so step_after_wait reports.
    await jest.advanceTimersByTimeAsync(1_200);
    const finishFill = pendingReply!;
    pendingReply = null;
    finishFill();

    for (let i = 0; i < 20 && !pendingReply; i++) {
      await jest.advanceTimersByTimeAsync(1);
    }
    expect(events.map((e) => e.params.message)).toEqual([
      'step step_one (navigate)',
      'step step_after_wait (tool)',
    ]);

    // Finish step_after_wait >= 1 s later so finish reports as well.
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
    // Dropped throttled report never gets queued or emitted later.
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

    const workSock = connectProfile('work');
    let holdFirstOpen = true;
    let releaseFirstOpen!: () => void;
    workSock.onMessage = (msg, reply) => {
      if (msg.type === NativeMessageType.AGENT_TAB_OPEN && holdFirstOpen) {
        holdFirstOpen = false;
        releaseFirstOpen = () =>
          reply({ status: 'success', data: { tabId: 101, windowId: 7, focused: true } });
        return true;
      }
      return false;
    };

    const router = createToolRouter({ switch: memorySwitch() });
    const firstCall = router.handleToolCall('chrome_fn_run', {
      name: def.name,
      profile: 'work',
    });
    for (let i = 0; i < 50 && !releaseFirstOpen; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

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

    releaseFirstOpen();
    const [firstRes, secondRes] = await Promise.all([firstCall, secondCall]);
    expect(firstRes.isError).not.toBe(true);
    expect(secondRes.isError).not.toBe(true);

    router.close();
  });
});
