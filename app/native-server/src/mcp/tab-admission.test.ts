import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { profileRegistry } from '../server/profile-registry';
import { createToolRouter } from './register-tools';
import {
  CONDITIONAL_TAB_TOOL,
  forgetDriverProfile,
  memoryHeadroomMb,
  recordDriverTab,
} from './tab-admission';
import nativeMessagingHostInstance from '../native-messaging-host';
import { bridgeLeases, bridgeTrackedTabs } from './tab-leases';
import { resetBridgeTabHygiene, setProfileIdleMinutes } from './tab-hygiene';

const CAP = 'MOKUTAB_MAX_AGENT_TABS';
const FLOOR = 'MOKUTAB_MIN_FREE_MEMORY_MB';

function text(result: { content: unknown[] }): string {
  const raw = (result.content[0] as { text: string }).text;
  if (!raw.startsWith('{"error":')) return raw;
  const { error } = JSON.parse(raw);
  return `${error.code}: ${error.message}`;
}

function fakeExtension({ old = false }: { old?: boolean } = {}) {
  jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work', 'agent']);
  jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
  let tabId = 100;
  const open = jest.fn(
    async (_profile: string): Promise<any> => ({
      status: 'success',
      data: { tabId: tabId++, windowId: 5 },
    }),
  );
  const info = jest.fn(
    async (_profile: string, _tabId: number, _timeout?: number): Promise<any> => ({
      status: 'success',
      data: { exists: true },
    }),
  );
  const send = jest
    .spyOn(profileRegistry, 'sendRequest')
    .mockImplementation(async (profile, payload: any, type, timeout) => {
      if (type === NativeMessageType.AGENT_TAB_OPEN) return open(profile);
      if (type === NativeMessageType.AGENT_TAB_INFO) return info(profile, payload.tabId, timeout);
      if (old && payload?.name === CONDITIONAL_TAB_TOOL) {
        return {
          status: 'success',
          data: { isError: true, content: [{ text: `Tool ${CONDITIONAL_TAB_TOOL} not found` }] },
        };
      }
      if (payload?.name === 'get_windows_and_tabs') {
        return {
          status: 'success',
          data: {
            content: [
              { text: JSON.stringify({ windows: [{ windowId: 5, tabs: [{ tabId: 55 }] }] }) },
            ],
          },
        };
      }
      if (type === NativeMessageType.AGENT_TAB_NAVIGATE) {
        return { status: 'success', data: { exists: true, url: payload.url } };
      }
      if (type === NativeMessageType.CALL_TOOL) {
        const { name, args, tabAdmission } = payload;
        if ((tabAdmission?.name ?? name) === 'chrome_network_capture') {
          if (args.action !== 'start')
            return { status: 'success', data: { content: [{ text: 'stopped' }] } };
          if (args.url === 'https://example.com/reuse')
            return { status: 'success', data: { content: [{ text: 'reused' }] } };
          if (tabAdmission?.refusal) {
            return {
              status: 'success',
              data: { isError: true, content: [{ text: tabAdmission.refusal }] },
            };
          }
          return {
            status: 'success',
            data: { content: [{ text: 'started' }], admitted_tab_ids: [tabId++] },
          };
        }
        if ((tabAdmission?.name ?? name) === 'chrome_navigate') {
          if (args.tabId === 55)
            return { status: 'success', data: { content: [{ text: 'reused' }] } };
          if (tabAdmission?.refusal) {
            return {
              status: 'success',
              data: { isError: true, content: [{ text: tabAdmission.refusal }] },
            };
          }
          return {
            status: 'success',
            data: { content: [{ text: 'opened' }], opened_tab_ids: [tabId++] },
          };
        }
      }
      return { status: 'success', data: { closed: true } };
    });
  return { open, send, info };
}

function deferred() {
  let resolve!: (value: any) => void;
  const reply = new Promise((complete) => {
    resolve = complete;
  });
  return { reply, resolve };
}

