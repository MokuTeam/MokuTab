/**
 * Tab hygiene never closes a pinned tab or one on the profile's keep list: the
 * extension reports `keep` (or answers the close with `skipped: 'kept'`) and the
 * bridge stops tracking the tab instead of closing or retrying it.
 */

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { createToolRouter } from './register-tools';
import { profileRegistry } from '../server/profile-registry';
import { bridgeLeases, bridgeTrackedTabs } from './tab-leases';
import { resetBridgeTabHygiene, setProfileIdleMinutes, safeAutoCloseTab } from './tab-hygiene';

const parse = (result: any): any => JSON.parse((result.content[0] as any).text);

type Info = Record<string, unknown>;

function mockExtension(opts: {
  info: (tabId: number) => Info;
  close?: (tabId: number) => Record<string, unknown>;
}) {
  jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
  jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
  let nextLeaseTab = 100;
  return jest
    .spyOn(profileRegistry, 'sendRequest')
    .mockImplementation(async (_profile: string, payload: any, type?: string) => {
      if (type === NativeMessageType.AGENT_TAB_OPEN) {
        return { status: 'success', data: { tabId: nextLeaseTab++, windowId: 5 } };
      }
      if (type === NativeMessageType.AGENT_TAB_INFO) {
        return {
          status: 'success',
          data: {
            exists: true,
            tabId: payload.tabId,
            active: false,
            window_focused: false,
            ...opts.info(payload.tabId),
          },
        };
      }
      if (type === NativeMessageType.AGENT_TAB_CLOSE) {
        return {
          status: 'success',
          data: opts.close?.(payload.tabId) ?? { closed: true, gone: true },
        };
      }
      return {
        status: 'success',
        data: {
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
        },
      };
    });
}

const closes = (sendRequest: any) =>
  sendRequest.mock.calls.filter((c: any[]) => c[2] === NativeMessageType.AGENT_TAB_CLOSE);

describe('tab hygiene keeps pinned and listed tabs', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    resetBridgeTabHygiene();
  });

  for (const keep of ['pinned', 'url_pattern'] as const) {
    test(`a ${keep} lease is forgotten, not closed, on idle expiry`, async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      jest.setSystemTime(1_000_000);
      setProfileIdleMinutes('work', 5);
      const sendRequest = mockExtension({ info: () => ({ keep }) });
      const router = createToolRouter();
      const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }));

      await jest.advanceTimersByTimeAsync(5 * 60_000);
      expect(closes(sendRequest)).toHaveLength(0);
      expect(bridgeLeases.findByTab('work', lease.tabId)).toBeUndefined();
      // Forgotten, so nothing comes back for it later.
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      expect(closes(sendRequest)).toHaveLength(0);
    });

    test(`a ${keep} tracked tab is forgotten, not closed, on idle expiry`, async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      jest.setSystemTime(2_000_000);
      setProfileIdleMinutes('work', 5);
      const sendRequest = mockExtension({ info: () => ({ keep }) });
      const router = createToolRouter();
      await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://a.example' });
      expect(bridgeTrackedTabs.has('work', 201)).toBe(true);

      await jest.advanceTimersByTimeAsync(5 * 60_000);
      expect(closes(sendRequest)).toHaveLength(0);
      expect(bridgeTrackedTabs.has('work', 201)).toBe(false);
    });

    test(`a ${keep} lease and tracked tab survive the session close grace`, async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      jest.setSystemTime(3_000_000);
      const sendRequest = mockExtension({ info: () => ({ keep }) });
      const router = createToolRouter();
      const lease = parse(await router.handleToolCall('chrome_lease_tab', { profile: 'work' }));
      await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://a.example' });

      router.close();
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(closes(sendRequest)).toHaveLength(0);
      expect(bridgeLeases.findByTab('work', lease.tabId)).toBeUndefined();
      expect(bridgeTrackedTabs.has('work', 201)).toBe(false);
    });
  }

  test('a close answered skipped: kept is a forget, not a retry', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    jest.setSystemTime(4_000_000);
    setProfileIdleMinutes('work', 5);
    // The user pins the tab between the info call and the close.
    const sendRequest = mockExtension({
      info: () => ({}),
      close: () => ({ closed: false, gone: false, skipped: 'kept' }),
    });
    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { profile: 'work', url: 'https://a.example' });

    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(closes(sendRequest)).toHaveLength(1);
    expect(bridgeTrackedTabs.has('work', 201)).toBe(false);
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(closes(sendRequest)).toHaveLength(1);
  });

  for (const kind of ['lease', 'tracked'] as const) {
    test(`a ${kind} hygiene close asks the extension to re-check with skip_if_kept`, async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      jest.setSystemTime(5_000_000);
      setProfileIdleMinutes('work', 5);
      const sendRequest = mockExtension({ info: () => ({}) });
      const router = createToolRouter();
      if (kind === 'lease') {
        await router.handleToolCall('chrome_lease_tab', { profile: 'work' });
      } else {
        await router.handleToolCall('chrome_navigate', {
          profile: 'work',
          url: 'https://a.example',
        });
      }

      await jest.advanceTimersByTimeAsync(5 * 60_000);
      const sent = closes(sendRequest).map((c: any[]) => c[1]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ skip_if_focused: true, skip_if_kept: true });
    });
  }

  test('an info reply without keep closes as before (older extension)', async () => {
    const sendRequest = mockExtension({ info: () => ({}) });
    await expect(
      safeAutoCloseTab('work', 201, { kind: 'lease', lastUsed: Date.now() }),
    ).resolves.toBe('closed');
    expect(closes(sendRequest)).toHaveLength(1);
  });

  test('an unknown keep value is ignored, not trusted', async () => {
    mockExtension({ info: () => ({ keep: 'whatever' }) });
    await expect(
      safeAutoCloseTab('work', 201, { kind: 'lease', lastUsed: Date.now() }),
    ).resolves.toBe('closed');
  });
});
