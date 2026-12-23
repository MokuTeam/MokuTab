import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { profileRegistry } from '../server/profile-registry';
import { createToolRouter } from './register-tools';
import { CONDITIONAL_TAB_TOOL, memoryHeadroomMb } from './tab-admission';
import { resetBridgeTabHygiene } from './tab-hygiene';

const CAP = 'MOKUTAB_MAX_AGENT_TABS';
const FLOOR = 'MOKUTAB_MIN_FREE_MEMORY_MB';

function text(result: { content: unknown[] }): string {
  const raw = (result.content[0] as { text: string }).text;
  if (!raw.startsWith('{"error":')) return raw;
  const { error } = JSON.parse(raw);
  return `${error.code}: ${error.message}`;
}

function fakeExtension() {
  jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work', 'agent']);
  jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
  let tabId = 100;
  const open = jest.fn(
    async (_profile: string): Promise<any> => ({
      status: 'success',
      data: { tabId: tabId++, windowId: 5 },
    }),
  );
  const send = jest
    .spyOn(profileRegistry, 'sendRequest')
    .mockImplementation(async (profile, payload: any, type) => {
      if (type === NativeMessageType.AGENT_TAB_OPEN) return open(profile);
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
      if (type === NativeMessageType.CALL_TOOL) {
        const { name, args, tabAdmission } = payload;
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
  return { open, send };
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

  test('a failed open returns the slot', async () => {
    process.env[CAP] = '1';
    const { open } = fakeExtension();
    const router = createToolRouter();
    open.mockResolvedValueOnce({ status: 'error', error: 'fake open failed' });
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toContain('fake open failed');
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
    expect(open).toHaveBeenCalledTimes(2);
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
  linuxTest('the memory floor refuses an open even with the count limit off', async () => {
    process.env[FLOOR] = '251';
    const { open } = fakeExtension();
    const actualRead = fs.readFileSync;
    const read = jest.spyOn(fs, 'readFileSync');
    const fakeRead = linuxFiles();
    read.mockImplementation(((file: string, ...args: unknown[]) =>
      typeof file === 'string' && (file.startsWith('/proc/') || file.startsWith('/cg/'))
        ? fakeRead(file)
        : (actualRead as any)(file, ...args)) as typeof fs.readFileSync);
    const router = createToolRouter();
    expect(text(await router.handleToolCall('chrome_lease_tab', {}))).toMatch(
      /^LowMemory: 250 MB headroom, floor 251 MB\./,
    );
    expect(open).not.toHaveBeenCalled();
    process.env[FLOOR] = '250';
    expect((await router.handleToolCall('chrome_lease_tab', {})).isError).toBeFalsy();
  });
});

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

  test('unreadable or invalid readings fail open', () => {
    expect(
      memoryHeadroomMb('linux', linuxFiles({ '/cg/service/memory.stat': undefined })),
    ).toBeNull();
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