describe('bridge tab admission', () => {
  beforeEach(() => {
    const env = { ...process.env };
    for (const key of [CAP, FLOOR, 'WORKATOMCP_MAX_AGENT_TABS', 'WORKATOMCP_MIN_FREE_MEMORY_MB']) {
      delete env[key];
    }
    jest.replaceProperty(process, 'env', env);
  });

  afterEach(() => {
    forgetDriverProfile('work');
    jest.restoreAllMocks();
    resetBridgeTabHygiene();
  });

  test('limits off preserve the navigate request and leave bridge info unchanged', async () => {
    const { send } = fakeExtension();
    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { url: 'https://example.com' });
    expect(
      send.mock.calls.find((call) => call[2] === NativeMessageType.CALL_TOOL)?.[1],
    ).toMatchObject({ name: 'chrome_navigate' });
    expect(
      JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {}))),
    ).not.toHaveProperty('tab_admission');
  });

  test('warns once for an invalid value in each setting', () => {
    process.env[CAP] = '4096MB';
    process.env[FLOOR] = '4096MB';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const router = createToolRouter();
    return Promise.all([
      router.handleToolCall('chrome_bridge_info', {}),
      router.handleToolCall('chrome_bridge_info', {}),
    ]).then(() => {
      expect(warn.mock.calls).toEqual([
        [expect.stringContaining(`${CAP} value "4096MB"`)],
        [expect.stringContaining(`${FLOOR} value "4096MB"`)],
      ]);
    });
  });

  test.each(['', ' ', '0', '-1', '1.1', '1e2', 'Infinity', 'junk', '9007199254740992'])(
    'invalid or disabled setting %j does not limit opens',
    async (value) => {
      process.env[CAP] = value;
      process.env[FLOOR] = value;
      const { open } = fakeExtension();
      const router = createToolRouter();
      expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
      expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
      expect(open).toHaveBeenCalledTimes(2);
      expect(
        JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {}))),
      ).not.toHaveProperty('tab_admission');
    },
  );

  test('two sessions and profiles share the cap, and adoption and release work at capacity', async () => {
    process.env[CAP] = '1';
    const { open } = fakeExtension();
    const mine = createToolRouter();
    const other = createToolRouter();
    const leased = JSON.parse(
      text(await mine.handleToolCall('chrome_lease_tab', { own_window: true })),
    );
    const args = { profile: 'agent' };
    const refusal = await other.handleToolCall('chrome_lease_tab', args);
    expect(refusal.isError).toBe(true);
    expect(text(refusal)).toMatch(/^TabLimit: 1 open or pending, limit 1\. Nothing was opened\./);
    expect(text(refusal)).not.toContain(leased.lease);
    expect(
      (await other.handleToolCall('chrome_lease_tab', { ...args, adopt_tab_id: 55 })).isError,
    ).toBeFalsy();
    expect(open).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(text(await other.handleToolCall('chrome_bridge_info', {}))).tab_admission,
    ).toEqual({ agent_tabs: 1, max_agent_tabs: 1, min_free_memory_mb: null });
    await mine.handleToolCall('chrome_release_tab', { lease: leased.lease });
    expect((await other.handleToolCall('chrome_lease_tab', args)).isError).toBeFalsy();
    expect(open).toHaveBeenCalledTimes(2);
  });

  test('five parallel opens reserve the only slot before transport settles', async () => {
    process.env[CAP] = '1';
    const { open } = fakeExtension();
    const pending = deferred();
    open.mockImplementation(() => pending.reply);
    const calls = Array.from({ length: 5 }, () =>
      createToolRouter().handleToolCall('chrome_lease_tab', {}),
    );
    pending.resolve({ status: 'success', data: { tabId: 100 } });
    const results = await Promise.all(calls);
    expect(open).toHaveBeenCalledTimes(1);
    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    expect(results.filter((result) => text(result).startsWith('TabLimit:'))).toHaveLength(4);
  });

  test('a person-closed function tab frees its slot', async () => {
    process.env[CAP] = '1';
    const { info } = fakeExtension();
    recordDriverTab('work', 5);
    info.mockResolvedValueOnce({ status: 'success', data: { exists: false } });
    const router = createToolRouter();
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
    expect(info).toHaveBeenCalledWith('work', 5, 1000);
  });

  test('a person-closed lease frees its slot with idle close off', async () => {
    process.env[CAP] = '1';
    const { info, send } = fakeExtension();
    const router = createToolRouter();
    setProfileIdleMinutes('work', 0);
    const first = JSON.parse(text(await router.handleToolCall('chrome_lease_tab', {})));
    info.mockResolvedValueOnce({ status: 'success', data: { exists: false } });
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
    expect(info).toHaveBeenCalledWith('work', first.tabId, 1000);
    expect(send.mock.calls.some(([, , type]) => type === NativeMessageType.AGENT_TAB_CLOSE)).toBe(
      false,
    );
  });

  test('five cap misses share one recheck and only one caller gets the freed slot', async () => {
    process.env[CAP] = '1';
    const { info, open } = fakeExtension();
    const router = createToolRouter();
    await router.handleToolCall('chrome_lease_tab', {});
    const probe = deferred();
    info.mockImplementationOnce(() => probe.reply);
    const calls = Array.from({ length: 5 }, () => router.handleToolCall('chrome_lease_tab', {}));
    expect(info).toHaveBeenCalledTimes(1);
    probe.resolve({ status: 'success', data: { exists: false } });
    const results = await Promise.all(calls);
    expect(open).toHaveBeenCalledTimes(2);
    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    expect(results.filter((result) => text(result).startsWith('TabLimit:'))).toHaveLength(4);
  });

  test('failed or timed-out checks keep counting the tab', async () => {
    process.env[CAP] = '1';
    const { info, open } = fakeExtension();
    const router = createToolRouter();
    await router.handleToolCall('chrome_lease_tab', {});
    info.mockResolvedValueOnce({ status: 'error', data: { exists: false } });
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit:/);
    info.mockRejectedValueOnce(new Error('request timed out'));
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit:/);
    expect(open).toHaveBeenCalledTimes(1);
  });

  test('the legacy no-profile entry is probed on its own transport', async () => {
    process.env[CAP] = '1';
    const { info } = fakeExtension();
    recordDriverTab(null, 5);
    const native = jest
      .spyOn(nativeMessagingHostInstance, 'sendRequestToExtensionAndWait')
      .mockResolvedValueOnce({ status: 'success', data: { exists: false } });
    expect((await createToolRouter().handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
    expect(native).toHaveBeenCalledWith(
      { tabId: 5, existence_only: true },
      NativeMessageType.AGENT_TAB_INFO,
      1000,
    );
    expect(info).not.toHaveBeenCalled();
  });

  test('an older extension can navigate below the cap and its reported tab uses a slot', async () => {
    process.env[CAP] = '1';
    const { send } = fakeExtension({ old: true });
    const router = createToolRouter();
    const args = { url: 'https://example.com' };
    expect((await router.handleToolCall('chrome_navigate', args)).isError).toBeFalsy();
    const calls = send.mock.calls.filter((call) => call[2] === NativeMessageType.CALL_TOOL);
    expect(calls.map(([, body]: any[]) => body.name)).toEqual([
      CONDITIONAL_TAB_TOOL,
      'chrome_navigate',
    ]);
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit:/);
  });

  test('an older extension at the cap never receives a plain retry', async () => {
    process.env[CAP] = '1';
    const { send } = fakeExtension({ old: true });
    const router = createToolRouter();
    await router.handleToolCall('chrome_lease_tab', {});
    send.mockClear();
    expect(
      text(
        await router.handleToolCall('chrome_navigate', { url: 'https://example.com', tabId: 55 }),
      ),
    ).toMatch(/^TabLimit:/);
    expect(send.mock.calls.map(([, body, type]: any[]) => body.name ?? type)).toEqual([
      NativeMessageType.AGENT_TAB_INFO,
      CONDITIONAL_TAB_TOOL,
    ]);
  });

  test.each([false, true])(
    'routes capture start with response body %s through admission',
    async (needResponseBody) => {
      process.env[CAP] = '1';
      const { send } = fakeExtension();
      const router = createToolRouter();
      const args = { action: 'start', url: 'https://example.com', needResponseBody };
      expect(text(await router.handleToolCall('chrome_network_capture', args))).toBe('started');
      expect(send.mock.lastCall?.[1]).toMatchObject({
        name: CONDITIONAL_TAB_TOOL,
        tabAdmission: { name: 'chrome_network_capture' },
      });
      expect(text(await router.handleToolCall('chrome_network_capture', args))).toMatch(
        /^TabLimit:/,
      );
      expect(send.mock.lastCall?.[1]).toMatchObject({
        tabAdmission: { refusal: expect.stringMatching(/^TabLimit:/) },
      });
      expect(
        text(
          await router.handleToolCall('chrome_network_capture', {
            ...args,
            url: 'https://example.com/reuse',
          }),
        ),
      ).toBe('reused');
      expect(
        text(await router.handleToolCall('chrome_network_capture', { ...args, action: 'stop' })),
      ).toBe('stopped');
      expect(send.mock.lastCall?.[1]).toMatchObject({ name: 'chrome_network_capture' });
    },
  );

  test.each(['tabId', 'lease'])(
    'navigate by %s can replace a counted tab without a second slot',
    async (key) => {
      process.env[CAP] = '4';
      const { send } = fakeExtension();
      const router = createToolRouter();
      const first = JSON.parse(text(await router.handleToolCall('chrome_lease_tab', {})));
      await router.handleToolCall('chrome_lease_tab', {});
      await router.handleToolCall('chrome_lease_tab', {});
      const pending = deferred();
      send.mockImplementationOnce(() => pending.reply);
      const navigate = router.handleToolCall('chrome_navigate', {
        url: 'https://example.com',
        [key]: first[key],
      });
      const fourth = await router.handleToolCall('chrome_lease_tab', {});
      pending.resolve({
        status: 'success',
        data: { content: [{ text: 'opened' }], admitted_tab_ids: [200] },
      });
      await navigate;
      expect(fourth.isError).toBeFalsy();
      expect(
        JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {}))).tab_admission
          .agent_tabs,
      ).toBe(4);
    },
  );

  test('a target being released keeps one slot before and after navigation replaces it', async () => {
    process.env[CAP] = '1';
    const { send } = fakeExtension();
    const router = createToolRouter();
    const first = JSON.parse(text(await router.handleToolCall('chrome_lease_tab', {})));
    const pending = deferred();
    send.mockImplementationOnce(() => pending.reply);
    const navigate = router.handleToolCall('chrome_navigate', {
      url: 'https://example.com',
      lease: first.lease,
    });
    const closing = deferred();
    send.mockImplementationOnce(() => closing.reply);
    const release = router.handleToolCall('chrome_release_tab', { lease: first.lease });
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit: 1 /);
    pending.resolve({
      status: 'success',
      data: { content: [{ text: 'opened' }], admitted_tab_ids: [200] },
    });
    await navigate;
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit: 1 /);
    closing.resolve({ status: 'success', data: { closed: true } });
    await release;
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit: 1 /);
  });

  test('a guarded call on the default route reports an unpinned transport failure', async () => {
    process.env[CAP] = '2';
    const { send } = fakeExtension();
    send.mockRejectedValueOnce(new Error('fake transport failure'));
    const result = await createToolRouter().handleToolCall('chrome_navigate', {
      url: 'https://example.com',
    });
    expect(text(result)).toContain('call to the bridge default profile "work" failed');
    expect(text(result)).toContain('No profile is pinned');
  });

  test('an older extension can navigate a counted lease at capacity', async () => {
    process.env[CAP] = '1';
    fakeExtension({ old: true });
    const router = createToolRouter();
    const first = JSON.parse(text(await router.handleToolCall('chrome_lease_tab', {})));
    expect(
      (
        await router.handleToolCall('chrome_navigate', {
          url: 'https://example.com',
          lease: first.lease,
        })
      ).isError,
    ).toBeFalsy();
  });

  test.each(['kept', 'active_focused', 'held'])(
    'session close handles a %s tab while another close is pending',
    async (skipped) => {
      process.env[CAP] = '2';
      const { send } = fakeExtension();
      const owner = createToolRouter();
      const other = createToolRouter();
      const first = JSON.parse(text(await owner.handleToolCall('chrome_lease_tab', {})));
      await owner.handleToolCall('chrome_lease_tab', {});
      const pending = deferred();
      send
        .mockResolvedValueOnce({ status: 'success', data: { gone: false, skipped } })
        .mockImplementationOnce(() => pending.reply);
      const closing = owner.handleToolCall('chrome_session_tabs', { action: 'close' });
      try {
        expect(text(await other.handleToolCall('chrome_lease_tab', {}))).toMatch(
          skipped === 'kept' ? /"lease":/ : /^TabLimit: 2 /,
        );
        expect(bridgeLeases.get(first.lease) !== undefined).toBe(skipped !== 'kept');
      } finally {
        pending.resolve({ status: 'success', data: { gone: true } });
        await closing;
      }
    },
  );

  test('an overlapping driver entry and session close share one slot', async () => {
    process.env[CAP] = '2';
    const { send } = fakeExtension();
    const owner = createToolRouter();
    const other = createToolRouter();
    const first = JSON.parse(text(await owner.handleToolCall('chrome_lease_tab', {})));
    recordDriverTab('work', first.tabId);
    const pending = deferred();
    send.mockImplementationOnce(() => pending.reply);
    const closing = owner.handleToolCall('chrome_session_tabs', { action: 'close' });
    try {
      expect((await other.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
      expect(text(await other.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit: 2 /);
    } finally {
      pending.resolve({ status: 'success', data: { gone: true } });
      await closing;
    }
    expect((await other.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
  });

  test.each(['driver', 'lease', 'tracked'])(
    'a disconnected profile counts a %s tab through its grace and again on reconnect',
    async (kind) => {
      process.env[CAP] = '1';
      fakeExtension();
      const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
      const socket = () => Object.assign(new EventEmitter(), { send: jest.fn(), readyState: 1 });
      profileRegistry.register('agent', socket());
      const router = createToolRouter();
      if (kind === 'driver') recordDriverTab('agent', 55);
      if (kind === 'lease') await router.handleToolCall('chrome_lease_tab', { profile: 'agent' });
      if (kind === 'tracked') {
        await router.handleToolCall('chrome_navigate', {
          profile: 'agent',
          url: 'https://example.com',
        });
      }
      profileRegistry.deregister('agent');
      try {
        now.mockReturnValue(120999);
        expect(text(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }))).toMatch(
          /^TabLimit:/,
        );
        now.mockReturnValue(121000);
        expect(
          (await router.handleToolCall('chrome_lease_tab', { profile: 'work' })).isError,
        ).toBeFalsy();
        profileRegistry.register('agent', socket());
        expect(
          JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {}))).tab_admission
            .agent_tabs,
        ).toBe(2);
      } finally {
        forgetDriverProfile('agent');
        profileRegistry.deregister('agent');
      }
    },
  );

  test('a cap recheck preserves the lease owner strict targeting', async () => {
    process.env[CAP] = '1';
    const { info } = fakeExtension();
    const owner = createToolRouter();
    const other = createToolRouter();
    await owner.handleToolCall('chrome_lease_tab', {});
    info.mockResolvedValueOnce({ status: 'success', data: { exists: false } });
    expect((await other.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
    expect(text(await owner.handleToolCall('chrome_click_element', {}))).toMatch(/^StrictTabs:/);
  });

  test('chrome_fn_run refuses the opening request for both private and shared functions', async () => {
    process.env[CAP] = '1';
    const dir = fs.mkdtempSync(path.join(process.cwd(), '.tab-admission-'));
    process.env.MOKUTAB_DATA_DIR = dir;
    process.env.MOKUTAB_SHARED_FN_DIR = path.join(dir, 'functions-shared');
    const { open, send } = fakeExtension();
    const router = createToolRouter();
    try {
      for (const [folder, name] of [
        ['functions', 'private'],
        ['functions-shared', 'shared'],
      ]) {
        const namespace = path.join(dir, folder, 'example');
        fs.mkdirSync(namespace, { recursive: true });
        fs.writeFileSync(
          path.join(namespace, `${name}.yaml`),
          JSON.stringify({
            name: `example.${name}`,
            version: 1,
            description: 'Read an example page',
            kind: 'read',
            params: { type: 'object', properties: {} },
            target: { url: 'https://example.com' },
            steps: [{ id: 'read', type: 'js', code: 'return document.title;' }],
          }),
        );
      }
      await router.handleToolCall('chrome_lease_tab', {});
      for (const name of ['example.private', 'example.shared']) {
        const result = await router.handleToolCall('chrome_fn_run', { name });
        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain('TabLimit:');
      }
      expect(open).toHaveBeenCalledTimes(1);
      expect(send.mock.calls.some(([, , type]) => type === NativeMessageType.CALL_TOOL)).toBe(
        false,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('function windows handed to the person stop counting', async () => {
    process.env[CAP] = '2';
    const { send } = fakeExtension();
    const reply = send.getMockImplementation()!;
    send.mockImplementation(async (profile, payload: any, type, timeout) => {
      if (type === NativeMessageType.AGENT_TAB_CLOSE) {
        return { status: 'success', data: { gone: false, skipped: 'kept' } };
      }
      return reply(profile, payload, type, timeout);
    });
    const router = createToolRouter();
    const definition = {
      name: 'example.read',
      description: 'Read an example page',
      kind: 'read',
      params: { type: 'object', properties: {} },
      target: { url: 'https://example.com' },
      steps: [{ id: 'finish', type: 'finish', value: { ok: true } }],
    };
    for (let run = 0; run < 2; run++) {
      const result = await router.handleToolCall('chrome_fn_run', { definition });
      expect(JSON.parse(text(result))).toMatchObject({ status: 'ok' });
    }
    expect(
      send.mock.calls.filter(([, , type]) => type === NativeMessageType.AGENT_TAB_CLOSE),
    ).toHaveLength(2);
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
  });

  test.each([
    { isError: false, limits: true },
    { isError: true, limits: true },
    { isError: false, limits: false },
  ])(
    'bulk close handles a handoff with close error $isError and limits $limits',
    async ({ isError, limits }) => {
      if (limits) process.env[CAP] = '2';
      const { send } = fakeExtension();
      const router = createToolRouter();
      await router.handleToolCall('chrome_navigate', { url: 'https://example.com' });
      recordDriverTab('work', 101);
      send.mockResolvedValueOnce({
        status: 'success',
        data: isError
          ? {
              isError,
              content: [{ type: 'text', text: 'fake close failure' }],
              kept_tab_ids: [100, 101],
            }
          : { content: [{ type: 'text', text: JSON.stringify({ keptTabIds: [100, 101] }) }] },
      });
      const close = await router.handleToolCall('chrome_close_tabs', { tabIds: [100, 101] });
      expect(close).not.toHaveProperty('kept_tab_ids');
      expect(bridgeTrackedTabs.has('work', 100)).toBe(!limits);
      if (!limits) return;
      expect(JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {})))).toMatchObject(
        { tab_admission: { agent_tabs: 0 } },
      );
    },
  );

  test('page save at capacity suggests skipping its render check', async () => {
    process.env[CAP] = '1';
    const { send } = fakeExtension();
    const router = createToolRouter();
    await createToolRouter().handleToolCall('chrome_lease_tab', {});
    const args = { tabId: 55, page_id: 1, content: {} };
    expect(text(await router.handleToolCall('workato_lcap_page_save', args))).toMatch(
      /^TabLimit:.*Pass skip_render_check: true/,
    );
    expect(send.mock.calls.some(([, body]: any[]) => body.name === 'workato_lcap_page_save')).toBe(
      false,
    );
    expect(
      (
        await router.handleToolCall('workato_lcap_page_save', {
          ...args,
          skip_render_check: true,
        })
      ).isError,
    ).toBeFalsy();
    expect(send.mock.lastCall?.[1]).toMatchObject({ name: 'workato_lcap_page_save' });
  });

  test.each([
    ['chrome_console', { url: 'https://example.com' }],
    ['chrome_get_web_content', { url: 'https://example.com' }],
    ['workato_lcap_page_validate', { page_id: 1 }],
  ])('a tab reported by %s fills the remaining slot', async (name, args) => {
    process.env[CAP] = '1';
    const { send } = fakeExtension();
    const router = createToolRouter();
    send.mockResolvedValueOnce({
      status: 'success',
      data: { content: [{ text: 'example' }], admitted_tab_ids: [200] },
    });
    expect((await router.handleToolCall(name, args)).isError).toBeFalsy();
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      name: CONDITIONAL_TAB_TOOL,
      tabAdmission: { name },
    });
    expect(bridgeTrackedTabs.has('work', 200)).toBe(true);
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit: 1 /);
  });

  test('a failed open returns the slot', async () => {
    process.env[CAP] = '1';
    const { open } = fakeExtension();
    const router = createToolRouter();
    open.mockResolvedValueOnce({ status: 'error', error: 'fake open failed' });
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toContain('fake open failed');
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
    expect(open).toHaveBeenCalledTimes(2);
  });

  test('a lease open reply arriving after the transport timeout loses its tab id', async () => {
    process.env[CAP] = '1';
    jest.useFakeTimers();
    const send = jest.fn<(message: string) => void>();
    const socket = Object.assign(new EventEmitter(), { send, readyState: 1 });
    profileRegistry.register('agent', socket);
    try {
      const router = createToolRouter();
      const opening = router.handleToolCall('chrome_lease_tab', { profile: 'agent' });
      await jest.advanceTimersByTimeAsync(0);
      const request = send.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .find((message) => message.type === NativeMessageType.AGENT_TAB_OPEN);
      expect(request).toBeDefined();
      await jest.advanceTimersByTimeAsync(20_000);
      expect(text(await opening)).toContain('timed out after 20000ms');
      socket.emit(
        'message',
        JSON.stringify({
          responseToRequestId: request.requestId,
          payload: { status: 'success', data: { tabId: 200, windowId: 5 } },
        }),
      );
      expect(bridgeLeases.findByTab('agent', 200)).toBeUndefined();
      expect(JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {})))).toMatchObject(
        { tab_admission: { agent_tabs: 0 } },
      );
    } finally {
      profileRegistry.deregister('agent');
      jest.useRealTimers();
    }
  });

  test('an aborted open returns the slot after cleanup', async () => {
    process.env[CAP] = '1';
    const { open, send } = fakeExtension();
    const router = createToolRouter();
    const pending = deferred();
    open.mockImplementationOnce(() => pending.reply);
    const controller = new AbortController();
    const cancelled = router.handleToolCall('chrome_lease_tab', {}, controller.signal);
    controller.abort();
    pending.resolve({ status: 'success', data: { tabId: 99 } });
    expect(text(await cancelled)).toContain('cancelled');
    // The client receives cancellation before the background cleanup settles.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(send.mock.calls.some(([, , type]) => type === NativeMessageType.AGENT_TAB_CLOSE)).toBe(
      true,
    );
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
    expect(open).toHaveBeenCalledTimes(2);
  });

  test('tracked tabs count, an existing tab can be reused, and an unknown target can be refused', async () => {
    process.env[CAP] = '1';
    const { send } = fakeExtension();
    const router = createToolRouter();
    const args = { url: 'https://example.com', newWindow: true };
    expect((await router.handleToolCall('chrome_navigate', args)).isError).toBeFalsy();
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(/^TabLimit:/);
    expect(text(await router.handleToolCall('chrome_navigate', { ...args, tabId: 55 }))).toBe(
      'reused',
    );
    expect(text(await router.handleToolCall('chrome_navigate', { ...args, tabId: 56 }))).toMatch(
      /^TabLimit:/,
    );
    expect(send.mock.calls.some(([, body]: any[]) => body.name === CONDITIONAL_TAB_TOOL)).toBe(
      true,
    );
  });

  test('owner batches must fit, and completed owner tabs belong to the person', async () => {
    process.env[CAP] = '1';
    const { send } = fakeExtension();
    const router = createToolRouter();
    const tab = { url: 'https://example.com' };
    const refusal = await router.handleToolCall('chrome_owner_tabs', {
      action: 'open',
      tabs: [tab, tab],
    });
    expect(text(refusal)).toMatch(/^TabLimit: .* Requested 2 tabs\./);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await router.handleToolCall('chrome_owner_tabs', { action: 'open', tabs: [tab] })).isError,
    ).toBeFalsy();
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
  });

  const linuxTest = process.platform === 'linux' ? test : test.skip;
  linuxTest.each(['counted', 'uncounted', 'implicit', 'replaced'])(
    'older extension navigation under low memory with a %s target',
    async (kind) => {
      process.env[CAP] = '1';
      mockLinuxMemory();
      const { send } = fakeExtension({ old: true });
      const router = createToolRouter();
      const counted = kind === 'counted' || kind === 'replaced';
      const first = counted
        ? JSON.parse(text(await router.handleToolCall('chrome_lease_tab', {})))
        : undefined;
      process.env[FLOOR] = '251';
      const reply = send.getMockImplementation()!;
      send.mockImplementation(async (profile, payload: any, type, timeout) => {
        if (payload.name === 'chrome_navigate') {
          return {
            status: 'success',
            data:
              kind === 'replaced'
                ? {
                    content: [{ type: 'text', text: JSON.stringify({ tabId: 200 }) }],
                    opened_tab_ids: [200],
                  }
                : { content: [{ text: 'reused' }] },
          };
        }
        return reply(profile, payload, type, timeout);
      });
      const result = await router.handleToolCall('chrome_navigate', {
        url: 'https://example.com',
        ...(counted ? { lease: first.lease } : kind === 'uncounted' ? { tabId: 55 } : {}),
      });
      const plain = send.mock.calls.filter(([, body]: any[]) => body.name === 'chrome_navigate');
      expect(plain).toHaveLength(counted ? 1 : 0);
      if (counted) {
        expect(result.isError).toBeFalsy();
        expect(plain[0]?.[1]).toMatchObject({ args: { tabId: first.tabId } });
        expect(
          JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {}))),
        ).toMatchObject({ tab_admission: { agent_tabs: 1 } });
        expect(bridgeTrackedTabs.has('work', 200)).toBe(kind === 'replaced');
      } else {
        expect(text(result)).toMatch(/^LowMemory:/);
      }
    },
  );

  linuxTest('the memory floor refuses an open even with the count limit off', async () => {
    process.env[FLOOR] = '251';
    const { open } = fakeExtension();
    mockLinuxMemory();
    const router = createToolRouter();
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(
      /^LowMemory: 250 MB headroom, floor 251 MB\./,
    );
    expect(open).not.toHaveBeenCalled();
    for (const needResponseBody of [true, false]) {
      const result = await router.handleToolCall('chrome_network_capture', {
        action: 'start',
        url: 'https://example.com',
        needResponseBody,
      });
      expect(text(result)).toMatch(/^LowMemory: 250 MB headroom, floor 251 MB\./);
    }
    process.env[FLOOR] = '250';
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
  });
});

