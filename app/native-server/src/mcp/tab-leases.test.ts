/**
 * Tab leases, strict targeting, the cross-profile pin rule and cancellation,
 * exercised through the real router with the extension transport mocked.
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from 'events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { NativeMessageType, TOOL_SCHEMAS } from '@mokuhub/mokutab-shared';
import { createMcpServer } from './mcp-server';
import { createToolRouter, raceAbort } from './register-tools';
import { ProfileRegistry, profileRegistry } from '../server/profile-registry';
import {
  LeaseTable,
  SESSION_CLOSE_GRACE_MS,
  TrackedTabTable,
  applyLease,
  bridgeLeases,
  bridgeTrackedTabs,
  withLeaseToolSchemas,
} from './tab-leases';
import {
  BRIDGE_RUN_ID,
  RELEASE_NOTICE_TIMEOUT_MS,
  USER_VISIT_SLOP_MS,
  pendingReleasesFor,
  releaseTabToPerson,
  getProfileIdleMinutes,
  hasActiveSweepTimer,
  installTabHygieneSync,
  resetBridgeTabHygiene,
  setProfileIdleMinutes,
} from './tab-hygiene';

const parse = (result: any): any => JSON.parse((result.content[0] as any).text);

function mockExtension(tabIdFor: Record<string, number> = { centium: 77, personal: 88 }) {
  jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['personal', 'centium']);
  jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('personal');
  return jest
    .spyOn(profileRegistry, 'sendRequest')
    .mockImplementation(async (profile: string, payload: any, type?: string) => {
      if (type === NativeMessageType.AGENT_TAB_OPEN) {
        return { status: 'success', data: { tabId: tabIdFor[profile], windowId: 5 } };
      }
      if (type === NativeMessageType.AGENT_TAB_CLOSE) return { status: 'success', data: {} };
      if (payload?.name === 'workato_session_context') {
        return {
          status: 'success',
          data: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ tab_id: 5, host: 'app.workato.com', workspace_id: 1 }),
              },
            ],
          },
        };
      }
      return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };
    });
}

/** AGENT_TAB_RELEASE notices sent, with their timeout. */
function releaseNotices(sendRequest: any) {
  return sendRequest.mock.calls
    .filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_RELEASE)
    .map((c: any[]) => ({ profile: c[0], tabId: c[1].tabId, timeoutMs: c[3] }));
}

function toolCalls(sendRequest: any) {
  return sendRequest.mock.calls.filter((c: any[]) => c[2] === NativeMessageType.CALL_TOOL);
}

