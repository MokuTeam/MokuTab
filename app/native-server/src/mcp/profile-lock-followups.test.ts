/**
 * Follow-ups to the agent profile allowlist and the session lock: the reload
 * tool under a lock, requests the extension itself starts, the log and doctor
 * line for the allowlist, and the stdio proxy keeping a lock across a rebuild.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from 'events';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { createToolRouter } from './register-tools';
import { ProfileRegistry, profileRegistry } from '../server/profile-registry';
import { describeAllowlist } from '../server/profile-policy';
import { agentProfilesCheck } from '../scripts/doctor';

const text = (result: any): string => (result.content[0] as any).text;
const ENV_KEYS = ['MOKUTAB_AGENT_PROFILES', 'WORKATOMCP_AGENT_PROFILES'];

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const key of ENV_KEYS) delete process.env[key];
});

describe('chrome_reload_extension under a session lock', () => {
  function connectAll() {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work', 'agent']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    return jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: string, _payload: any, type?: string) => {
        if (type === NativeMessageType.DEV_EXTENSION_INFO) {
          return {
            status: 'success',
            data: { version: '1.0.0', built_at: 't', disk_built_at: 't', stale: false },
          };
        }
        return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } };
      });
  }
  const targets = (sendRequest: any) =>
    sendRequest.mock.calls
      .filter((c: any[]) => c[2] === NativeMessageType.DEV_EXTENSION_INFO)
      .map((c: any[]) => c[0]);

  test('a locked session reaches only its own profile, with no profile argument', async () => {
    const sendRequest = connectAll();
    const router = createToolRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
    sendRequest.mockClear();

    const result = await router.handleToolCall('chrome_reload_extension', { check_only: true });
    expect(result.isError).toBeFalsy();
    expect(targets(sendRequest)).toEqual(['agent']);
    expect(JSON.parse(text(result)).profiles.map((p: any) => p.profile)).toEqual(['agent']);
  });

  test('a locked session naming another profile is refused with ProfileLocked, sending nothing', async () => {
    const sendRequest = connectAll();
    const router = createToolRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
    sendRequest.mockClear();

    const result = await router.handleToolCall('chrome_reload_extension', {
      profile: 'work',
      check_only: true,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('ProfileLocked');
    expect(sendRequest).not.toHaveBeenCalled();
  });

  test('a locked session may name its own profile', async () => {
    const sendRequest = connectAll();
    const router = createToolRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
    sendRequest.mockClear();
    const result = await router.handleToolCall('chrome_reload_extension', {
      profile: 'agent',
      check_only: true,
    });
    expect(result.isError).toBeFalsy();
    expect(targets(sendRequest)).toEqual(['agent']);
  });

  test('without a lock the reload still covers every profile, as before', async () => {
    const sendRequest = connectAll();
    const router = createToolRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'agent' });
    sendRequest.mockClear();
    await router.handleToolCall('chrome_reload_extension', { check_only: true });
    expect(targets(sendRequest).sort()).toEqual(['agent', 'work']);
  });
});

describe('requests the extension itself starts, with the allowlist on', () => {
  function registryWith(profiles: string[]) {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const registry = new ProfileRegistry();
    const sockets: Record<string, any> = {};
    for (const profile of profiles) {
      const socket = Object.assign(new EventEmitter(), { close: jest.fn(), send: jest.fn() });
      registry.register(profile, socket as any);
      sockets[profile] = socket;
    }
    return { registry, sockets };
  }

  test('a request answered on the sender own connection may ask that profile back', async () => {
    process.env.MOKUTAB_AGENT_PROFILES = 'agent';
    const { registry, sockets } = registryWith(['work', 'agent']);
    const seen: string[] = [];
    registry.setRequestHandler('ns_popup_probe', async (_payload, profile) => {
      // What NetSuite's popup flow does: fetch from a store first (an await,
      // and a timer), then ask the same profile's extension.
      await new Promise((resolve) => setTimeout(resolve, 10));
      await Promise.resolve();
      const pending = registry.sendRequest(
        profile,
        { host: 'example.com' },
        'ns_cookies_read',
        500,
      );
      pending.catch(() => undefined);
      seen.push(profile);
      return 'asked';
    });
    sockets.work.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'ns_popup_probe', requestId: 'r1', payload: {} })),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(seen).toEqual(['work']);
    // The ask went out on work's own socket, not refused with ProfileNotAllowed.
    const sent = sockets.work.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
    expect(sent.some((m: any) => m.type === 'ns_cookies_read')).toBe(true);
  });

  test('the same handler still cannot reach another profile outside the list', async () => {
    process.env.MOKUTAB_AGENT_PROFILES = 'agent';
    const { registry, sockets } = registryWith(['work', 'personal', 'agent']);
    let refused = '';
    registry.setRequestHandler('ns_popup_probe', async () => {
      try {
        await registry.sendRequest('personal', {}, 'ns_cookies_read', 500);
      } catch (error: any) {
        refused = error.message;
      }
      return 'done';
    });
    sockets.work.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'ns_popup_probe', requestId: 'r2', payload: {} })),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(refused).toMatch(/ProfileNotAllowed/);
    expect(sockets.personal.send).not.toHaveBeenCalled();
  });

  test('outside a handler the allowlist still refuses the unlisted profile', async () => {
    process.env.MOKUTAB_AGENT_PROFILES = 'agent';
    const { registry, sockets } = registryWith(['work', 'agent']);
    await expect(registry.sendRequest('work', {}, 'call_tool', 500)).rejects.toThrow(
      /ProfileNotAllowed/,
    );
    expect(sockets.work.send).not.toHaveBeenCalled();
  });
});

describe('the allowlist is reported where the bridge reads it', () => {
  test('describeAllowlist says off, the list, or set but empty', () => {
    expect(describeAllowlist({})).toEqual({
      text: expect.stringContaining('off'),
      warn: false,
    });
    expect(describeAllowlist({ MOKUTAB_AGENT_PROFILES: 'agent, work' } as any)).toEqual({
      text: '["agent","work"]',
      warn: false,
    });
    for (const blank of ['', ' , ', ',']) {
      const described = describeAllowlist({ MOKUTAB_AGENT_PROFILES: blank } as any);
      expect(described.warn).toBe(true);
      expect(described.text).toMatch(/names no profile/);
      expect(described.text).toMatch(/OFF/);
    }
  });

  test('the doctor line is a pure function of the environment, without a doubled label', () => {
    const off = agentProfilesCheck({});
    expect(off.check).toMatchObject({ id: 'agent.profiles', status: 'ok' });
    expect(off.check.message).toBe('off (MOKUTAB_AGENT_PROFILES is not set)');
    expect(off.nextSteps).toEqual([]);

    const listed = agentProfilesCheck({ MOKUTAB_AGENT_PROFILES: 'agent' } as any);
    expect(listed.check.status).toBe('ok');
    expect(listed.check.message).toBe('["agent"]');
    expect(listed.check.message).not.toMatch(/allowlist: /);

    const blank = agentProfilesCheck({ MOKUTAB_AGENT_PROFILES: ',' } as any);
    expect(blank.check.status).toBe('warn');
    expect(JSON.stringify(blank.check.details)).toMatch(/bridge process/);
    expect(blank.nextSteps).toHaveLength(1);
  });
});