function mockLinuxMemory() {
  const actualRead = fs.readFileSync;
  const read = jest.spyOn(fs, 'readFileSync');
  const fakeRead = linuxFiles();
  read.mockImplementation(((file: string, ...args: unknown[]) =>
    typeof file === 'string' && (file.startsWith('/proc/') || file.startsWith('/cg/'))
      ? fakeRead(file)
      : (actualRead as any)(file, ...args)) as typeof fs.readFileSync);
}

function linuxFiles(overrides: Record<string, string | undefined> = {}) {
  const mib = 1024 * 1024;
  const files: Record<string, string | undefined> = {
    '/proc/meminfo': 'MemAvailable: 921600 kB\n',
    '/proc/self/cgroup': '0::/service/bridge\n',
    '/proc/self/mountinfo': '30 28 0:27 / /cg rw - cgroup2 cgroup rw\n',
    '/cg/service/bridge/memory.max': 'max\n',
    '/cg/service/memory.max': String(800 * mib),
    '/cg/service/memory.current': String(700 * mib),
    '/cg/service/memory.stat': `inactive_file ${150 * mib}\n`,
    '/cg/memory.max': 'max\n',
    ...overrides,
  };
  return (path: string) => {
    const value = files[path];
    if (value === undefined) throw new Error('unreadable fake memory file');
    return value;
  };
}