describe('tab leases', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    // The tables and timer are the bridge's, shared by every router: start each test clean.
    resetBridgeTabHygiene();
  });

  test('a lease routes to its profile and tab without activating it', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();

    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'centium' }));
    expect(lease).toMatchObject({ tabId: 77, profile: 'centium' });

    const result = await router.handleToolCall('chrome_get_web_content', { lease: lease.lease });
    expect(result.isError).toBeFalsy();
    const [call] = toolCalls(sendRequest);
    expect(call[0]).toBe('centium');
    // The call carries the profile's leased and held tabs for the extension to stay off.
    expect(call[1]).toEqual({
      name: 'chrome_get_web_content',
      args: { tabId: 77, background: true },
      leasedTabs: [77],
      heldTabs: [],
      readOnly: true,
    });
  });

  test('while a lease is held, a call that names no tab is refused', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', {}));

    const refused = await router.handleToolCall('chrome_read_page', {});
    expect(refused.isError).toBe(true);
    expect((refused.content[0] as any).text).toContain('StrictTabs');
    expect(toolCalls(sendRequest)).toHaveLength(0);

    // Tools that target no tab, and explicit tabIds, still go through.
    await router.handleToolCall('chrome_read_page', { tabId: 12 });
    expect(toolCalls(sendRequest)).toHaveLength(1);

    const released = parse(
      await router.handleToolCall('chrome_release_tab', { lease: lease.lease }),
    );
    expect(released.tab_closed).toBe(true);
    const closes = sendRequest.mock.calls.filter(
      (c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE,
    );
    expect(closes).toHaveLength(1);

    // No lease left: the old default behaviour is back.
    const free = await router.handleToolCall('chrome_read_page', {});
    expect(free.isError).toBeFalsy();
  });

  test('a lease and a conflicting profile or tabId are refused', async () => {
    mockExtension();
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'centium' }));

    const wrongProfile = await router.handleToolCall('chrome_read_page', {
      lease: lease.lease,
      profile: 'personal',
    });
    expect(wrongProfile.isError).toBe(true);
    const wrongTab = await router.handleToolCall('chrome_read_page', {
      lease: lease.lease,
      tabId: 1,
    });
    expect(wrongTab.isError).toBe(true);
    const unknown = await router.handleToolCall('chrome_read_page', { lease: 'Lnope' });
    expect(parse(unknown).error.code).toBe('UnknownLease');
  });

  test('the session pin is not injected into a call routed to another profile', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'personal', tabId: 5 });

    await router.handleToolCall('workato_recipe_status', { recipe_id: 1, profile: 'centium' });
    await router.handleToolCall('workato_recipe_status', { recipe_id: 1 });

    const statusCalls = toolCalls(sendRequest).filter(
      (c: any[]) => c[1].name === 'workato_recipe_status',
    );
    expect(statusCalls[0][0]).toBe('centium');
    expect(statusCalls[0][1].args.tabId).toBeUndefined();
    expect(statusCalls[1][0]).toBe('personal');
    expect(statusCalls[1][1].args.tabId).toBe(5);
  });

  test('lease is advertised on tools that take a tabId only', () => {
    const tools = withLeaseToolSchemas(TOOL_SCHEMAS);
    const props = (name: string) =>
      (tools.find((t) => t.name === name)!.inputSchema as any).properties;
    expect(props('chrome_read_page').lease).toBeDefined();
    expect(props('get_windows_and_tabs').lease).toBeUndefined();
    expect(props('chrome_lease_tab').lease).toBeUndefined();
  });

  test('adopt_tab_id leases an existing tab once, and only a tab the profile has', async () => {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['personal', 'centium']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('personal');
    const sendRequest = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: string, payload: any) => {
        if (payload?.name === 'get_windows_and_tabs') {
          const windows = [{ windowId: 9, tabs: [{ tabId: 55, url: 'https://x' }] }];
          return {
            status: 'success',
            data: { content: [{ type: 'text', text: JSON.stringify({ windows }) }] },
          };
        }
        return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };
      });
    const router = createToolRouter();

    const adopted = parse(
      await router.handleToolCall('chrome_lease_tab', { profile: 'centium', adopt_tab_id: 55 }),
    );
    expect(adopted).toMatchObject({ tabId: 55, windowId: 9, profile: 'centium', adopted: true });
    expect(
      sendRequest.mock.calls.some((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_OPEN),
    ).toBe(false);

    const again = await router.handleToolCall('chrome_lease_tab', {
      profile: 'centium',
      adopt_tab_id: 55,
    });
    expect(again.isError).toBe(true);
    expect((again.content[0] as any).text).toContain(`already leased as ${adopted.lease}`);

    const missing = await router.handleToolCall('chrome_lease_tab', {
      profile: 'centium',
      adopt_tab_id: 56,
    });
    expect(missing.isError).toBe(true);
    expect(JSON.parse((missing.content[0] as any).text).error.message).toContain(
      'tab 56 is not open in profile "centium"',
    );
  });

  test('a tab leased in one session is off limits to another session', async () => {
    const sendRequest = mockExtension();
    const holder = createToolRouter();
    const other = createToolRouter();
    const lease = parse(await holder.handleToolCall('chrome_lease_tab', { profile: 'centium' }));

    // The other session sees the tab to stay away from, never the token.
    const listed = parse(await other.handleToolCall('chrome_list_profiles', {}));
    expect(listed.leases).toHaveLength(1);
    expect(listed.leases[0]).toMatchObject({ other_session: true, profile: 'centium', tabId: 77 });
    expect(listed.leases[0].lease).toBeUndefined();
    expect(parse(await holder.handleToolCall('chrome_list_profiles', {})).leases[0].lease).toBe(
      lease.lease,
    );

    // Naming the tab without its lease is refused, and nothing is sent.
    const sentBefore = toolCalls(sendRequest).length;
    const refused = await other.handleToolCall('chrome_get_web_content', {
      profile: 'centium',
      tabId: 77,
    });
    expect(refused.isError).toBe(true);
    expect(parse(refused).error.code).toBe('TabLeased');
    const pinned = await other.handleToolCall('chrome_switch_profile', {
      profile: 'centium',
      tabId: 77,
    });
    expect(parse(pinned).error.code).toBe('TabLeased');
    const adopted = await other.handleToolCall('chrome_lease_tab', {
      profile: 'centium',
      adopt_tab_id: 77,
    });
    expect(parse(adopted).error.code).toBe('TabLeased');
    const closed = await other.handleToolCall('chrome_close_tabs', {
      profile: 'centium',
      tabIds: [77],
    });
    expect(closed.isError).toBe(true);
    expect(toolCalls(sendRequest).length).toBe(sentBefore);

    // The other session holds no lease, so it is not in strict mode: a call
    // that names no tab goes out, with the leased tabs for the extension to skip.
    const free = await other.handleToolCall('chrome_get_web_content', { profile: 'centium' });
    expect(free.isError).toBeFalsy();
    const sent = toolCalls(sendRequest).at(-1);
    expect(sent[1].leasedTabs).toEqual([77]);
    expect(sent[1].args.tabId).toBeUndefined();
    // A profile with no leased tab gets no list at all.
    await other.handleToolCall('chrome_get_web_content', { profile: 'personal' });
    expect(toolCalls(sendRequest).at(-1)[1].leasedTabs).toBeUndefined();

    // The token is the capability: whoever passes it uses the tab.
    const viaToken = await other.handleToolCall('chrome_get_web_content', { lease: lease.lease });
    expect(viaToken.isError).toBeFalsy();
    expect(toolCalls(sendRequest).at(-1)[1].args.tabId).toBe(77);
  });

  test('a watch cannot name a tab another session leased', async () => {
    mockExtension();
    const holder = createToolRouter();
    const other = createToolRouter();
    await holder.handleToolCall('chrome_lease_tab', { profile: 'centium' });

    const refused = await other.handleToolCall('chrome_watch_start', {
      profile: 'centium',
      tabIds: [77],
      script: 'return 1',
    });
    expect(refused.isError).toBe(true);
    expect(parse(refused).error.code).toBe('TabLeased');
  });

  test('the calls the bridge makes on its own carry the leased tabs too', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    await router.handleToolCall('chrome_lease_tab', { profile: 'centium' });
    // adopt_tab_id lists the profile's tabs first: that call must not read as "no leases".
    await router.handleToolCall('chrome_lease_tab', { profile: 'centium', adopt_tab_id: 55 });
    const listing = toolCalls(sendRequest).find(
      (c: any[]) => c[1]?.name === 'get_windows_and_tabs',
    );
    expect(listing[1].leasedTabs).toEqual([77]);
  });

  test('a session pin does not satisfy strict mode while leases are held', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'personal', tabId: 5 });
    parse(await router.handleToolCall('chrome_lease_tab', { profile: 'personal' }));

    const refused = await router.handleToolCall('workato_recipe_status', { recipe_id: 1 });
    expect(refused.isError).toBe(true);
    expect((refused.content[0] as any).text).toContain('StrictTabs');
    expect(
      toolCalls(sendRequest).filter((c: any[]) => c[1].name === 'workato_recipe_status'),
    ).toHaveLength(0);
  });

  test('releasing an adopted tab keeps it open unless keep_tab:false', async () => {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['personal', 'centium']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('personal');
    const sendRequest = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: string, payload: any, type?: string) => {
        if (payload?.name === 'get_windows_and_tabs') {
          const windows = [{ windowId: 9, tabs: [{ tabId: 55 }, { tabId: 56 }] }];
          return {
            status: 'success',
            data: { content: [{ type: 'text', text: JSON.stringify({ windows }) }] },
          };
        }
        if (type === NativeMessageType.AGENT_TAB_CLOSE) return { status: 'success', data: {} };
        return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };
      });
    const router = createToolRouter();
    const closes = () =>
      sendRequest.mock.calls.filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE);

    const a = parse(await router.handleToolCall('chrome_lease_tab', { adopt_tab_id: 55 }));
    expect(a.note).toContain('leaves it open');
    const releasedA = parse(await router.handleToolCall('chrome_release_tab', { lease: a.lease }));
    expect(releasedA.tab_closed).toBe(false);
    expect(closes()).toHaveLength(0);

    const b = parse(await router.handleToolCall('chrome_lease_tab', { adopt_tab_id: 56 }));
    const releasedB = parse(
      await router.handleToolCall('chrome_release_tab', { lease: b.lease, keep_tab: false }),
    );
    expect(releasedB.tab_closed).toBe(true);
    expect(closes()).toHaveLength(1);
  });

  test('a lease released with keep_tab:true hands its tab to the person before the call answers', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'centium' }));

    const released = parse(
      await router.handleToolCall('chrome_release_tab', { lease: lease.lease, keep_tab: true }),
    );

    expect(released).toMatchObject({ released: lease.lease, tabId: 77, tab_closed: false });
    expect(releaseNotices(sendRequest)).toEqual([
      { profile: 'centium', tabId: 77, timeoutMs: RELEASE_NOTICE_TIMEOUT_MS },
    ]);
    expect(
      sendRequest.mock.calls.filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE),
    ).toHaveLength(0);
  });

  test('a release that closes the tab, or an adopted tab, is handled the same way', async () => {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['personal', 'centium']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('personal');
    const sendRequest = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: string, payload: any, type?: string) => {
        if (payload?.name === 'get_windows_and_tabs') {
          const windows = [{ windowId: 9, tabs: [{ tabId: 55 }] }];
          return {
            status: 'success',
            data: { content: [{ type: 'text', text: JSON.stringify({ windows }) }] },
          };
        }
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          return { status: 'success', data: { tabId: 88, windowId: 5 } };
        }
        if (type === NativeMessageType.AGENT_TAB_RELEASE) {
          return { status: 'success', data: { released: true, gone: false, disarmed_frames: 1 } };
        }
        return { status: 'success', data: {} };
      });
    const router = createToolRouter();

    // Closed: no notice, the close takes the tab away.
    const own = parse(await router.handleToolCall('chrome_lease_tab', {}));
    await router.handleToolCall('chrome_release_tab', { lease: own.lease });
    expect(releaseNotices(sendRequest)).toEqual([]);

    // Adopted: kept open by default, so handed back.
    const adopted = parse(await router.handleToolCall('chrome_lease_tab', { adopt_tab_id: 55 }));
    await router.handleToolCall('chrome_release_tab', { lease: adopted.lease });
    expect(releaseNotices(sendRequest)).toEqual([
      { profile: 'personal', tabId: 55, timeoutMs: RELEASE_NOTICE_TIMEOUT_MS },
    ]);
  });

  test.each([
    ['answers "unknown request type"', 'unknown'],
    ['never answers', 'timeout'],
  ])('an older extension that %s does not break chrome_release_tab', async (_why, mode) => {
    const sendRequest = mockExtension();
    const base = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation(async (profile: string, payload: any, type?: string) => {
      if (type === NativeMessageType.AGENT_TAB_RELEASE) {
        if (mode === 'timeout') throw new Error('Request timed out after 3000ms');
        return { status: 'error', error: `unknown request type ${type}` };
      }
      return base(profile, payload, type);
    });
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'personal' }));

    const result = await router.handleToolCall('chrome_release_tab', {
      lease: lease.lease,
      keep_tab: true,
    });

    expect(result.isError).toBeFalsy();
    expect(parse(result)).toMatchObject({ released: lease.lease, tab_closed: false });
    expect(releaseNotices(sendRequest)).toHaveLength(1);
    // The lease is gone either way.
    const listed = parse(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.leases ?? []).toEqual([]);
  });

  test('chrome_close_tabs never closes a tab leased in this session', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'personal' }));

    const byId = await router.handleToolCall('chrome_close_tabs', { tabIds: [lease.tabId] });
    expect(byId.isError).toBe(true);
    expect((byId.content[0] as any).text).toContain('chrome_release_tab');

    const byUrl = await router.handleToolCall('chrome_close_tabs', { url: 'https://example.com' });
    expect(byUrl.isError).toBe(true);
    expect(
      toolCalls(sendRequest).filter((c: any[]) => c[1].name === 'chrome_close_tabs'),
    ).toHaveLength(0);
  });

  test('a cancelled chrome_lease_tab keeps no lease and closes its tab', async () => {
    const sendRequest = mockExtension();
    const router = createToolRouter();
    const controller = new AbortController();
    controller.abort();

    await router.handleToolCall('chrome_lease_tab', { profile: 'personal' }, controller.signal);
    // The handler keeps running after the cancelled reply; let it finish.
    await new Promise((resolve) => setTimeout(resolve, 10));
    // No lease, so no strict mode: a tabless call goes through.
    const listed = parse(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.leases).toEqual([]);
    expect(
      sendRequest.mock.calls.some((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE),
    ).toBe(true);
  });

  test('a cancelled call stops waiting', async () => {
    const controller = new AbortController();
    const never = new Promise<any>(() => {});
    const pending = raceAbort(never, controller.signal);
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain('cancelled by the MCP client');
  });
});

