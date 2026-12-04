/**
 * chrome_session_tabs through the real router, the extension transport mocked:
 * naming (tab groups), listing and closing, with two sessions side by side.
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { createToolRouter } from './register-tools';
import { profileRegistry } from '../server/profile-registry';
import { resetBridgeTabHygiene } from './tab-hygiene';
import { bridgeLeases, bridgeTrackedTabs } from './tab-leases';

const parse = (result: any): any => JSON.parse((result.content[0] as any).text);

interface Opts {
  /** Tabs the user visited after the agent last used them. */
  visited?: Set<number>;
  failGroup?: boolean;
  /** Group requests answer success but skip every tab (no tabGroups permission). */
  skipGroup?: boolean;
  /** Closing a tab fails (profile unreachable). */
  failClose?: boolean;
}

function mockExtension(opts: Opts = {}) {
  jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work', 'agent']);
  jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
  let nextTab = 100;
  const open = new Set<number>([55, 56]); // 55: a tab to adopt, 56: the user's own
  return jest
    .spyOn(profileRegistry, 'sendRequest')
    .mockImplementation(async (_profile: string, payload: any, type?: string) => {
      if (type === NativeMessageType.AGENT_TAB_OPEN) {
        const tabId = nextTab++;
        open.add(tabId);
        return { status: 'success', data: { tabId, windowId: 5 } };
      }
      if (type === NativeMessageType.AGENT_TAB_GROUP) {
        if (opts.skipGroup) {
          return {
            status: 'success',
            data: {
              grouped: [],
              skipped: payload.tabIds.map((tabId: number) => ({ tabId, reason: 'x' })),
            },
          };
        }
        return opts.failGroup
          ? { status: 'error', error: 'no tabGroups permission' }
          : { status: 'success', data: { grouped: payload.tabIds, skipped: [] } };
      }
      if (type === NativeMessageType.AGENT_TAB_INFO) {
        return {
          status: 'success',
          data: {
            exists: open.has(payload.tabId),
            tabId: payload.tabId,
            active: false,
            window_focused: false,
            ...(opts.visited?.has(payload.tabId)
              ? { last_accessed: Date.now() + 10 * 60_000 }
              : {}),
          },
        };
      }
      if (type === NativeMessageType.AGENT_TAB_CLOSE && opts.failClose) {
        return { status: 'error', error: 'profile unreachable' };
      }
      if (type === NativeMessageType.AGENT_TAB_CLOSE) {
        open.delete(payload.tabId);
        return { status: 'success', data: { closed: true, gone: true } };
      }
      if (payload?.name === 'get_windows_and_tabs') {
        const tabs = [...open].map((tabId) => ({
          tabId,
          url: `https://example.com/${tabId}`,
          title: `Page ${tabId}`,
        }));
        return {
          status: 'success',
          data: {
            content: [{ type: 'text', text: JSON.stringify({ windows: [{ windowId: 5, tabs }] }) }],
          },
        };
      }
      if (payload?.name === 'chrome_navigate') {
        const tabId = nextTab++;
        open.add(tabId);
        return {
          status: 'success',
          data: {
            opened_tab_ids: [tabId],
            content: [
              {
                type: 'text',
                text: JSON.stringify({ success: true, tabId, windowId: 5, opened_new_tab: true }),
              },
            ],
          },
        };
      }
      return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };
    });
}

const groupCalls = (sendRequest: any) =>
  sendRequest.mock.calls
    .filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_GROUP)
    .map((c: any[]) => ({ profile: c[0], ...c[1] }));
const closedTabs = (sendRequest: any): number[] =>
  sendRequest.mock.calls
    .filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE)
    .map((c: any[]) => c[1].tabId);

