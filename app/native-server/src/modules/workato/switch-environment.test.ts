import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createToolRouter } from '../../mcp/register-tools';
import { profileRegistry } from '../../server/profile-registry';
import { isContextChangingTool, parseSwitchResult, readSwitchDenyList } from './switch-environment';

/** A workato_session_context response, as the extension returns it. */
const sessionContextReply = (tabId: number) => ({
  status: 'success',
  data: {
    content: [
      {
        type: 'text',
        text:
          'tab context\n' +
          JSON.stringify({
            tab_id: tabId,
            host: 'app.workato.com',
            workspace_id: 8070978,
            workspace_name: 'Legacy',
            environment: 'Development',
            user_id: 7,
          }),
      },
    ],
    isError: false,
  },
});

/** A workato_switch_environment success, as the extension returns it. */
const switchReply = (environment: string, environmentId: number) => ({
  status: 'success',
  data: {
    content: [
      {
        type: 'text',
        text:
          'switched to workspace 8070978 "Legacy", environment ' +
          environment +
          '\n' +
          JSON.stringify({
            changed: true,
            before: { workspace_id: 8070978, workspace_name: 'Legacy', environment: 'Development' },
            after: {
              workspace_id: 8070978,
              workspace_name: 'Legacy',
              environment,
              environment_id: environmentId,
              environment_type: 'prod',
            },
            tab_id: 42,
            landed_url: 'https://app.workato.com/',
          }),
      },
    ],
    isError: false,
  },
});

describe('workato_switch_environment helpers', () => {
  test('only the switch is a context-changing tool', () => {
    expect(isContextChangingTool('workato_switch_environment')).toBe(true);
    expect(isContextChangingTool('workato_session_context')).toBe(false);
  });

  test('parses the verified after-context and ignores errors', () => {
    expect(parseSwitchResult(switchReply('Production', 8070980).data as any)).toEqual({
      workspace_id: 8070978,
      workspace_name: 'Legacy',
      environment: 'Production',
    });
    expect(
      parseSwitchResult({ content: [{ type: 'text', text: 'nope' }], isError: true }),
    ).toBeNull();
    expect(parseSwitchResult({ content: [{ type: 'text', text: 'no payload' }] })).toBeNull();
  });
});

describe('workato_switch_environment routing', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('is sent without expected_context and the pin follows it', async () => {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['personal']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('personal');
    const sendRequest = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: any, payload: any) => {
        if (payload?.name === 'workato_session_context') {
          return sessionContextReply(payload.args.tabId) as any;
        }
        if (payload?.name === 'workato_switch_environment') {
          return switchReply('Production', 8070980) as any;
        }
        return { status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } } as any;
      });
    const router = createToolRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'personal', tabId: 42 });

    sendRequest.mockClear();
    await router.handleToolCall('workato_switch_environment', { environment: 'prod' });
    const switchArgs = (sendRequest.mock.calls[0][1] as any).args;
    expect(switchArgs).toEqual({ environment: 'prod', tabId: 42 });

    // The next call is checked against the NEW environment, not the old pin.
    sendRequest.mockClear();
    await router.handleToolCall('workato_recipe_status', { recipe_id: 1 });
    expect((sendRequest.mock.calls[0][1] as any).args.expected_context).toEqual({
      host: 'app.workato.com',
      workspace_id: 8070978,
      environment: 'Production',
    });

    const listed = await router.handleToolCall('chrome_list_profiles', {});
    expect(JSON.parse((listed.content?.[0] as any).text).session_context).toMatchObject({
      environment: 'Production',
      workspace_id: 8070978,
    });
  });

  test('a switch routed to another profile leaves the pin alone', async () => {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['personal', 'bluBanyan']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('personal');
    jest.spyOn(profileRegistry, 'sendRequest').mockImplementation(async (_p: any, payload: any) => {
      if (payload?.name === 'workato_session_context') {
        return sessionContextReply(payload.args.tabId) as any;
      }
      return switchReply('Production', 8070980) as any;
    });
    const router = createToolRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'personal', tabId: 42 });

    await router.handleToolCall('workato_switch_environment', {
      environment: 'prod',
      profile: 'bluBanyan',
    });

    const listed = await router.handleToolCall('chrome_list_profiles', {});
    expect(JSON.parse((listed.content?.[0] as any).text).session_context).toMatchObject({
      environment: 'Development',
    });
  });
});

