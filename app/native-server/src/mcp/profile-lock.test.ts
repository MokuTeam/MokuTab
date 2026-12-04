/**
 * The agent profile allowlist (MOKUTAB_AGENT_PROFILES), the session lock and
 * the session profile. All of it is off unless asked for.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from 'events';
import { createToolRouter } from './register-tools';
import { profileRegistry, ProfileRegistry } from '../server/profile-registry';
import nativeMessagingHostInstance from '../native-messaging-host';
import { requestedSessionProfile } from '../server/profile-policy';

const text = (result: any): string => (result.content[0] as any).text;
const ok = { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };

function connect(profiles: string[], active: string | null = profiles[0] ?? null) {
  jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(profiles);
  jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue(active);
  return jest.spyOn(profileRegistry, 'sendRequest').mockResolvedValue(ok as never);
}

const ENV_KEYS = ['MOKUTAB_AGENT_PROFILES', 'WORKATOMCP_AGENT_PROFILES'];

describe('profile lock and allowlist', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });
  afterEach(() => {
    jest.restoreAllMocks();
    for (const key of ENV_KEYS) delete process.env[key];
  });

  describe('with nothing set', () => {
    test('routes, switches and answers exactly as before', async () => {
      const sendRequest = connect(['work', 'agent'], 'work');
      const router = createToolRouter();

      const switched = await router.handleToolCall('chrome_switch_profile', { profile: 'work' });
      expect(text(switched)).not.toContain('locked');
      await router.handleToolCall('get_windows_and_tabs', { profile: 'agent' });
      await router.handleToolCall('chrome_switch_profile', { profile: 'agent' });
      await router.handleToolCall('get_windows_and_tabs', {});
      expect(sendRequest.mock.calls.map((c) => c[0])).toEqual(['agent', 'agent']);

      const listed = JSON.parse(text(await router.handleToolCall('chrome_list_profiles', {})));
      expect('agent_profiles' in listed).toBe(false);
      expect('session_locked' in listed).toBe(false);
      expect(listed.session_context.locked).toBeUndefined();
      const info = JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {})));
      expect('agent_profiles' in info).toBe(false);
    });

    test('a blank list changes nothing', async () => {
      process.env.MOKUTAB_AGENT_PROFILES = ' , ';
      const sendRequest = connect(['work'], 'work');
      const result = await createToolRouter().handleToolCall('get_windows_and_tabs', {});
      expect(result.isError).toBeFalsy();
      expect(sendRequest).toHaveBeenCalledTimes(1);
    });
  });

  describe('MOKUTAB_AGENT_PROFILES', () => {
    beforeEach(() => {
      process.env.MOKUTAB_AGENT_PROFILES = 'agent';
    });

    test('refuses an explicit profile outside the list and sends nothing', async () => {
      const sendRequest = connect(['work', 'agent'], 'agent');
      const result = await createToolRouter().handleToolCall('get_windows_and_tabs', {
        profile: 'work',
      });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('ProfileNotAllowed');
      expect(JSON.parse(text(result)).error.message).toContain('Allowed profiles: ["agent"]');
      expect(sendRequest).not.toHaveBeenCalled();
    });

    test('lets an allowed profile through', async () => {
      const sendRequest = connect(['work', 'agent'], 'agent');
      const result = await createToolRouter().handleToolCall('get_windows_and_tabs', {
        profile: 'agent',
      });
      expect(result.isError).toBeFalsy();
      expect(sendRequest.mock.calls[0][0]).toBe('agent');
    });

    test('refuses the default profile when it is outside the list', async () => {
      const sendRequest = connect(['work', 'agent'], 'work');
      const result = await createToolRouter().handleToolCall('get_windows_and_tabs', {});
      expect(text(result)).toContain('ProfileNotAllowed');
      expect(sendRequest).not.toHaveBeenCalled();
    });

    test('refuses chrome_switch_profile to a profile outside the list', async () => {
      const sendRequest = connect(['work', 'agent'], 'agent');
      const router = createToolRouter();
      const result = await router.handleToolCall('chrome_switch_profile', { profile: 'work' });
      expect(text(result)).toContain('ProfileNotAllowed');
      // Nothing was pinned: the next call still follows the allowed default.
      await router.handleToolCall('get_windows_and_tabs', {});
      expect(sendRequest.mock.calls.map((c) => c[0])).toEqual(['agent']);
    });

    test('refuses leasing a tab in a profile outside the list', async () => {
      const sendRequest = connect(['work', 'agent'], 'work');
      const result = await createToolRouter().handleToolCall('chrome_lease_tab', {});
      expect(text(result)).toContain('ProfileNotAllowed');
      expect(sendRequest).not.toHaveBeenCalled();
    });

    test('refuses chrome_watch_start in a profile outside the list', async () => {
      const sendRequest = connect(['work', 'agent'], 'agent');
      const result = await createToolRouter().handleToolCall('chrome_watch_start', {
        profile: 'work',
        tabIds: [1],
        script: 'return 1',
      });
      expect(text(result)).toContain('ProfileNotAllowed');
      expect(sendRequest).not.toHaveBeenCalled();
    });

    test('refuses the legacy native host fallback, which cannot name its profile', async () => {
      connect([], null);
      const host = jest
        .spyOn(nativeMessagingHostInstance, 'sendRequestToExtensionAndWait')
        .mockResolvedValue(ok as any);
      const result = await createToolRouter().handleToolCall('get_windows_and_tabs', {});
      expect(text(result)).toContain('ProfileNotAllowed');
      expect(host).not.toHaveBeenCalled();
    });

    test('Workato and NetSuite tools are refused alike', async () => {
      const sendRequest = connect(['work', 'agent'], 'agent');
      const router = createToolRouter({ switch: { isEnabled: () => true } as any });
      for (const tool of ['workato_recipe_status', 'netsuite_session_status']) {
        const result = await router.handleToolCall(tool, { profile: 'work', recipe_id: 1 });
        expect(text(result)).toContain('ProfileNotAllowed');
      }
      expect(sendRequest).not.toHaveBeenCalled();
    });

    test('bridge-only tools still work and show the list', async () => {
      const sendRequest = connect(['work'], 'work');
      const router = createToolRouter();
      const info = JSON.parse(text(await router.handleToolCall('chrome_bridge_info', {})));
      expect(info.agent_profiles).toEqual(['agent']);
      const fnList = await router.handleToolCall('chrome_fn_list', {});
      expect(fnList.isError).toBeFalsy();
      const listed = JSON.parse(text(await router.handleToolCall('chrome_list_profiles', {})));
      expect(listed.agent_profiles).toEqual(['agent']);
      expect(sendRequest).not.toHaveBeenCalled();
    });

    test('the registry itself refuses a send to a profile outside the list', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const socket = Object.assign(new EventEmitter(), { close: jest.fn(), send: jest.fn() });
      const registry = new ProfileRegistry();
      registry.register('work', socket as any);
      await expect(registry.sendRequest('work', {}, 'call_tool', 1000)).rejects.toThrow(
        /ProfileNotAllowed/,
      );
      expect(socket.send).not.toHaveBeenCalled();
    });
  });

  describe('session lock', () => {
    test('a locked session refuses a call naming another profile', async () => {
      const sendRequest = connect(['work', 'agent'], 'agent');
      const router = createToolRouter();
      const switched = await router.handleToolCall('chrome_switch_profile', {
        profile: 'agent',
        lock: true,
      });
      expect(text(switched)).toContain('locked');
      const result = await router.handleToolCall('get_windows_and_tabs', { profile: 'work' });
      expect(text(result)).toContain('ProfileLocked');
      expect(sendRequest).not.toHaveBeenCalled();
      // Its own profile, named or not, still works.
      await router.handleToolCall('get_windows_and_tabs', { profile: 'agent' });
      await router.handleToolCall('get_windows_and_tabs', {});
      expect(sendRequest).toHaveBeenCalledTimes(2);
    });

    test('a locked session refuses a later switch to another profile, and keeps the lock on the same one', async () => {
      connect(['work', 'agent'], 'agent');
      const router = createToolRouter();
      await router.handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
      const refused = await router.handleToolCall('chrome_switch_profile', { profile: 'work' });
      expect(text(refused)).toContain('ProfileLocked');
      await router.handleToolCall('chrome_switch_profile', { profile: 'agent' });
      const again = await router.handleToolCall('get_windows_and_tabs', { profile: 'work' });
      expect(text(again)).toContain('ProfileLocked');
    });

    test('a lease in another profile does not take a locked session out of it', async () => {
      const sendRequest = connect(['work', 'agent'], 'work');
      sendRequest.mockImplementation((async (_p: string, _payload: any, type?: string) =>
        type === 'agent_tab_open'
          ? { status: 'success', data: { tabId: 7, windowId: 1 } }
          : ok) as any);
      const router = createToolRouter();
      const leased = JSON.parse(text(await router.handleToolCall('chrome_lease_tab', {})));
      expect(leased.profile).toBe('work');
      await router.handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
      sendRequest.mockClear();
      const result = await router.handleToolCall('get_windows_and_tabs', { lease: leased.lease });
      expect(text(result)).toContain('ProfileLocked');
      expect(sendRequest).not.toHaveBeenCalled();
    });

    test('another session is not locked', async () => {
      const sendRequest = connect(['work', 'agent'], 'agent');
      await createToolRouter().handleToolCall('chrome_switch_profile', {
        profile: 'agent',
        lock: true,
      });
      await createToolRouter().handleToolCall('get_windows_and_tabs', { profile: 'work' });
      expect(sendRequest.mock.calls.map((c) => c[0])).toEqual(['work']);
    });

    test('list_profiles reports the lock', async () => {
      connect(['agent'], 'agent');
      const router = createToolRouter();
      await router.handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
      const listed = JSON.parse(text(await router.handleToolCall('chrome_list_profiles', {})));
      expect(listed.session_locked).toBe(true);
      expect(listed.session_context.locked).toBe(true);
    });
  });

  describe('session profile', () => {
    test('starts pinned and locked, without a switch call', async () => {
      const sendRequest = connect(['work', 'agent'], 'work');
      const router = createToolRouter({ sessionProfile: 'agent' });
      await router.handleToolCall('get_windows_and_tabs', {});
      expect(sendRequest.mock.calls[0][0]).toBe('agent');
      const refused = await router.handleToolCall('get_windows_and_tabs', { profile: 'work' });
      expect(text(refused)).toContain('ProfileLocked');
      const switched = await router.handleToolCall('chrome_switch_profile', { profile: 'work' });
      expect(text(switched)).toContain('ProfileLocked');
    });

    test('a profile outside the allowlist is refused at the first call', async () => {
      process.env.MOKUTAB_AGENT_PROFILES = 'agent';
      const sendRequest = connect(['work', 'agent'], 'agent');
      const router = createToolRouter({ sessionProfile: 'work' });
      for (const tool of ['get_windows_and_tabs', 'chrome_list_profiles']) {
        const result = await router.handleToolCall(tool, {});
        expect(result.isError).toBe(true);
        expect(text(result)).toContain('ProfileNotAllowed');
        expect(JSON.parse(text(result)).error.message).toContain('session profile "work"');
      }
      expect(sendRequest).not.toHaveBeenCalled();
    });

    test('an allowed session profile works', async () => {
      process.env.MOKUTAB_AGENT_PROFILES = 'agent,other';
      const sendRequest = connect(['work', 'agent'], 'work');
      await createToolRouter({ sessionProfile: 'agent' }).handleToolCall(
        'get_windows_and_tabs',
        {},
      );
      expect(sendRequest.mock.calls[0][0]).toBe('agent');
    });

    test('an HTTP session asks for it by header or query parameter', () => {
      expect(requestedSessionProfile({ headers: { 'x-mokutab-session-profile': ' agent ' } })).toBe(
        'agent',
      );
      expect(requestedSessionProfile({ headers: {}, query: { session_profile: 'agent' } })).toBe(
        'agent',
      );
      expect(requestedSessionProfile({ headers: {}, query: {} })).toBeUndefined();
      expect(
        requestedSessionProfile({ headers: { 'x-mokutab-session-profile': '  ' } }),
      ).toBeUndefined();
    });
  });
});