describe('memory headroom', () => {
  test('takes the smallest limit across cgroup ancestors and the host', () => {
    expect(memoryHeadroomMb('linux', linuxFiles())).toBe(250);
    expect(
      memoryHeadroomMb('linux', linuxFiles({ '/proc/meminfo': 'MemAvailable: 102400 kB\n' })),
    ).toBe(100);
    expect(memoryHeadroomMb('linux', linuxFiles({ '/cg/service/memory.max': 'max' }))).toBe(900);
  });

  test('a cgroup without its own controller still inherits its parent limit', () => {
    const read = linuxFiles();
    expect(
      memoryHeadroomMb('linux', (path) => {
        if (path === '/cg/service/bridge/memory.max') {
          throw Object.assign(new Error('no controller file'), { code: 'ENOENT' });
        }
        return read(path);
      }),
    ).toBe(250);
  });

  test('a failed cgroup read falls back to MemAvailable and failed host reads fail open', () => {
    expect(memoryHeadroomMb('linux', linuxFiles({ '/cg/service/memory.stat': undefined }))).toBe(
      900,
    );
    expect(
      memoryHeadroomMb('linux', linuxFiles({ '/proc/meminfo': 'MemTotal: 1048576 kB' })),
    ).toBeNull();
    expect(
      memoryHeadroomMb('win32', linuxFiles(), () => {
        throw new Error('unavailable');
      }),
    ).toBeNull();
  });

  test('Windows uses free memory and macOS does not read it', () => {
    const free = jest.fn(() => 64 * 1024 * 1024);
    expect(memoryHeadroomMb('win32', linuxFiles(), free)).toBe(64);
    expect(memoryHeadroomMb('darwin', linuxFiles(), free)).toBeNull();
    expect(free).toHaveBeenCalledTimes(1);
  });
});
