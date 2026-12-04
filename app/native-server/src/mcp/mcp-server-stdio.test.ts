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
    };
    mockClients.push(instance);
    return instance;
  }),
}));

jest.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
  StreamableHTTPClientTransport: jest.fn(() => {
    const instance = {
      terminateSession: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    mockTransports.push(instance);
    return instance;
  }),
}));

import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { closeUpstreamSession, ensureMcpClient } from './mcp-server-stdio';

describe('stdio proxy upstream session lifecycle', () => {
  afterEach(async () => {
    await closeUpstreamSession();
    jest.restoreAllMocks();
    mockClients.length = 0;
    mockTransports.length = 0;
  });

  test('MOKUTAB_SESSION_PROFILE becomes the session profile header, and is absent otherwise', async () => {
    const ctor = StreamableHTTPClientTransport as unknown as jest.Mock;
    await ensureMcpClient();
    expect((ctor.mock.calls.at(-1) as any[])[1]).toEqual({});
    await closeUpstreamSession();

    process.env.MOKUTAB_SESSION_PROFILE = 'agent';
    try {
      await ensureMcpClient();
    } finally {
      delete process.env.MOKUTAB_SESSION_PROFILE;
    }
    expect((ctor.mock.calls.at(-1) as any[])[1]).toEqual({
      requestInit: { headers: { 'x-mokutab-session-profile': 'agent' } },
    });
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
});
