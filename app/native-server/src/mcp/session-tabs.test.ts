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
  /**
   * Tabs the user took over, by what the extension finds right before the close:
   * 'kept' (pinned or on the keep list), 'active_focused', or 'prompt' (a
   * leave-page prompt keeps the tab alive after remove). Like the real
   * extension, a skip happens only when the request asks for it.
   */
  userOwned?: Map<number, 'kept' | 'active_focused' | 'prompt'>;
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
        const owned = opts.userOwned?.get(payload.tabId);
        if (owned === 'kept' && payload.skip_if_kept === true) {
          return { status: 'success', data: { closed: false, gone: false, skipped: 'kept' } };
        }
        if (owned === 'active_focused' && payload.skip_if_focused === true) {
          return {
            status: 'success',
            data: { closed: false, gone: false, skipped: 'active_focused' },
          };
        }
        if (owned === 'prompt') return { status: 'success', data: { closed: true, gone: false } };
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
const releasedTabs = (sendRequest: any): number[] =>
  sendRequest.mock.calls
    .filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_RELEASE)
    .map((c: any[]) => c[1].tabId);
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
    // The adopted tab stays open and goes back to the person; nothing else is handed over.
    expect(releasedTabs(sendRequest)).toEqual([55]);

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
    // It stays open with nobody holding it: the person gets the page's own prompts back.
    expect(releasedTabs(sendRequest)).toEqual([100]);
  });
  for (const [why, owned, reason] of [
    [
      'pinned, on the keep list or taken by a person',
      'kept',
      'pinned, on the keep list or taken by a person: left open, lease released',
    ],
    ['active in a focused window', 'active_focused', 'in use'],
    ['kept alive by a leave-page prompt', 'prompt', 'still open'],
  ] as const) {
    test(`close keeps a leased tab the user took over: ${why}`, async () => {
      const sendRequest = mockExtension({ userOwned: new Map([[100, owned]]) });
      const router = createToolRouter();
      const leased = parse(await router.handleToolCall('chrome_lease_tab', {}));
      expect(leased.tabId).toBe(100);

      const result = parse(await router.handleToolCall('chrome_session_tabs', { action: 'close' }));
      expect(result.closed).toEqual([]);
      expect(result.kept).toEqual([
        { profile: 'work', tabId: 100, reason: expect.stringContaining(reason) },
      ]);
      // A pinned or listed tab is the user's now: its lease stays released
      // (it would never expire with idle close off). Any other kept tab is
      // still the session's, so the lease is back and the sweep retries.
      if (owned === 'kept') expect(bridgeLeases.get(leased.lease)).toBeUndefined();
      else expect(bridgeLeases.get(leased.lease)).toBeDefined();
      const sent = sendRequest.mock.calls.find(
        (c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE,
      );
      expect(sent?.[1]).toMatchObject({ tabId: 100, skip_if_kept: true, skip_if_focused: true });
    });
  }

  test('close still closes a leased tab nobody took over, and an explicit release is unchanged', async () => {
    const sendRequest = mockExtension({ userOwned: new Map([[101, 'kept']]) });
    const router = createToolRouter();
    const plain = parse(await router.handleToolCall('chrome_lease_tab', {}));
    const pinned = parse(await router.handleToolCall('chrome_lease_tab', {}));
    expect(pinned.tabId).toBe(101);
    // An explicit release closes the tab as asked, without the keep checks.
    const released = parse(
      await router.handleToolCall('chrome_release_tab', { lease: pinned.lease, keep_tab: false }),
    );
    expect(released.tab_closed).toBe(true);
    const releaseCall = sendRequest.mock.calls.find(
      (c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE && c[1].tabId === 101,
    );
    expect(releaseCall?.[1]).toEqual({ tabId: 101 });

    const result = parse(await router.handleToolCall('chrome_session_tabs', { action: 'close' }));
    expect(result.closed).toEqual([
      { profile: 'work', tabId: plain.tabId, reason: 'leased by this session' },
    ]);
  });

  test('a profile argument limits list and close to that profile', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    // One tab the session opened (tracked) in each profile as well.
    await router.handleToolCall('chrome_navigate', {
      url: 'https://example.com/w',
      newWindow: true,
      profile: 'work',
    });
    await router.handleToolCall('chrome_navigate', {
      url: 'https://example.com/g',
      newWindow: true,
      profile: 'agent',
    });
    const inWork = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }));
    const inAgent = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'agent' }));
    await router.handleToolCall('chrome_navigate', {
      url: 'https://example.com/a',
      newWindow: true,
      profile: 'agent',
      tabId: inAgent.tabId,
    });

    const all = parse(await router.handleToolCall('chrome_session_tabs', { action: 'list' }));
    const trackedIn = (profile: string): number[] =>
      all.profiles[profile].filter((t: any) => t.lease === undefined).map((t: any) => t.tabId);
    const trackedWork = trackedIn('work');
    const trackedAgent = trackedIn('agent');
    expect(trackedWork).toHaveLength(1);
    expect(trackedAgent.length).toBeGreaterThan(0);

    const listedAgent = parse(
      await router.handleToolCall('chrome_session_tabs', { action: 'list', profile: 'agent' }),
    );
    expect(Object.keys(listedAgent.profiles)).toEqual(['agent']);
    expect(listedAgent.profiles.agent.map((t: any) => t.tabId).sort()).toEqual(
      [inAgent.tabId, ...trackedAgent].sort(),
    );
    const listed = parse(
      await router.handleToolCall('chrome_session_tabs', { action: 'list', profile: 'work' }),
    );
    expect(Object.keys(listed.profiles)).toEqual(['work']);
    expect(listed.profiles.work.map((t: any) => t.tabId).sort()).toEqual(
      [inWork.tabId, ...trackedWork].sort(),
    );

    const result = parse(
      await router.handleToolCall('chrome_session_tabs', { action: 'close', profile: 'agent' }),
    );
    expect(result.closed.every((t: any) => t.profile === 'agent')).toBe(true);
    expect(result.closed.map((t: any) => t.tabId)).toContain(inAgent.tabId);
    expect(result.closed.map((t: any) => t.tabId)).toEqual(expect.arrayContaining(trackedAgent));
    expect(closedTabs(sendRequest)).not.toContain(inWork.tabId);
    expect(closedTabs(sendRequest)).not.toContain(trackedWork[0]);
    // The work profile's opened tab is still tracked, the agent profile's are gone.
    expect(bridgeTrackedTabs.has('work', trackedWork[0])).toBe(true);
    for (const id of trackedAgent) expect(bridgeTrackedTabs.has('agent', id)).toBe(false);
    // The work profile's lease is untouched and still the session's.
    expect(bridgeLeases.get(inWork.lease)).toBeDefined();
    expect(bridgeLeases.get(inAgent.lease)).toBeUndefined();

    // Without a profile, everything of the session goes, as before.
    const rest = parse(await router.handleToolCall('chrome_session_tabs', { action: 'close' }));
    expect(rest.closed.map((t: any) => t.tabId).sort()).toEqual(
      [inWork.tabId, ...trackedWork].sort(),
    );
  });
});
