import { afterEach, describe, expect, jest, test } from '@jest/globals';

const mockReadFileSync = jest.fn(() => JSON.stringify({ url: 'http://127.0.0.1:12306/mcp' }));

jest.mock('fs', () => ({
  ...(jest.requireActual('fs') as object),
  readFileSync: (...args: any[]) => (mockReadFileSync as any)(...args),
}));

const mockClients: Array<{
  ping: jest.Mock<() => Promise<boolean>>;
  connect: jest.Mock<() => Promise<void>>;
  close: jest.Mock<() => Promise<void>>;
  callTool: jest.Mock<(...args: any[]) => Promise<any>>;
}> = [];

const mockTransports: Array<{
  terminateSession: jest.Mock<() => Promise<void>>;
}> = [];

jest.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: jest.fn(() => {
    const instance = {
      ping: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
      connect: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      close: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      callTool: jest
        .fn<(...args: any[]) => Promise<any>>()
        .mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] }),
    };
    mockClients.push(instance);
    return instance;
  }),
}));

jest.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: jest.fn((_url: URL, options?: any) => {
    // The real transport builds `new Headers()` from the request headers, which
    // throws for a value outside Latin-1.
    if (options?.requestInit?.headers) new Headers(options.requestInit.headers);
    const instance = {
      terminateSession: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    mockTransports.push(instance);
    return instance;
  }),
}));

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { INSTALLED_MODULES } from '../modules';
import {
  closeUpstreamSession,
  ensureMcpClient,
  forgetLockedSessionProfile,
  handleToolCall,
} from './mcp-server-stdio';