describe('tab hygiene', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    resetBridgeTabHygiene();
  });

  function mockHygieneExtension(opts?: {
    tabInfo?: (profile: string, tabId: number) => any;
    navigateResult?: (args: any) => any;
    actionResult?: (name: string, args: any) => any;
  }) {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['personal', 'work']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('personal');
    let nextLeaseTab = 100;
    return jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (profile: string, payload: any, type?: string) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          return { status: 'success', data: { tabId: nextLeaseTab++, windowId: 5 } };
        }
        if (type === NativeMessageType.AGENT_TAB_INFO) {
          return {
            status: 'success',
            data: opts?.tabInfo
              ? opts.tabInfo(profile, payload.tabId)
              : { exists: true, tabId: payload.tabId, active: false, window_focused: false },
          };
        }
        if (type === NativeMessageType.AGENT_TAB_CLOSE) {
          return { status: 'success', data: { closed: true, gone: true } };
        }
        if (payload?.name === 'get_windows_and_tabs') {
          return {
            status: 'success',
            data: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    windows: [
                      {
                        windowId: 1,
                        tabs: [{ tabId: 201 }, { tabId: 202 }, { tabId: 301 }],
                      },
                    ],
                  }),
                },
              ],
            },
          };
        }
        if (payload?.name === 'chrome_navigate' && opts?.navigateResult) {
          return { status: 'success', data: opts.navigateResult(payload.args) };
        }
        if (opts?.actionResult) {
          return { status: 'success', data: opts.actionResult(payload?.name, payload?.args) };
        }
        return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };
      });
  }

  const closedTargets = (sendRequest: any) =>
    sendRequest.mock.calls
      .filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE)
      .map((c: any[]) => ({ profile: c[0], tabId: c[1].tabId }));

  test('tracks structured opened_tab_ids, strips side field, and ignores prose/new_tabs injection', async () => {
    const sendRequest = mockHygieneExtension({
      navigateResult: (args) => {
        if (args.url === 'https://new-tab.example') {
          return {
            opened_tab_ids: [201],
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  tabId: 201,
                  windowId: 1,
                  opened_new_tab: true,
                }),
              },
            ],
          };
        }
        if (args.url === 'https://new-win.example') {
          return {
            opened_tab_ids: [202],
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  windowId: 9,
                  tabId: 202,
                  opened_new_tab: true,
                  tabs: [{ tabId: 202, url: 'https://new-win.example' }],
                }),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                tabId: 99,
                windowId: 1,
                message: 'Activated existing tab',
              }),
            },
          ],
        };
      },
      actionResult: (name, args) => {
        if (name === 'chrome_click_element') {
          return {
            opened_tab_ids: [301],
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: true,
                  page: {
                    url: 'https://a.example',
                    title: 'A',
                    navigated: false,
                    new_tabs: [{ tabId: 301, url: 'https://popup.example' }],
                    settled_ms: 10,
                  },
                }),
              },
            ],
          };
        }
        if (name === 'chrome_snapshot_click' && args.uid === 2) {
          // Malicious page title/URL prose without structured opened_tab_ids must not track tab 123.
          return {
            content: [
              {
                type: 'text',
                text:
                  'Clicked uid=2\n' +
                  'page: https://x.test/a; opened tabs: 123 https://x.test/b, 456 (lease one with chrome_lease_tab adopt_tab_id)',
              },
            ],
          };
        }
        if (name === 'chrome_snapshot_click') {
          return {
            opened_tab_ids: [302],
            content: [
              {
                type: 'text',
                text:
                  'Clicked uid=1\n' +
                  'page: https://a.example; opened tabs: 302 https://popup2.example (tabs this session opened close after 30 min idle unless leased with chrome_lease_tab adopt_tab_id; pinned tabs and tabs matching the profile keep list are never closed)',
              },
            ],
          };
        }
        if (name === 'chrome_read_page' && args.tabId === 500) {
          // Top-level JSON new_tabs without opened_tab_ids side field is ignored.
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ new_tabs: [{ tabId: 777, url: 'https://spoof.example' }] }),
              },
            ],
          };
        }
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    const router = createToolRouter();

    // Existing tab reuse, prose spoofing, and top-level new_tabs without opened_tab_ids are never tracked.
    await router.handleToolCall('chrome_navigate', { url: 'https://existing.example' });
    await router.handleToolCall('chrome_snapshot_click', { tabId: 1, uid: 2 });
    await router.handleToolCall('chrome_read_page', { tabId: 500 });
    expect(bridgeTrackedTabs.size).toBe(0);

    // Structured opened_tab_ids is tracked and stripped from the tool result.
    const navRes = await router.handleToolCall('chrome_navigate', {
      url: 'https://new-tab.example',
    });
    expect((navRes as any).opened_tab_ids).toBeUndefined();
    expect(parse(navRes).opened_tab_ids).toBeUndefined();

    await router.handleToolCall('chrome_navigate', {
      url: 'https://new-win.example',
      newWindow: true,
    });
    await router.handleToolCall('chrome_click_element', { tabId: 1, selector: '#x' });
    await router.handleToolCall('chrome_snapshot_click', { tabId: 1, uid: 1 });

    const listed = parse(await router.handleToolCall('chrome_list_profiles', {}));
    expect(
      listed.opened_tabs.map((t: any) => t.tabId).sort((a: number, b: number) => a - b),
    ).toEqual([201, 202, 301, 302]);

    // Strict targeting is NOT triggered by tracked tabs.
    const tabless = await router.handleToolCall('chrome_read_page', {});
    expect(tabless.isError).toBeFalsy();
    expect(
      sendRequest.mock.calls.some(
        (c: any[]) => c[2] === NativeMessageType.CALL_TOOL && c[1]?.name === 'chrome_read_page',
      ),
    ).toBe(true);

    // chrome_lease_tab also surfaces opened_tabs for this session.
    const leased = parse(await router.handleToolCall('chrome_lease_tab', {}));
    expect(leased.opened_tabs.map((t: any) => t.tabId)).toContain(201);
  });

  test('targeting a tracked tab refreshes last_used and delays idle close', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(1_000_000);
    setProfileIdleMinutes('work', 5);
    const sendRequest = mockHygieneExtension({
      navigateResult: () => ({
        opened_tab_ids: [201],
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: true, tabId: 201, windowId: 1, opened_new_tab: true }),
          },
        ],
      }),
    });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', {
      profile: 'work',
      url: 'https://new.example',
    });

    // Use at 4 minutes: refreshes last_used to t + 4m, so expiry moves to t + 9m.
    await jest.advanceTimersByTimeAsync(4 * 60_000);
    await router.handleToolCall('chrome_read_page', { profile: 'work', tabId: 201 });

    await jest.advanceTimersByTimeAsync(2 * 60_000); // t + 6m (past original 5m)
    expect(closedTargets(sendRequest)).toEqual([]);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);

    await jest.advanceTimersByTimeAsync(3 * 60_000); // t + 9m (5m since last use)
    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: 201 }]);
    expect(bridgeTrackedTabs.size).toBe(0);
    expect(hasActiveSweepTimer()).toBe(false);
  });

  test('tabless calls refresh reported tab or all session tracked tabs in that profile', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(1_500_000);
    setProfileIdleMinutes('work', 5);
    let nextNavTab = 201;
    const sendRequest = mockHygieneExtension({
      navigateResult: () => {
        const tabId = nextNavTab++;
        return {
          opened_tab_ids: [tabId],
          content: [
            {
              type: 'text',
              text: JSON.stringify({ success: true, tabId, windowId: 1, opened_new_tab: true }),
            },
          ],
        };
      },
      actionResult: (name) => {
        if (name === 'chrome_get_web_content') {
          return {
            content: [
              { type: 'text', text: '{"title":"Work"}' },
              { type: 'text', text: '{"context":{"tab_id":201}}' },
            ],
          };
        }
        return { content: [{ type: 'text', text: 'plain page text' }] };
      },
    });

    const sessionA = createToolRouter();
    const sessionB = createToolRouter();
    await sessionA.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://a1.test' }); // 201
    await sessionA.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://a2.test' }); // 202
    await sessionB.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://b1.test' }); // 203

    // At 3m, a tabless call that reports context tab_id=201 refreshes ONLY 201.
    await jest.advanceTimersByTimeAsync(3 * 60_000);
    await sessionA.handleToolCall('chrome_get_web_content', { profile: 'work' });

    // At 4m, a tabless call with no reported tab refreshes sessionA's 201 & 202, not sessionB's 203.
    await jest.advanceTimersByTimeAsync(1 * 60_000);
    await sessionA.handleToolCall('chrome_read_page', { profile: 'work' });

    // At 5m, only sessionB's 203 expires; 201 and 202 stay open until 9m.
    await jest.advanceTimersByTimeAsync(1 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: 203 }]);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);
    expect(bridgeTrackedTabs.has('work', 202)).toBe(true);

    await jest.advanceTimersByTimeAsync(4 * 60_000);
    expect(closedTargets(sendRequest)).toHaveLength(3);
  });

  test('idle close honours per-profile timeout and Off disables closing while forgetting dead sessions', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(2_000_000);
    setProfileIdleMinutes('work', 5);
    // personal stays at default 30 min.
    const sendRequest = mockHygieneExtension({
      navigateResult: (args) => ({
        opened_tab_ids: [args.url.includes('work') ? 201 : 202],
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              tabId: args.url.includes('work') ? 201 : 202,
              windowId: 1,
              opened_new_tab: true,
            }),
          },
        ],
      }),
    });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', {
      profile: 'work',
      url: 'https://work.example',
    });
    await router.handleToolCall('chrome_navigate', {
      profile: 'personal',
      url: 'https://personal.example',
    });

    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: 201 }]);
    expect(bridgeTrackedTabs.has('personal', 202)).toBe(true);

    await jest.advanceTimersByTimeAsync(25 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([
      { profile: 'work', tabId: 201 },
      { profile: 'personal', tabId: 202 },
    ]);

    // Off (0 or null): never closes tabs on its own, but session close forgets entries after grace.
    setProfileIdleMinutes('work', 0);
    expect(getProfileIdleMinutes('work')).toBeNull();
    await router.handleToolCall('chrome_navigate', {
      profile: 'work',
      url: 'https://work.example',
    });
    const workLease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }));
    expect(workLease.note).toContain('idle auto-close is off for this profile');

    // While session is open under Off, even 60 min idle keeps entries and closes nothing.
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(bridgeLeases.get(workLease.lease)).toBeDefined();
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);
    expect(closedTargets(sendRequest)).toHaveLength(2);
    expect(releaseNotices(sendRequest)).toEqual([]);

    // When session closes under Off, grace forgets entries without closing tabs so other sessions are unblocked.
    router.close();
    await jest.advanceTimersByTimeAsync(SESSION_CLOSE_GRACE_MS);
    expect(closedTargets(sendRequest)).toHaveLength(2);
    expect(bridgeLeases.get(workLease.lease)).toBeUndefined();
    expect(bridgeTrackedTabs.has('work', 201)).toBe(false);
    expect(hasActiveSweepTimer()).toBe(false);
    // The forgotten lease's tab stays open, so it goes back to the person.
    expect(releaseNotices(sendRequest)).toEqual([
      { profile: 'work', tabId: workLease.tabId, timeoutMs: RELEASE_NOTICE_TIMEOUT_MS },
    ]);

    const nextSession = createToolRouter();
    const unblocked = await nextSession.handleToolCall('chrome_read_page', {
      profile: 'work',
      tabId: workLease.tabId,
    });
    expect(unblocked.isError).toBeFalsy();
  });

  test('changing profile idle setting refreshes last_used so tabs do not burst close', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(2_500_000);
    setProfileIdleMinutes('work', null);
    const sendRequest = mockHygieneExtension({
      navigateResult: () => ({
        opened_tab_ids: [201],
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: true, tabId: 201, windowId: 1, opened_new_tab: true }),
          },
        ],
      }),
    });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://work.test' });

    // Sit idle for 20 min while Off, then switch to 5 min: last_used resets to now, no immediate close.
    await jest.advanceTimersByTimeAsync(20 * 60_000);
    setProfileIdleMinutes('work', 5);
    await jest.advanceTimersByTimeAsync(4 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([]);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);

    await jest.advanceTimersByTimeAsync(1 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: 201 }]);
  });

  test('skips and re-queues active focused tab, forgets gone tab, closes unfocused tab', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(3_000_000);
    setProfileIdleMinutes('work', 5);
    let focused201 = true;
    const sendRequest = mockHygieneExtension({
      tabInfo: (_profile, tabId) => {
        if (tabId === 201) return { exists: true, tabId, active: true, window_focused: focused201 };
        if (tabId === 202) return { exists: false, tabId };
        return { exists: true, tabId, active: true, window_focused: false };
      },
      navigateResult: (args) => ({
        opened_tab_ids: [args.url.includes('1') ? 201 : args.url.includes('2') ? 202 : 301],
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              tabId: args.url.includes('1') ? 201 : args.url.includes('2') ? 202 : 301,
              windowId: 1,
              opened_new_tab: true,
            }),
          },
        ],
      }),
    });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://1.example' });
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://2.example' });
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://3.example' });

    await jest.advanceTimersByTimeAsync(5 * 60_000);
    // 301 (unfocused) closes, 202 (gone) is forgotten, 201 (active+focused) is re-queued with fresh last_used.
    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: 301 }]);
    expect(bridgeTrackedTabs.has('work', 202)).toBe(false);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);

    // Once unfocused, the re-queued tab closes after another 5 min idle.
    focused201 = false;
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([
      { profile: 'work', tabId: 301 },
      { profile: 'work', tabId: 201 },
    ]);
    expect(bridgeTrackedTabs.size).toBe(0);
  });

  test('old extension without window_focused keeps tracked tabs while closing non-adopted leases', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(3_200_000);
    setProfileIdleMinutes('work', 5);
    const sendRequest = mockHygieneExtension({
      tabInfo: (_profile, tabId) => ({ exists: true, tabId, url: 'https://old-ext.test' }),
      navigateResult: () => ({
        opened_tab_ids: [201],
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: true, tabId: 201, windowId: 1, opened_new_tab: true }),
          },
        ],
      }),
    });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://1.example' });
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }));

    await jest.advanceTimersByTimeAsync(5 * 60_000);
    // Lease closes, tracked tab stays open and remains tracked (re-queued).
    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: lease.tabId }]);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);
  });

  test('re-queues entries on disconnected profile or AGENT_TAB_INFO error', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(3_400_000);
    setProfileIdleMinutes('work', 5);
    let failInfo = true;
    const sendRequest = mockHygieneExtension({
      navigateResult: () => ({
        opened_tab_ids: [201],
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: true, tabId: 201, windowId: 1, opened_new_tab: true }),
          },
        ],
      }),
    });
    const baseImpl = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation(async (profile: string, payload: any, type?: string) => {
      if (type === NativeMessageType.AGENT_TAB_INFO && failInfo) {
        throw new Error('timed out');
      }
      return baseImpl(profile, payload, type);
    });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://1.example' });

    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([]);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);

    // Also verify disconnected profile keeps the entry until connected again.
    failInfo = false;
    (profileRegistry.getConnectedProfiles as jest.Mock).mockReturnValue(['personal']);
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([]);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);

    (profileRegistry.getConnectedProfiles as jest.Mock).mockReturnValue(['personal', 'work']);
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: 201 }]);
  });

  test('forgets entry and keeps tab when user visited tab after last_used + 60s', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const start = 3_600_000;
    jest.setSystemTime(start);
    setProfileIdleMinutes('work', 5);
    const sendRequest = mockHygieneExtension({
      tabInfo: (_profile, tabId) => ({
        exists: true,
        tabId,
        active: false,
        window_focused: false,
        last_accessed: tabId === 201 ? start + USER_VISIT_SLOP_MS + 1 : start + USER_VISIT_SLOP_MS,
      }),
      navigateResult: (args) => ({
        opened_tab_ids: [args.url.includes('visited') ? 201 : 202],
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              tabId: args.url.includes('visited') ? 201 : 202,
              windowId: 1,
              opened_new_tab: true,
            }),
          },
        ],
      }),
    });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', {
      profile: 'work',
      url: 'https://visited.example',
    });
    await router.handleToolCall('chrome_navigate', {
      profile: 'work',
      url: 'https://untouched.example',
    });

    await jest.advanceTimersByTimeAsync(5 * 60_000);
    // 201 was visited by user -> forgotten, not closed; 202 closes.
    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: 202 }]);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(false);
    expect(hasActiveSweepTimer()).toBe(false);
  });

  test('a lease the sweep ends with its tab open goes back to the person; a closed one does not', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const start = 3_700_000;
    jest.setSystemTime(start);
    setProfileIdleMinutes('work', 5);
    const sendRequest = mockHygieneExtension({
      tabInfo: (_profile, tabId) => ({
        exists: true,
        tabId,
        active: false,
        window_focused: false,
        // 100: the user visited it after the agent's last use.
        ...(tabId === 100 ? { last_accessed: start + USER_VISIT_SLOP_MS + 1 } : {}),
      }),
    });
    const router = createToolRouter();
    const visited = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }));
    const idle = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }));
    const adopted = parse(
      await router.handleToolCall('chrome_lease_tab', { profile: 'work', adopt_tab_id: 201 }),
    );
    expect([visited.tabId, idle.tabId, adopted.tabId]).toEqual([100, 101, 201]);

    await jest.advanceTimersByTimeAsync(5 * 60_000 + 1_000);

    expect(closedTargets(sendRequest)).toEqual([{ profile: 'work', tabId: 101 }]);
    const notices = releaseNotices(sendRequest)
      .map((n: any) => n.tabId)
      .sort();
    expect(notices).toEqual([100, 201]);
  });

  test('a lease the sweep could not close because its page kept the tab open goes back to the person', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(3_750_000);
    setProfileIdleMinutes('work', 5);
    const sendRequest = mockHygieneExtension();
    const base = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation(async (profile: string, payload: any, type?: string) =>
      type === NativeMessageType.AGENT_TAB_CLOSE
        ? { status: 'success', data: { closed: true, gone: false } }
        : base(profile, payload, type),
    );
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }));
    expect(lease.tabId).toBe(100);

    await jest.advanceTimersByTimeAsync(5 * 60_000 + 1_000);

    expect(releaseNotices(sendRequest).map((n: any) => n.tabId)).toEqual([100]);
    expect(bridgeLeases.size).toBe(0);
  });

  test('a tracked tab the sweep forgets because the user visited it goes back to the person', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const start = 3_800_000;
    jest.setSystemTime(start);
    setProfileIdleMinutes('work', 5);
    const sendRequest = mockHygieneExtension({
      tabInfo: (_profile, tabId) => ({
        exists: true,
        tabId,
        active: false,
        window_focused: false,
        last_accessed: start + USER_VISIT_SLOP_MS + 1,
      }),
      navigateResult: () => ({
        opened_tab_ids: [201],
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: true, tabId: 201, windowId: 1, opened_new_tab: true }),
          },
        ],
      }),
    });
    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://1.example' });

    await jest.advanceTimersByTimeAsync(5 * 60_000 + 1_000);

    expect(closedTargets(sendRequest)).toEqual([]);
    expect(releaseNotices(sendRequest).map((n: any) => n.tabId)).toEqual([201]);
  });

  test('adopt_tab_id moves a tracked tab out of tracking and never auto-closes it', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(4_000_000);
    setProfileIdleMinutes('work', 5);
    const sendRequest = mockHygieneExtension({
      navigateResult: () => ({
        opened_tab_ids: [201],
        content: [
          {
            type: 'text',
            text: JSON.stringify({ success: true, tabId: 201, windowId: 1, opened_new_tab: true }),
          },
        ],
      }),
    });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://1.example' });
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);

    const adopted = parse(
      await router.handleToolCall('chrome_lease_tab', { profile: 'work', adopt_tab_id: 201 }),
    );
    expect(adopted.adopted).toBe(true);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(false);

    const listed = parse(await router.handleToolCall('chrome_list_profiles', {}));
    expect(listed.opened_tabs).toEqual([]);
    expect(listed.leases).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(closedTargets(sendRequest)).toEqual([]);
  });

  test('session close closes leases and tracked tabs after grace unless reused during grace', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(5_000_000);
    const sendRequest = mockHygieneExtension({
      navigateResult: (args) => {
        const tabId = args.url.includes('keep') ? 202 : 201;
        return {
          opened_tab_ids: [tabId],
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                tabId,
                windowId: 1,
                opened_new_tab: true,
              }),
            },
          ],
        };
      },
    });

    // Exercise real MCP server.onclose wiring through InMemoryTransport.
    const server = createMcpServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'hygiene-test', version: '0.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    await client.callTool({
      name: 'chrome_navigate',
      arguments: { profile: 'work', url: 'https://tracked.example' },
    });
    await client.callTool({
      name: 'chrome_navigate',
      arguments: { profile: 'work', url: 'https://tracked-keep.example' },
    });
    const lease1 = parse(
      (await client.callTool({ name: 'chrome_lease_tab', arguments: { profile: 'work' } })) as any,
    );
    const lease2 = parse(
      (await client.callTool({ name: 'chrome_lease_tab', arguments: { profile: 'work' } })) as any,
    );
    await client.callTool({
      name: 'chrome_lease_tab',
      arguments: { profile: 'work', adopt_tab_id: 301 },
    });

    await client.close();

    // During the 2-minute grace, nothing is closed yet.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(closedTargets(sendRequest)).toEqual([]);

    // Reconnected client passes lease2 token and targets tracked tab 202 during grace:
    // both leave grace and stay alive.
    const reconnected = createToolRouter();
    await reconnected.handleToolCall('chrome_read_page', { lease: lease2.lease });
    await reconnected.handleToolCall('chrome_read_page', { profile: 'work', tabId: 202 });

    // Advance past the original 2-minute grace: lease1 and tracked tab 201 close;
    // adopted 301 is forgotten without closing; reclaimed lease2 and tab 202 stay alive.
    await jest.advanceTimersByTimeAsync(SESSION_CLOSE_GRACE_MS);
    expect(closedTargets(sendRequest)).toEqual([
      { profile: 'work', tabId: lease1.tabId },
      { profile: 'work', tabId: 201 },
    ]);
    const listed = parse(await reconnected.handleToolCall('chrome_list_profiles', {}));
    expect(listed.leases.map((l: any) => l.tabId)).toEqual([lease2.tabId]);
    expect(listed.opened_tabs.map((t: any) => t.tabId)).toEqual([202]);
  });

  test('in-flight lease or navigate that finishes after router.close() still receives grace', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(5_500_000);
    const sendRequest = mockHygieneExtension();
    let resolveNav!: (v: any) => void;
    let resolveLease!: (v: any) => void;
    const baseImpl = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation((profile: string, payload: any, type?: string) => {
      if (type === NativeMessageType.AGENT_TAB_OPEN) {
        return new Promise((r) => (resolveLease = r));
      }
      if (payload?.name === 'chrome_navigate') {
        return new Promise((r) => (resolveNav = r));
      }
      return baseImpl(profile, payload, type);
    });

    const router = createToolRouter();
    const navCall = router.handleToolCall('chrome_navigate', {
      profile: 'work',
      url: 'https://slow.test',
    });
    const leaseCall = router.handleToolCall('chrome_lease_tab', { profile: 'work' });

    // Wait a tick so both extension requests are in flight, then close the session.
    await Promise.resolve();
    router.close();

    resolveNav({
      status: 'success',
      data: {
        opened_tab_ids: [205],
        content: [{ type: 'text', text: JSON.stringify({ success: true, tabId: 205 }) }],
      },
    });
    resolveLease({ status: 'success', data: { tabId: 105, windowId: 5 } });
    await Promise.all([navCall, leaseCall]);

    expect(closedTargets(sendRequest)).toEqual([]);
    await jest.advanceTimersByTimeAsync(SESSION_CLOSE_GRACE_MS);
    expect(closedTargets(sendRequest)).toEqual([
      { profile: 'work', tabId: 105 },
      { profile: 'work', tabId: 205 },
    ]);
  });

  test('a release that closes its tab over a "Leave site?" prompt says so', async () => {
    const sendRequest = mockExtension();
    const base = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation(async (profile: string, payload: any, type?: string) =>
      type === NativeMessageType.AGENT_TAB_CLOSE
        ? { status: 'success', data: { closed: true, gone: true, beforeunload_accepted: true } }
        : base(profile, payload, type),
    );
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'centium' }));

    const released = parse(
      await router.handleToolCall('chrome_release_tab', { lease: lease.lease }),
    );
    expect(released).toMatchObject({ tab_closed: true, beforeunload_accepted: true });
  });

  test('a release of a tab a person took leaves it open, says so and hands it over', async () => {
    const sendRequest = mockExtension();
    const base = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation(async (profile: string, payload: any, type?: string) =>
      type === NativeMessageType.AGENT_TAB_CLOSE
        ? { status: 'success', data: { closed: false, gone: false, skipped: 'kept' } }
        : base(profile, payload, type),
    );
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'centium' }));

    const released = parse(
      await router.handleToolCall('chrome_release_tab', { lease: lease.lease }),
    );
    expect(released).toMatchObject({ tab_closed: false });
    expect(released.close_error).toMatch(/a person took this tab/);
    expect(releaseNotices(sendRequest)).toEqual([
      { profile: 'centium', tabId: 77, timeoutMs: RELEASE_NOTICE_TIMEOUT_MS },
    ]);
  });

  test('a release whose page keeps its tab open hands the tab to the person', async () => {
    const sendRequest = mockExtension();
    const base = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation(async (profile: string, payload: any, type?: string) =>
      type === NativeMessageType.AGENT_TAB_CLOSE
        ? { status: 'success', data: { closed: true, gone: false } }
        : base(profile, payload, type),
    );
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'centium' }));

    const released = parse(
      await router.handleToolCall('chrome_release_tab', { lease: lease.lease }),
    );
    expect(released).toMatchObject({ tab_closed: false });
    expect(released.close_error).toMatch(/still open/);
    expect(releaseNotices(sendRequest)).toEqual([
      { profile: 'centium', tabId: 77, timeoutMs: RELEASE_NOTICE_TIMEOUT_MS },
    ]);
  });

  test('a release whose close fails hands the tab that stayed open to the person', async () => {
    const sendRequest = mockExtension();
    const base = sendRequest.getMockImplementation()!;
    sendRequest.mockImplementation(async (profile: string, payload: any, type?: string) =>
      type === NativeMessageType.AGENT_TAB_CLOSE
        ? { status: 'error', error: 'the extension refused' }
        : base(profile, payload, type),
    );
    const router = createToolRouter();
    const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'centium' }));

    const released = parse(
      await router.handleToolCall('chrome_release_tab', { lease: lease.lease }),
    );
    expect(released).toMatchObject({ tab_closed: false, close_error: 'the extension refused' });
    expect(releaseNotices(sendRequest)).toEqual([
      { profile: 'centium', tabId: 77, timeoutMs: RELEASE_NOTICE_TIMEOUT_MS },
    ]);
  });

  describe('a profile that is away when its tab is handed back', () => {
    class HygieneSocket extends EventEmitter {
      sent: any[] = [];
      send(text: string) {
        this.sent.push(JSON.parse(text));
      }
      close() {
        this.emit('close');
      }
      hygiene(requestId: string, runId: string) {
        this.emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: NativeMessageType.TAB_HYGIENE_SET,
              requestId,
              payload: { idle_close_minutes: 30, browser_run_id: runId },
            }),
          ),
        );
      }
    }
    const tick = () => new Promise((r) => setImmediate(r));

    test('the answer to its settings push names this bridge run', async () => {
      const registry = new ProfileRegistry();
      installTabHygieneSync({ registry });
      const socket = new HygieneSocket();
      registry.register('work', socket);
      socket.hygiene('r1', 'run-1');
      await tick();
      expect(JSON.stringify(socket.sent)).toContain(`"bridge_run_id":"${BRIDGE_RUN_ID}"`);
    });

    test('gets the release when it reconnects in the same Chrome run, not after a Chrome restart', async () => {
      const registry = new ProfileRegistry();
      installTabHygieneSync({ registry });
      const socket = new HygieneSocket();
      registry.register('work', socket);
      socket.hygiene('r1', 'run-1');
      await tick();

      const connected = jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue([]);
      const sendRequest = jest
        .spyOn(profileRegistry, 'sendRequest')
        .mockResolvedValue({ status: 'success', data: { released: true } } as any);
      await expect(releaseTabToPerson('work', 301)).resolves.toBe(false);
      expect(pendingReleasesFor('work')).toEqual([301]);
      expect(releaseNotices(sendRequest)).toEqual([]);

      connected.mockReturnValue(['work']);
      socket.hygiene('r2', 'run-1');
      await tick();
      expect(releaseNotices(sendRequest)).toEqual([
        { profile: 'work', tabId: 301, timeoutMs: RELEASE_NOTICE_TIMEOUT_MS },
      ]);
      expect(pendingReleasesFor('work')).toEqual([]);

      // Chrome restarted while the profile was away: that id now names another tab.
      connected.mockReturnValue([]);
      await releaseTabToPerson('work', 302);
      connected.mockReturnValue(['work']);
      sendRequest.mockClear();
      socket.hygiene('r3', 'run-2');
      await tick();
      expect(releaseNotices(sendRequest)).toEqual([]);
      expect(pendingReleasesFor('work')).toEqual([]);
    });

    test('a release cut off by a disconnect mid-call is delivered on the reconnect', async () => {
      const registry = new ProfileRegistry();
      installTabHygieneSync({ registry });
      const socket = new HygieneSocket();
      registry.register('work', socket);
      socket.hygiene('r1', 'run-1');
      await tick();

      const connected = jest
        .spyOn(profileRegistry, 'getConnectedProfiles')
        .mockReturnValue(['work']);
      const sendRequest = jest
        .spyOn(profileRegistry, 'sendRequest')
        .mockImplementationOnce(async () => {
          connected.mockReturnValue([]);
          throw new Error('Profile "work" disconnected before replying');
        })
        .mockResolvedValue({ status: 'success', data: { released: true } } as any);
      await expect(releaseTabToPerson('work', 303)).resolves.toBe(false);
      expect(pendingReleasesFor('work')).toEqual([303]);

      connected.mockReturnValue(['work']);
      socket.hygiene('r2', 'run-1');
      await tick();
      expect(releaseNotices(sendRequest).map((n: any) => n.tabId)).toEqual([303, 303]);
    });

    test('a tab leased again before the reconnect is not handed over', async () => {
      const registry = new ProfileRegistry();
      installTabHygieneSync({ registry });
      const socket = new HygieneSocket();
      registry.register('work', socket);
      socket.hygiene('r1', 'run-1');
      await tick();

      const connected = jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue([]);
      const sendRequest = jest
        .spyOn(profileRegistry, 'sendRequest')
        .mockResolvedValue({ status: 'success', data: { released: true } } as any);
      await expect(releaseTabToPerson('work', 304)).resolves.toBe(false);
      expect(pendingReleasesFor('work')).toEqual([304]);

      // An agent leases the same tab while the profile is away.
      bridgeLeases.add({
        lease: 'Lagain',
        profile: 'work',
        tabId: 304,
        windowId: 1,
        owner: 'S-new',
        created_at: 1000,
        last_used: 1000,
      });

      connected.mockReturnValue(['work']);
      socket.hygiene('r2', 'run-1');
      await tick();
      expect(releaseNotices(sendRequest)).toEqual([]);
      expect(pendingReleasesFor('work')).toEqual([]);
      expect(bridgeLeases.get('Lagain')).toBeDefined();
    });
  });

  test('browser_run_id change on TAB_HYGIENE_SET forgets old entries without closing', async () => {
    class FakeSocket extends EventEmitter {
      sent: any[] = [];
      send(text: string) {
        this.sent.push(JSON.parse(text));
      }
      close() {
        this.emit('close');
      }
      fromExtension(message: unknown) {
        this.emit('message', Buffer.from(JSON.stringify(message)));
      }
    }

    const registry = new ProfileRegistry();
    installTabHygieneSync({ registry });
    const socket = new FakeSocket();
    registry.register('work', socket);

    socket.fromExtension({
      type: NativeMessageType.TAB_HYGIENE_SET,
      requestId: 'r1',
      payload: { idle_close_minutes: 15, browser_run_id: 'run-1' },
    });
    await new Promise((r) => setImmediate(r));
    expect(getProfileIdleMinutes('work')).toBe(15);

    const sendRequest = mockHygieneExtension({
      navigateResult: () => ({
        opened_tab_ids: [201],
        content: [{ type: 'text', text: JSON.stringify({ success: true, tabId: 201 }) }],
      }),
    });
    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://1.test' });
    await router.handleToolCall('chrome_lease_tab', { profile: 'work' });
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);
    expect(bridgeLeases.size).toBe(1);

    // Same run id keeps entries.
    socket.fromExtension({
      type: NativeMessageType.TAB_HYGIENE_SET,
      requestId: 'r2',
      payload: { idle_close_minutes: 15, browser_run_id: 'run-1' },
    });
    await new Promise((r) => setImmediate(r));
    expect(bridgeTrackedTabs.has('work', 201)).toBe(true);
    expect(bridgeLeases.size).toBe(1);

    // New run id (Chrome restarted) forgets entries without closing anything.
    socket.fromExtension({
      type: NativeMessageType.TAB_HYGIENE_SET,
      requestId: 'r3',
      payload: { idle_close_minutes: 0, browser_run_id: 'run-2' },
    });
    await new Promise((r) => setImmediate(r));
    expect(getProfileIdleMinutes('work')).toBeNull();
    expect(bridgeTrackedTabs.size).toBe(0);
    expect(bridgeLeases.size).toBe(0);
    expect(closedTargets(sendRequest)).toEqual([]);
  });

  test('lease note and TabLeased refusal show the profile configured timeout', async () => {
    setProfileIdleMinutes('work', 12);
    mockHygieneExtension();
    const holder = createToolRouter();
    const other = createToolRouter();

    const lease = parse(await holder.handleToolCall('chrome_lease_tab', { profile: 'work' }));
    expect(lease.note).toContain('12 minutes');

    const refused = parse(
      await other.handleToolCall('chrome_read_page', { profile: 'work', tabId: lease.tabId }),
    );
    expect(refused.error.code).toBe('TabLeased');
    expect(refused.error.message).toContain('after 12 min');
  });

  test('applyLease and TrackedTabTable.touch restamp identity and restart created_at when reclaiming closed entries', () => {
    const table = new LeaseTable();
    table.add({
      lease: 'Lreclaim',
      profile: 'work',
      tabId: 101,
      windowId: 1,
      owner: 'S-old',
      created_at: 1000,
      last_used: 1500,
      pane: 'w1:p1',
      session: 'old-sess',
      mcp_session_started: 900,
    });
    table.markSessionClosed('S-old', 5000);
    // Simulate a sweep retry where grace_until cleared but session_closed remained.
    const held = table.get('Lreclaim')!;
    delete held.grace_until;
    expect(held.session_closed).toBe(true);

    const applied = applyLease('chrome_snapshot', { lease: 'Lreclaim' }, table, 6000, 'S-new', {
      pane: 'w1:p2',
      session: 'new-sess',
      mcp_session_started: 6200,
    });
    expect(applied.ok).toBe(true);
    expect(held).toMatchObject({
      owner: 'S-new',
      pane: 'w1:p2',
      session: 'new-sess',
      mcp_session_started: 6200,
      created_at: 6200,
      last_used: 6000,
    });
    expect(held.session_closed).toBeUndefined();
    expect(held.created_at).toBeGreaterThanOrEqual(held.mcp_session_started!);

    const tracked = new TrackedTabTable();
    tracked.track('work', 202, 'S-old', 1000, {
      pane: 'w1:p1',
      session: 'old-sess',
      mcp_session_started: 900,
    });
    tracked.markSessionClosed('S-old', 5000);
    const entry = tracked.ownedTabs('S-old')[0];
    delete entry.grace_until;

    expect(
      tracked.touch('work', 202, 7000, 'S-new', {
        pane: 'w1:p3',
        session: 'new-sess',
        mcp_session_started: 6900,
      }),
    ).toBe(true);
    expect(entry).toMatchObject({
      owner: 'S-new',
      pane: 'w1:p3',
      session: 'new-sess',
      mcp_session_started: 6900,
      created_at: 7000,
      last_used: 7000,
    });
    expect(entry.session_closed).toBeUndefined();
    expect(entry.created_at).toBeGreaterThanOrEqual(entry.mcp_session_started!);
  });
});
