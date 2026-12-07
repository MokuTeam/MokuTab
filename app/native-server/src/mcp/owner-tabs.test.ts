/**
 * chrome_owner_tabs from the bridge's side: it is routed to the extension like
 * any tool, and the tabs it opens belong to no session, so tab hygiene, lease
 * cleanup, session close and chrome_session_tabs never close them.
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { NativeMessageType, CORE_TOOL_SCHEMAS } from '@mokuhub/mokutab-shared';
import { createToolRouter } from './register-tools';
import { profileRegistry } from '../server/profile-registry';
import { SESSION_CLOSE_GRACE_MS, bridgeLeases, bridgeTrackedTabs } from './tab-leases';
import { resetBridgeTabHygiene, sweepBridgeTabs } from './tab-hygiene';

const parse = (result: any): any => JSON.parse((result.content[0] as any).text);

function mockExtension() {
  jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work', 'agent']);
  jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
  let nextTab = 100;
  return jest
    .spyOn(profileRegistry, 'sendRequest')
    .mockImplementation(async (_profile: string, payload: any, type?: string) => {
      if (type === NativeMessageType.AGENT_TAB_OPEN) {
        return { status: 'success', data: { tabId: nextTab++, windowId: 5 } };
      }
      if (type === NativeMessageType.AGENT_TAB_INFO) {
        return {
          status: 'success',
          data: { exists: true, tabId: payload.tabId, active: false, window_focused: false },
        };
      }
      if (type === NativeMessageType.AGENT_TAB_CLOSE) {
        return { status: 'success', data: { closed: true, gone: true } };
      }
      if (payload?.name === 'chrome_owner_tabs') {
        const body = {
          set: payload.args.set,
          window_id: 9,
          tabs: (payload.args.tabs ?? []).map((t: any) => ({
            tab_id: nextTab++,
            url: t.url,
            banner: true,
          })),
        };
        return {
          status: 'success',
          data: { content: [{ type: 'text', text: JSON.stringify(body) }] },
        };
      }
      return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };
    });
}

const closeCalls = (sendRequest: any) =>
  sendRequest.mock.calls.filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE);

describe('chrome_owner_tabs in the bridge', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    resetBridgeTabHygiene();
  });

  test('the call is routed to the extension, to the profile named, and answered as is', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    const result = await router.handleToolCall('chrome_owner_tabs', {
      action: 'open',
      set: 'acme/invoice-check',
      tabs: [{ url: 'https://example.com/a', note: 'check the total' }],
      profile: 'agent',
    });
    const body = parse(result);
    expect(body.set).toBe('acme/invoice-check');
    expect(body.tabs[0]).toMatchObject({ url: 'https://example.com/a', banner: true });
    const call = sendRequest.mock.calls.find((c: any[]) => c[1]?.name === 'chrome_owner_tabs')!;
    expect(call[0]).toBe('agent');
    expect(call[1].args).not.toHaveProperty('profile');
  });

  test('owner tabs are tracked nowhere: no lease, no tracked tab, nothing in the session listing', async () => {
    mockExtension();
    const router = createToolRouter();
    await router.handleToolCall('chrome_owner_tabs', {
      action: 'open',
      set: 's',
      tabs: [{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }],
    });
    expect(bridgeTrackedTabs.ownedTabs('x')).toEqual([]);
    expect(bridgeTrackedTabs.summary(Date.now(), 'x')).toEqual([]);
    const listed = parse(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.opened_tabs).toEqual([]);
    expect(listed.leases).toEqual([]);
    const session = parse(await router.handleToolCall('chrome_session_tabs', { action: 'list' }));
    expect(session.profiles).toEqual({});
  });

  test('hygiene, session close and chrome_session_tabs close never close them', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const sendRequest = mockExtension();
    const router = createToolRouter();
    // The session has tabs of its own, so the sweep and the close have work to do.
    const leased = parse(await router.handleToolCall('chrome_lease_tab', {}));
    await router.handleToolCall('chrome_owner_tabs', {
      action: 'open',
      set: 's',
      tabs: [{ url: 'https://example.com/a' }],
    });
    const ownerTabId = 101;

    const closed = parse(await router.handleToolCall('chrome_session_tabs', { action: 'close' }));
    expect(closed.closed.map((t: any) => t.tabId)).toEqual([leased.tabId]);

    // A second lease, then the session ends and the grace and idle limits pass.
    await router.handleToolCall('chrome_lease_tab', {});
    router.close();
    jest.setSystemTime(Date.now() + SESSION_CLOSE_GRACE_MS + 31 * 60_000);
    await sweepBridgeTabs();

    const closedIds = closeCalls(sendRequest).map((c: any[]) => c[1].tabId);
    expect(closedIds).not.toContain(ownerTabId);
    expect(closedIds.length).toBeGreaterThan(0);
    expect(bridgeLeases.size).toBe(0);
  });

  test('the tool is served with its schema and a description under 2 KB', () => {
    const tool = CORE_TOOL_SCHEMAS.find((t) => t.name === 'chrome_owner_tabs')!;
    expect(tool).toBeDefined();
    expect(Buffer.byteLength(tool.description ?? '', 'utf8')).toBeLessThan(2048);
    expect(tool.description).toContain('chrome_lease_tab');
    expect(JSON.stringify(tool)).not.toMatch(/[–—]/);
    const props = (tool.inputSchema as any).properties;
    expect(props.tabs.maxItems).toBe(20);
    // note uses tab_id, never tabId: the bridge must not treat it as a leased tab.
    expect(props.tab_id).toBeDefined();
    expect(props.tabId).toBeUndefined();
  });

  test('the description says every set is forgotten when the browser starts', () => {
    const tool = CORE_TOOL_SCHEMAS.find((t) => t.name === 'chrome_owner_tabs')!;
    const text = tool.description ?? '';
    expect(text).toMatch(/forgotten when the browser starts/);
    expect(text).toMatch(/after a browser restart list is empty/);
    expect(text).not.toMatch(/list shows only what is live/);
  });
});