describe('chrome_session_tabs', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    resetBridgeTabHygiene();
  });

  test('a session without a name never groups anything', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    await router.handleToolCall('chrome_lease_tab', {});
    await router.handleToolCall('chrome_navigate', { url: 'https://example.com', newWindow: true });
    expect(groupCalls(sendRequest)).toEqual([]);
  });

  test('name groups the tabs it holds now and every tab it leases or opens later', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    const first = parse(await router.handleToolCall('chrome_lease_tab', {}));
    // A session holding a lease must name a tab: the lease's own.
    await router.handleToolCall('chrome_navigate', {
      url: 'https://example.com',
      newWindow: true,
      tabId: first.tabId,
    });
    expect(groupCalls(sendRequest)).toEqual([]);

    const named = parse(
      await router.handleToolCall('chrome_session_tabs', {
        action: 'name',
        name: 'acme/invoice-check',
      }),
    );
    expect(named.name).toBe('acme/invoice-check');
    expect(named.grouped).toEqual([{ profile: 'work', tab_ids: [first.tabId, 101] }]);

    const second = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'agent' }));
    await router.handleToolCall('chrome_navigate', {
      url: 'https://example.com/b',
      newWindow: true,
      tabId: first.tabId,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const later = groupCalls(sendRequest).slice(1);
    expect(later).toEqual([
      { profile: 'agent', tabIds: [second.tabId], title: 'acme/invoice-check' },
      { profile: 'work', tabIds: [103], title: 'acme/invoice-check' },
    ]);
  });

  test('renaming regroups the session tabs under the new title', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    const leased = parse(await router.handleToolCall('chrome_lease_tab', {}));
    await router.handleToolCall('chrome_session_tabs', { action: 'name', name: 'acme/one' });
    const renamed = parse(
      await router.handleToolCall('chrome_session_tabs', { action: 'name', name: 'acme/two' }),
    );
    expect(renamed.renamed).toBe(true);
    expect(groupCalls(sendRequest).map((c: any) => c.title)).toEqual(['acme/one', 'acme/two']);
    expect(groupCalls(sendRequest)[1].tabIds).toEqual([leased.tabId]);
  });

  test('a group that cannot be made is reported, and the tabs stay usable', async () => {
    mockExtension({ failGroup: true });
    const router = createToolRouter();
    await router.handleToolCall('chrome_lease_tab', {});
    const named = parse(
      await router.handleToolCall('chrome_session_tabs', { action: 'name', name: 'acme' }),
    );
    expect(named.not_grouped).toHaveLength(1);
    expect(named.grouped).toEqual([]);
  });

  test('tabs the extension skipped are reported, and an adopted tab is never grouped', async () => {
    const sendRequest = mockExtension({ skipGroup: true });
    const router = createToolRouter();
    await router.handleToolCall('chrome_lease_tab', { adopt_tab_id: 55 });
    await router.handleToolCall('chrome_lease_tab', {});
    const named = parse(
      await router.handleToolCall('chrome_session_tabs', { action: 'name', name: 'acme' }),
    );
    expect(named.grouped).toEqual([]);
    expect(named.not_grouped).toEqual([{ profile: 'work', tab_ids: [100] }]);
    expect(groupCalls(sendRequest).flatMap((c: any) => c.tabIds)).not.toContain(55);
    const listed = parse(await router.handleToolCall('chrome_session_tabs', { action: 'list' }));
    expect(listed.profiles.work.find((t: any) => t.tabId === 55).group_title).toBeNull();
  });

  test("a tab that could not be closed stays the session's, for the sweep to retry", async () => {
    mockExtension({ failClose: true });
    const router = createToolRouter();
    const leased = parse(await router.handleToolCall('chrome_lease_tab', {}));
    const result = parse(await router.handleToolCall('chrome_session_tabs', { action: 'close' }));
    expect(result.closed).toEqual([]);
    expect(result.kept[0]).toMatchObject({ tabId: leased.tabId });
    expect(bridgeLeases.get(leased.lease)).toBeDefined();
  });

  test('a tracked tab that stays open stays tracked', async () => {
    mockExtension({ visited: new Set() });
    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { url: 'https://example.com', newWindow: true });
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['agent']);
    const result = parse(await router.handleToolCall('chrome_session_tabs', { action: 'close' }));
    expect(result.kept).toHaveLength(1);
    expect(bridgeTrackedTabs.has('work', 100)).toBe(true);
  });

  test('refuses a bad name and a bad action', async () => {
    mockExtension();
    const router = createToolRouter();
    for (const name of ['', '   ', 'x'.repeat(41), undefined]) {
      const result = await router.handleToolCall('chrome_session_tabs', { action: 'name', name });
      expect(result.isError).toBe(true);
    }
    const bad = await router.handleToolCall('chrome_session_tabs', { action: 'nope' });
    expect(bad.isError).toBe(true);
    const ok = await router.handleToolCall('chrome_session_tabs', {
      action: 'name',
      name: 'x'.repeat(40),
    });
    expect(ok.isError).toBeFalsy();
  });

  test('list shows this session only: leased and tracked tabs per profile', async () => {
    mockExtension();
    const mine = createToolRouter();
    const other = createToolRouter();
    const leased = parse(await mine.handleToolCall('chrome_lease_tab', {}));
    await mine.handleToolCall('chrome_navigate', {
      url: 'https://example.com',
      newWindow: true,
      tabId: leased.tabId,
    });
    const theirs = parse(await other.handleToolCall('chrome_lease_tab', {}));
    await mine.handleToolCall('chrome_session_tabs', { action: 'name', name: 'acme/list' });

    const listed = parse(await mine.handleToolCall('chrome_session_tabs', { action: 'list' }));
    expect(listed.name).toBe('acme/list');
    const tabs = listed.profiles.work;
    expect(tabs.map((t: any) => t.tabId).sort()).toEqual([leased.tabId, 101].sort());
    const leasedRow = tabs.find((t: any) => t.tabId === leased.tabId);
    expect(leasedRow).toMatchObject({
      lease: leased.lease,
      url: `https://example.com/${leased.tabId}`,
      title: `Page ${leased.tabId}`,
      group_title: 'acme/list',
    });
    expect(tabs.find((t: any) => t.tabId === 101).lease).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain(theirs.lease);
    expect(tabs.some((t: any) => t.tabId === theirs.tabId)).toBe(false);
  });

  test('close releases and closes this session only: leased and opened tabs go, adopted and others stay', async () => {
    const sendRequest = mockExtension();
    const mine = createToolRouter();
    const other = createToolRouter();
    const leasedA = parse(await mine.handleToolCall('chrome_lease_tab', {}));
    const leasedAgent = parse(await mine.handleToolCall('chrome_lease_tab', { profile: 'agent' }));
    const adopted = parse(await mine.handleToolCall('chrome_lease_tab', { adopt_tab_id: 55 }));
    await mine.handleToolCall('chrome_navigate', {
      url: 'https://example.com',
      newWindow: true,
      tabId: leasedA.tabId,
    });
    const theirs = parse(await other.handleToolCall('chrome_lease_tab', {}));
    await other.handleToolCall('chrome_navigate', {
      url: 'https://example.com/o',
      newWindow: true,
      tabId: theirs.tabId,
    });

    const result = parse(await mine.handleToolCall('chrome_session_tabs', { action: 'close' }));

    const closedIds = result.closed.map((t: any) => t.tabId).sort();
    expect(closedIds).toEqual([leasedA.tabId, leasedAgent.tabId, 102].sort());
    expect(result.kept).toEqual([
      { profile: 'work', tabId: 55, reason: expect.stringContaining('adopted') },
    ]);
    // Exactly those tabs were closed: not 55, not the user's 56, not the other session's.
    expect(closedTabs(sendRequest).sort()).toEqual(closedIds);
    expect(closedTabs(sendRequest)).not.toContain(theirs.tabId);
    expect(closedTabs(sendRequest)).not.toContain(56);
    expect(closedTabs(sendRequest)).not.toContain(104);

    // The session holds nothing any more; the other session's lease and tab remain.
    expect(bridgeLeases.get(leasedA.lease)).toBeUndefined();
    expect(bridgeLeases.get(adopted.lease)).toBeUndefined();
    expect(bridgeLeases.get(theirs.lease)).toBeDefined();
    expect(bridgeTrackedTabs.has('work', 104)).toBe(true);
    expect(bridgeTrackedTabs.has('work', 102)).toBe(false);
    const again = parse(await mine.handleToolCall('chrome_session_tabs', { action: 'close' }));
    expect(again).toEqual({ closed: [], kept: [] });
  });

  test('close keeps an opened tab the user visited', async () => {
    const sendRequest = mockExtension({ visited: new Set([100]) });
    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { url: 'https://example.com', newWindow: true });
    const result = parse(await router.handleToolCall('chrome_session_tabs', { action: 'close' }));
    expect(result.closed).toEqual([]);
    expect(result.kept).toEqual([
      { profile: 'work', tabId: 100, reason: expect.stringContaining('visited') },
    ]);
    expect(closedTabs(sendRequest)).toEqual([]);
  });
});
