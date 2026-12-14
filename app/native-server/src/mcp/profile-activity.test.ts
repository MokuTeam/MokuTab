import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { createToolRouter, resetFnDepsForTest } from './register-tools';
import { resetFnRuntime } from './browser-functions';
import { FnRegistry, toYaml } from './fn-registry';
import { resetBridgeTabHygiene } from './tab-hygiene';
import { bridgeTrackedTabs } from './tab-leases';
import { profileActivity } from '../server/profile-activity';
import { profileRegistry } from '../server/profile-registry';
import { viewerStreamManager } from '../server/viewer-stream';

class FakeProfileSocket extends EventEmitter {
  public sent: Array<{ type: string; payload: any; requestId?: string }> = [];
  public closed = false;
  public onBeforeReply?: (msg: { type: string; payload: any; requestId: string }) => void;
  public onCallTool?: (msg: { type: string; payload: any; requestId: string }) => any;

  send(raw: string): void {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (!msg.requestId) return;

    this.onBeforeReply?.(msg);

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
        data: { version: '2.10.0', built_at: '2026-12-09T00:00:00.000Z', owns_bridge: false },
      });
      return;
    }
    if (msg.type === NativeMessageType.CALL_TOOL) {
      if (this.onCallTool) {
        reply(this.onCallTool(msg));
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

describe('chrome_list_profiles last_call_at and last_call_since', () => {
  const sockets: FakeProfileSocket[] = [];
  const tempDirs: string[] = [];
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
  });

  afterEach(() => {
    for (const sock of sockets.splice(0)) {
      sock.closed = true;
      sock.emit('close');
    }
    resetBridgeTabHygiene();
    resetFnDepsForTest();
    resetFnRuntime();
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

  test('starts with empty last_call_at and last_call_since equal to bridge start time', async () => {
    const router = createToolRouter({ switch: memorySwitch() });
    const listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at).toEqual({});
    expect(listed.last_call_since).toBe('2026-12-14T05:00:00.000Z');
    router.close();
  });

  test('records call finish time for reached profile, moves forward on later calls, survives disconnect, and shows across sessions', async () => {
    const workSock = connectProfile('work');
    // Simulate time passing while the extension handles the call to prove finish time is used.
    workSock.onBeforeReply = () => {
      clock += 5_000;
    };

    const sessionA = createToolRouter({ switch: memorySwitch() });
    const sessionB = createToolRouter({ switch: memorySwitch() });

    clock += 10_000;
    await sessionA.handleToolCall('chrome_click_element', {
      profile: 'work',
      tabId: 12,
      selector: '#save',
    });

    const listedAfterFirst = parseText(await sessionB.handleToolCall('chrome_list_profiles', {}));
    expect(listedAfterFirst.last_call_at).toEqual({
      work: new Date(Date.UTC(2026, 11, 14, 5, 0, 15)).toISOString(),
    });
    expect(listedAfterFirst.last_call_since).toBe('2026-12-14T05:00:00.000Z');

    clock += 30_000;
    await sessionA.handleToolCall('get_windows_and_tabs', { profile: 'work' });
    // Disconnect profile "work"; last_call_at must still remember it.
    workSock.closed = true;
    workSock.emit('close');
    sockets.length = 0;

    const listedAfterDisconnect = parseText(
      await sessionB.handleToolCall('chrome_list_profiles', {}),
    );
    expect(listedAfterDisconnect.connected_profiles).toEqual([]);
    expect(listedAfterDisconnect.last_call_at).toEqual({
      work: new Date(Date.UTC(2026, 11, 14, 5, 0, 50)).toISOString(),
    });

    sessionA.close();
    sessionB.close();
  });

  test('counts calls that return an error from the extension (transport error and tool error)', async () => {
    const workSock = connectProfile('work');
    workSock.onCallTool = () => ({ status: 'error', error: 'ElementNotFound' });

    const router = createToolRouter({ switch: memorySwitch() });
    clock += 20_000;
    const errRes1 = await router.handleToolCall('chrome_click_element', {
      profile: 'work',
      tabId: 10,
      selector: '#missing',
    });
    expect(errRes1.isError).toBe(true);
    let listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at.work).toBe('2026-12-14T05:00:20.000Z');

    workSock.onCallTool = () => ({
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
    router.close();
  });

  test('does not count pre-send refusals, held tabs answered in bridge, disabled modules, or cancels before send', async () => {
    const workSock = connectProfile('work');
    const switches = memorySwitch(['workato']);
    const router = createToolRouter({ switch: switches });
    clock += 10_000;

    // 1. ProfileNotConnected
    const rMissing = await router.handleToolCall('get_windows_and_tabs', { profile: 'missing' });
    expect(rMissing.isError).toBe(true);

    // 2. Argument error (empty profile, invalid tabId)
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

    // 7. Cancelled before send (pre-aborted signal)
    const ctrl = new AbortController();
    ctrl.abort();
    const rCancelled = await router.handleToolCall(
      'chrome_click_element',
      { profile: 'work', tabId: 12, selector: '#cancel' },
      ctrl.signal,
    );
    expect(rCancelled.isError).toBe(true);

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

  test('does not count chrome_list_profiles, chrome_bridge_info, direct background sendRequest, or sweepBridgeTabs', async () => {
    const workSock = connectProfile('work');
    const router = createToolRouter({ switch: memorySwitch() });
    clock += 10_000;

    // Bridge-local tools
    await router.handleToolCall('chrome_bridge_info', {});
    await router.handleToolCall('chrome_list_profiles', {});

    // Background/direct sendRequest outside any MCP tool call (e.g. viewer/transparent traffic)
    await profileRegistry.sendRequest(
      'work',
      { tabId: 99 },
      NativeMessageType.AGENT_TAB_INFO,
      5000,
    );

    // Track an expired tab so chrome_list_profiles -> void sweepBridgeTabs(now) actually sends
    // AGENT_TAB_INFO + AGENT_TAB_CLOSE over workSock.
    const oldMs = Date.now() - 60 * 60 * 1000;
    bridgeTrackedTabs.track('work', 777, 'expired-session', oldMs, {
      pane: null,
      session: null,
      mcp_session_started: oldMs,
    });

    const listedRes = await router.handleToolCall('chrome_list_profiles', {});
    // Let void sweepBridgeTabs finish its microtasks / socket exchanges.
    await new Promise((resolve) => setTimeout(resolve, 25));

    const sweepMessages = workSock.sent.filter(
      (m) =>
        m.type === NativeMessageType.AGENT_TAB_INFO || m.type === NativeMessageType.AGENT_TAB_CLOSE,
    );
    expect(sweepMessages.length).toBeGreaterThanOrEqual(2);

    const listed = parseText(listedRes);
    expect(listed.last_call_at).toEqual({});

    const listedAfterSweep = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listedAfterSweep.last_call_at).toEqual({});
    router.close();
  });

  test('counts browser function steps, module extension calls, and calls reaching multiple profiles', async () => {
    const fnDir = makeTempDir('mokutab-lastcall-fns-');
    const fnStateDir = makeTempDir('mokutab-lastcall-fnstate-');
    process.env.MOKUTAB_FN_DIR = fnDir;
    process.env.MOKUTAB_FN_STATE_DIR = fnStateDir;
    resetFnDepsForTest();

    const workSock = connectProfile('work');
    const stagingSock = connectProfile('staging');

    // Save a read browser function with a navigate step so chrome_fn_run drives profile "work".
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
    void new FnRegistry(fnDir);

    stagingSock.onCallTool = (msg) => {
      if (msg.payload?.name === 'workato_pull_recipe') {
        return {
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
        };
      }
      return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };
    };

    const router = createToolRouter({ switch: memorySwitch() });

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
    clock += 20_000;
    const reloadCheck = await router.handleToolCall('chrome_reload_extension', {
      check_only: true,
    });
    expect(reloadCheck.isError).not.toBe(true);
    listed = parseText(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.last_call_at).toEqual({
      staging: '2026-12-14T05:00:45.000Z',
      work: '2026-12-14T05:00:45.000Z',
    });

    router.close();
  });

  test('filters last_call_at to agent_profiles when MOKUTAB_AGENT_PROFILES is set', async () => {
    connectProfile('work');
    connectProfile('other');
    const unrestricted = createToolRouter({ switch: memorySwitch() });

    clock += 5_000;
    await unrestricted.handleToolCall('get_windows_and_tabs', { profile: 'work' });
    clock += 5_000;
    await unrestricted.handleToolCall('get_windows_and_tabs', { profile: 'other' });

    process.env.MOKUTAB_AGENT_PROFILES = 'work';
    const filtered = parseText(await unrestricted.handleToolCall('chrome_list_profiles', {}));
    expect(filtered.agent_profiles).toEqual(['work']);
    expect(filtered.last_call_at).toEqual({ work: '2026-12-14T05:00:05.000Z' });
    expect(filtered.last_call_since).toBe('2026-12-14T05:00:00.000Z');

    unrestricted.close();
  });
});