describe('stdio proxy upstream session lifecycle', () => {
  afterEach(async () => {
    await closeUpstreamSession();
    forgetLockedSessionProfile();
    jest.restoreAllMocks();
    mockClients.length = 0;
    mockTransports.length = 0;
  });

  // The session profile travels as a query parameter: a header cannot carry a
  // name outside Latin-1.
  const lastUrl = (): URL =>
    ((StreamableHTTPClientTransport as unknown as jest.Mock).mock.calls.at(-1) as any[])[0];
  const lastSessionProfile = () => lastUrl().searchParams.get('session_profile');

  test('MOKUTAB_SESSION_PROFILE becomes the session_profile query parameter, and is absent otherwise', async () => {
    await ensureMcpClient();
    expect(lastUrl().search).toBe('');
    await closeUpstreamSession();

    process.env.MOKUTAB_SESSION_PROFILE = 'agent';
    try {
      await ensureMcpClient();
    } finally {
      delete process.env.MOKUTAB_SESSION_PROFILE;
    }
    expect(lastSessionProfile()).toBe('agent');
    expect(lastUrl().pathname).toBe('/mcp');
  });

  test('a profile name outside Latin-1 connects: it is a query parameter, not a header', async () => {
    process.env.MOKUTAB_SESSION_PROFILE = 'Работа 日本';
    try {
      expect(await ensureMcpClient()).toBe(mockClients[0]);
    } finally {
      delete process.env.MOKUTAB_SESSION_PROFILE;
    }
    expect(lastSessionProfile()).toBe('Работа 日本');
    expect(lastUrl().search).toContain(encodeURIComponent('Работа'));
    // No header at all: `new Headers()` would throw for these characters.
    const transportOptions = (
      (StreamableHTTPClientTransport as unknown as jest.Mock).mock.calls.at(-1) as any[]
    )[1];
    expect(transportOptions).toBeUndefined();
    expect(() => new Headers({ 'x-mokutab-session-profile': 'Работа' })).toThrow();
  });

  test('closes old upstream session before building a replacement client when ping fails', async () => {
    const first = await ensureMcpClient();
    expect(first).toBe(mockClients[0]);
    expect(mockClients).toHaveLength(1);

    mockClients[0].ping.mockRejectedValueOnce(new Error('session gone'));

    const second = await ensureMcpClient();
    expect(second).toBe(mockClients[1]);
    expect(mockClients).toHaveLength(2);
    expect(mockTransports[0].terminateSession).toHaveBeenCalledTimes(1);
    expect(mockClients[0].close).toHaveBeenCalledTimes(1);
    expect(mockTransports[1].terminateSession).not.toHaveBeenCalled();
  });

  describe('a locked switch survives a rebuilt upstream session', () => {
    test('the rebuilt session starts pinned and locked to the profile that was locked', async () => {
      await handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
      expect(mockClients[0].callTool).toHaveBeenCalledTimes(1);

      // The bridge restarted: the old upstream session fails its ping.
      mockClients[0].ping.mockRejectedValueOnce(new Error('session gone'));
      await handleToolCall('get_windows_and_tabs', {});

      expect(mockClients).toHaveLength(2);
      expect(lastSessionProfile()).toBe('agent');
    });

    test('a locked switch made through the Workato alias is remembered too', async () => {
      // The 1.x name of the switch tool, served by the Workato module while it is on.
      const alias = Object.entries(INSTALLED_MODULES.find((m) => m.aliases)?.aliases ?? {}).find(
        ([, target]) => target === 'chrome_switch_profile',
      )?.[0];
      expect(alias).toBeTruthy();
      await handleToolCall(alias!, { profile: 'agent', lock: true });
      mockClients[0].ping.mockRejectedValueOnce(new Error('session gone'));
      await handleToolCall('get_windows_and_tabs', {});
      expect(lastSessionProfile()).toBe('agent');
    });

    test('across two upstream generations the pin is kept each time', async () => {
      await handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
      for (let generation = 1; generation <= 2; generation++) {
        mockClients[generation - 1].ping.mockRejectedValueOnce(new Error('session gone'));
        await handleToolCall('get_windows_and_tabs', {});
        expect(lastSessionProfile()).toBe('agent');
      }
    });

    test('an unlocked switch, or a refused one, pins nothing on rebuild', async () => {
      await handleToolCall('chrome_switch_profile', { profile: 'agent' });
      mockClients[0].callTool.mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: 'ProfileNotAllowed' }],
      });
      await handleToolCall('chrome_switch_profile', { profile: 'work', lock: true });

      mockClients[0].ping.mockRejectedValueOnce(new Error('session gone'));
      await handleToolCall('get_windows_and_tabs', {});
      expect(lastSessionProfile()).toBeNull();
    });

    test('MOKUTAB_SESSION_PROFILE still wins over a remembered switch', async () => {
      await handleToolCall('chrome_switch_profile', { profile: 'agent', lock: true });
      mockClients[0].ping.mockRejectedValueOnce(new Error('session gone'));
      process.env.MOKUTAB_SESSION_PROFILE = 'bot';
      try {
        await handleToolCall('get_windows_and_tabs', {});
      } finally {
        delete process.env.MOKUTAB_SESSION_PROFILE;
      }
      expect(lastSessionProfile()).toBe('bot');
    });
  });

  describe('agent identity headers from env', () => {
    const lastTransportOptions = () =>
      ((StreamableHTTPClientTransport as unknown as jest.Mock).mock.calls.at(-1) as any[])[1];

    test('forwards MOKUTAB_AGENT_PANE and MOKUTAB_AGENT_SESSION and keeps them across rebuilds', async () => {
      process.env.MOKUTAB_AGENT_PANE = ' w1:p3 ';
      process.env.MOKUTAB_AGENT_SESSION = '0b6f0c1e-0000-4000-8000-000000000000';
      try {
        await ensureMcpClient();
        expect(lastTransportOptions()).toEqual({
          requestInit: {
            headers: {
              'X-MokuTab-Agent-Pane': 'w1:p3',
              'X-MokuTab-Agent-Session': '0b6f0c1e-0000-4000-8000-000000000000',
            },
          },
        });

        mockClients[0].ping.mockRejectedValueOnce(new Error('bridge restarted'));
        await handleToolCall('get_windows_and_tabs', {});
        expect(mockClients).toHaveLength(2);
        expect(lastTransportOptions()).toEqual({
          requestInit: {
            headers: {
              'X-MokuTab-Agent-Pane': 'w1:p3',
              'X-MokuTab-Agent-Session': '0b6f0c1e-0000-4000-8000-000000000000',
            },
          },
        });
      } finally {
        delete process.env.MOKUTAB_AGENT_PANE;
        delete process.env.MOKUTAB_AGENT_SESSION;
      }
    });

    test('omits empty, over-long, or non-printable identity env values without failing Headers()', async () => {
      process.env.MOKUTAB_AGENT_PANE = '   ';
      process.env.MOKUTAB_AGENT_SESSION = 'панель';
      try {
        expect(await ensureMcpClient()).toBe(mockClients[0]);
        expect(lastTransportOptions()).toBeUndefined();
      } finally {
        delete process.env.MOKUTAB_AGENT_PANE;
        delete process.env.MOKUTAB_AGENT_SESSION;
      }

      await closeUpstreamSession();
      process.env.MOKUTAB_AGENT_PANE = 'w1:p4';
      process.env.MOKUTAB_AGENT_SESSION = 'x'.repeat(201);
      try {
        expect(await ensureMcpClient()).toBe(mockClients[1]);
        expect(lastTransportOptions()).toEqual({
          requestInit: {
            headers: {
              'X-MokuTab-Agent-Pane': 'w1:p4',
            },
          },
        });
      } finally {
        delete process.env.MOKUTAB_AGENT_PANE;
        delete process.env.MOKUTAB_AGENT_SESSION;
      }
    });
  });
});