describe('workato_switch_deny', () => {
  const prevDataDir = process.env.MOKUTAB_DATA_DIR;
  let tmpDir: string;

  const writeConfig = (doc: unknown) => {
    fs.writeFileSync(
      path.join(tmpDir, 'config.json'),
      typeof doc === 'string' ? doc : JSON.stringify(doc),
    );
  };

  const mockProfiles = (profiles: string[], active = profiles[0]) => {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(profiles);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue(active);
    return jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: any, payload: any) => {
        if (payload?.name === 'workato_session_context') {
          return sessionContextReply(payload.args.tabId) as any;
        }
        return switchReply('Production', 8070980) as any;
      });
  };

  const switchRouter = () => createToolRouter({ switch: { isEnabled: () => true } });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-switchdeny-'));
    process.env.MOKUTAB_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevDataDir === undefined) delete process.env.MOKUTAB_DATA_DIR;
    else process.env.MOKUTAB_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('refuses numeric workspace and environment ids in the profile deny list before sending', async () => {
    writeConfig({ workato_switch_deny: { work: [1234567, '1234568'] } });
    const sendRequest = mockProfiles(['work', 'other'], 'work');
    const router = switchRouter();

    for (const args of [
      { workspace: 1234567, environment: 'prod' },
      { workspace: '1234567', environment: 'prod' },
      { environment: 1234568 },
      { environment: '1234568' },
    ]) {
      const res = await router.handleToolCall('workato_switch_environment', args);
      expect(res.isError).toBe(true);
      const parsed = JSON.parse((res.content[0] as any).text);
      expect(parsed.error.code).toBe('SwitchDenied');
      expect(parsed.error.message).toContain('profile "work"');
    }
    expect(sendRequest).not.toHaveBeenCalled();
  });

  test('passes _switch_deny for non-numeric targets in that profile only and leaves other profiles untouched', async () => {
    writeConfig({ workato_switch_deny: { work: [1234567, 1234568] } });
    const sendRequest = mockProfiles(['work', 'other'], 'work');
    const router = switchRouter();

    await router.handleToolCall('workato_switch_environment', {
      workspace: 'Blocked Corp',
      environment: 'prod',
      _switch_deny: { profile: 'spoofed', ids: [999] },
    });
    expect((sendRequest.mock.calls[0][1] as any).args).toEqual({
      workspace: 'Blocked Corp',
      environment: 'prod',
      _switch_deny: { profile: 'work', ids: [1234567, 1234568] },
    });

    sendRequest.mockClear();
    await router.handleToolCall('workato_switch_environment', {
      profile: 'other',
      workspace: 1234567,
      environment: 'prod',
      _switch_deny: { profile: 'spoofed', ids: [999] },
    });
    expect((sendRequest.mock.calls[0][1] as any).args).toEqual({
      workspace: 1234567,
      environment: 'prod',
    });
  });

  test('missing config or missing key means no deny, and fresh reads pick up edits', async () => {
    const sendRequest = mockProfiles(['work'], 'work');
    const router = switchRouter();

    await router.handleToolCall('workato_switch_environment', {
      workspace: 1234567,
      environment: 'prod',
    });
    expect((sendRequest.mock.calls[0][1] as any).args._switch_deny).toBeUndefined();

    writeConfig({ modules: { workato: true } });
    sendRequest.mockClear();
    await router.handleToolCall('workato_switch_environment', {
      workspace: 1234567,
      environment: 'prod',
    });
    expect(sendRequest).toHaveBeenCalledTimes(1);

    writeConfig({ workato_switch_deny: { work: [1234567] } });
    sendRequest.mockClear();
    const refused = await router.handleToolCall('workato_switch_environment', {
      workspace: 1234567,
      environment: 'prod',
    });
    expect(refused.isError).toBe(true);
    expect(sendRequest).not.toHaveBeenCalled();
  });

  test('malformed workato_switch_deny means no deny and logs once per issue', async () => {
    const sendRequest = mockProfiles(['work'], 'work');
    const router = switchRouter();
    const logs: string[] = [];
    const file = path.join(tmpDir, 'config.json');

    writeConfig('{bad json');
    expect(readSwitchDenyList('work', file, (m) => logs.push(m))).toEqual([]);
    expect(readSwitchDenyList('work', file, (m) => logs.push(m))).toEqual([]);
    expect(logs).toHaveLength(1);

    writeConfig({ workato_switch_deny: ['not-an-object'] });
    const res = await router.handleToolCall('workato_switch_environment', {
      workspace: 1234567,
      environment: 'prod',
    });
    expect(res.isError).not.toBe(true);
    expect(sendRequest).toHaveBeenCalledTimes(1);

    logs.length = 0;
    writeConfig({ workato_switch_deny: { work: 'not-an-array' } });
    expect(readSwitchDenyList('work', file, (m) => logs.push(m))).toEqual([]);
    expect(readSwitchDenyList('work', file, (m) => logs.push(m))).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  test('keeps the last good deny list when config.json becomes unreadable or invalid JSON', async () => {
    const file = path.join(tmpDir, 'config.json');
    const sendRequest = mockProfiles(['work'], 'work');
    const router = switchRouter();

    writeConfig({ workato_switch_deny: { work: [1234567] } });
    const first = await router.handleToolCall('workato_switch_environment', { workspace: 1234567 });
    expect(first.isError).toBe(true);

    writeConfig('{bad json');
    const afterBadJson = await router.handleToolCall('workato_switch_environment', {
      workspace: 1234567,
    });
    expect(afterBadJson.isError).toBe(true);
    expect(JSON.parse((afterBadJson.content[0] as any).text).error.code).toBe('SwitchDenied');
    expect(sendRequest).not.toHaveBeenCalled();

    fs.chmodSync(file, 0o000);
    try {
      const afterUnreadable = await router.handleToolCall('workato_switch_environment', {
        workspace: 1234567,
      });
      expect(afterUnreadable.isError).toBe(true);
      expect(JSON.parse((afterUnreadable.content[0] as any).text).error.code).toBe('SwitchDenied');
      expect(sendRequest).not.toHaveBeenCalled();
    } finally {
      fs.chmodSync(file, 0o644);
    }

    writeConfig({ modules: { workato: true } });
    const cleared = await router.handleToolCall('workato_switch_environment', {
      workspace: 1234567,
      environment: 'prod',
    });
    expect(cleared.isError).not.toBe(true);
    expect(sendRequest).toHaveBeenCalledTimes(1);
  });

  test('an extension SwitchDenied refusal folds cleanly and leaves the session pin untouched', async () => {
    writeConfig({ workato_switch_deny: { work: [1234567] } });
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    jest.spyOn(profileRegistry, 'sendRequest').mockImplementation(async (_p: any, payload: any) => {
      if (payload?.name === 'workato_session_context') {
        return sessionContextReply(payload.args.tabId) as any;
      }
      const deny = payload?.args?._switch_deny;
      if (deny?.profile === 'work' && Array.isArray(deny.ids) && deny.ids.includes(1234567)) {
        return {
          status: 'success',
          data: {
            content: [
              {
                type: 'text',
                text: 'SwitchDenied: Switching profile "work" to workspace Blocked Corp (1234567) is blocked by workato_switch_deny in the bridge config.json.',
              },
            ],
            isError: true,
          },
        } as any;
      }
      return switchReply('Production', 8070980) as any;
    });
    const router = switchRouter();
    await router.handleToolCall('chrome_switch_profile', { profile: 'work', tabId: 42 });

    const refused = await router.handleToolCall('workato_switch_environment', {
      workspace: 'Blocked Corp',
      environment: 'dev',
    });
    expect(refused.isError).toBe(true);
    expect(JSON.parse((refused.content[0] as any).text).error.code).toBe('SwitchDenied');

    const listed = await router.handleToolCall('chrome_list_profiles', {});
    expect(JSON.parse((listed.content?.[0] as any).text).session_context).toMatchObject({
      workspace_id: 8070978,
      environment: 'Development',
    });
  });
});
