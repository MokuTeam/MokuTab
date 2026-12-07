import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import supertest from 'supertest';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { Server as ServerClass } from './index';
import { profileRegistry } from './profile-registry';
import { sanitizeAgentId } from './viewer';
import { resetBridgeTabHygiene, sweepBridgeTabs } from '../mcp/tab-hygiene';
import { bridgeLeases, bridgeTrackedTabs } from '../mcp/tab-leases';
import { watchManager } from '../mcp/watch-instance';
import { EXTENSION_IDS } from '../scripts/constant';

describe('sanitizeAgentId', () => {
  test('trims valid printable ASCII strings up to 200 characters', () => {
    expect(sanitizeAgentId('  w1:p3  ')).toBe('w1:p3');
    const maxLen = 'a'.repeat(200);
    expect(sanitizeAgentId(maxLen)).toBe(maxLen);
  });

  test('returns null for empty, over-long, non-printable, or non-string values', () => {
    expect(sanitizeAgentId(undefined)).toBeNull();
    expect(sanitizeAgentId(null)).toBeNull();
    expect(sanitizeAgentId(123)).toBeNull();
    expect(sanitizeAgentId('')).toBeNull();
    expect(sanitizeAgentId('   \t  ')).toBeNull();
    expect(sanitizeAgentId('a'.repeat(201))).toBeNull();
    expect(sanitizeAgentId('pane\nid')).toBeNull();
    expect(sanitizeAgentId('pane\tid')).toBeNull();
    expect(sanitizeAgentId('pane\x7fid')).toBeNull();
    expect(sanitizeAgentId('панель')).toBeNull();
  });
});

describe('Viewer API phase 1', () => {
  let tmpDataDir: string;
  let prevDataDir: string | undefined;
  let prevChromePort: string | undefined;
  let prevMcpPort: string | undefined;
  let srv: ServerClass;
  let tokenFile: string;
  let activeToken: string;

  let initSpy: ReturnType<typeof jest.spyOn>;
  let flushSpy: ReturnType<typeof jest.spyOn>;
  let errorSpy: ReturnType<typeof jest.spyOn>;
  let logSpy: ReturnType<typeof jest.spyOn>;

  const startTestServer = async (): Promise<{ server: ServerClass; token: string }> => {
    const instance = new ServerClass();
    await instance.start(0, {} as any);
    const token = fs.readFileSync(tokenFile, 'utf8');
    return { server: instance, token };
  };

  const mcpPost = (
    server: ServerClass,
    sessionId: string | null,
    body: object,
    headers: Record<string, string> = {},
  ) => {
    let req = supertest(server.getInstance().server)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json');
    if (sessionId) req = req.set('mcp-session-id', sessionId);
    for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
    return req.send(body);
  };

  const initMcpSession = async (
    server: ServerClass,
    headers: Record<string, string> = {},
  ): Promise<string> => {
    const res = await mcpPost(
      server,
      null,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'viewer-test', version: '0.0.0' },
        },
      },
      headers,
    ).expect(200);
    return res.headers['mcp-session-id'] as string;
  };

  beforeAll(async () => {
    prevDataDir = process.env.MOKUTAB_DATA_DIR;
    prevChromePort = process.env.CHROME_MCP_PORT;
    prevMcpPort = process.env.MCP_HTTP_PORT;
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-viewer-test-'));
    process.env.MOKUTAB_DATA_DIR = tmpDataDir;
    tokenFile = path.join(tmpDataDir, 'view-token');

    initSpy = jest.spyOn(watchManager, 'init').mockImplementation(() => undefined);
    flushSpy = jest.spyOn(watchManager, 'flush').mockImplementation(() => undefined);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const started = await startTestServer();
    srv = started.server;
    activeToken = started.token;
  });

  beforeEach(() => {
    resetBridgeTabHygiene();
    errorSpy.mockClear();
    logSpy.mockClear();
  });

  afterEach(() => {
    resetBridgeTabHygiene();
  });

  afterAll(async () => {
    if (srv?.isRunning) await srv.stop();
    initSpy.mockRestore();
    flushSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.MOKUTAB_DATA_DIR;
    else process.env.MOKUTAB_DATA_DIR = prevDataDir;
    if (prevChromePort === undefined) delete process.env.CHROME_MCP_PORT;
    else process.env.CHROME_MCP_PORT = prevChromePort;
    if (prevMcpPort === undefined) delete process.env.MCP_HTTP_PORT;
    else process.env.MCP_HTTP_PORT = prevMcpPort;
  });

  test('writes a 32-byte hex token file with mode 0600, replaced on restart, never logged', async () => {
    expect(activeToken).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(tokenFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const second = new ServerClass();
    try {
      await second.start(0, {} as any);
      const nextToken = fs.readFileSync(tokenFile, 'utf8');
      expect(nextToken).toMatch(/^[0-9a-f]{64}$/);
      expect(nextToken).not.toBe(activeToken);
      if (process.platform !== 'win32') {
        expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
      }

      // The old token is rejected by the new server.
      await supertest(second.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(401);
      await supertest(second.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${nextToken}`)
        .expect(200);

      const logged = [...errorSpy.mock.calls, ...logSpy.mock.calls]
        .map((c) => c.map(String).join(' '))
        .join('\n');
      expect(logged).not.toContain(activeToken);
      expect(logged).not.toContain(nextToken);
    } finally {
      await second.stop();
    }
  });

  test('GET /view/tabs returns 401 with identical body for missing, malformed, or wrong token', async () => {
    const http = () => supertest(srv.getInstance().server);
    const missing = await http().get('/view/tabs').expect(401);
    const wrong = await http()
      .get('/view/tabs')
      .set('Authorization', `Bearer ${'0'.repeat(64)}`)
      .expect(401);
    const nonBearer = await http()
      .get('/view/tabs')
      .set('Authorization', `Basic ${activeToken}`)
      .expect(401);

    expect(missing.body).toEqual({ error: 'unauthorized' });
    expect(wrong.body).toEqual(missing.body);
    expect(nonBearer.body).toEqual(missing.body);
  });

  test('any Origin header on /view/* returns 403 even with a valid bearer token', async () => {
    const origins = [
      'http://127.0.0.1:5173',
      `chrome-extension://${EXTENSION_IDS[0]}`,
      'https://evil.example',
      '',
    ];
    for (const origin of origins) {
      const res = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Origin', origin)
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(403);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }

    const preflight = await supertest(srv.getInstance().server)
      .options('/view/tabs')
      .set('Origin', 'http://127.0.0.1:12306')
      .set('Access-Control-Request-Method', 'GET')
      .expect(403);
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();

    // Foreign Host is still refused even with a valid token and no Origin.
    await supertest(srv.getInstance().server)
      .get('/view/tabs')
      .set('Host', 'attacker.example:12306')
      .set('Authorization', `Bearer ${activeToken}`)
      .expect(403);
  });

  test('identity headers reach leases and opened tabs, filter by pane/session, span profiles, and drop on close', async () => {
    const windowsCalls: Array<{ profile: string; leasedTabs?: number[] }> = [];
    const connectedSpy = jest
      .spyOn(profileRegistry, 'getConnectedProfiles')
      .mockReturnValue(['work', 'personal']);
    const activeSpy = jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    const sendSpy = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (profile: string, payload: any, type: string) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          const tabId = profile === 'work' ? 123 : 456;
          const windowId = profile === 'work' ? 45 : 78;
          return { status: 'success', data: { tabId, windowId } };
        }
        if (type === NativeMessageType.CALL_TOOL && payload?.name === 'chrome_navigate') {
          return {
            status: 'success',
            data: {
              content: [{ type: 'text', text: JSON.stringify({ tabId: 201 }) }],
              opened_tab_ids: [201],
            },
          };
        }
        if (type === NativeMessageType.CALL_TOOL && payload?.name === 'get_windows_and_tabs') {
          windowsCalls.push({ profile, leasedTabs: payload.leasedTabs });
          if (profile === 'work') {
            return {
              status: 'success',
              data: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      windows: [
                        {
                          windowId: 45,
                          tabs: [
                            { tabId: 123, url: 'https://example.com/', title: 'Example' },
                            { tabId: 201, url: 'https://docs.example.com/', title: 'Docs' },
                          ],
                        },
                      ],
                    }),
                  },
                ],
              },
            };
          }
          return {
            status: 'success',
            data: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    windows: [
                      {
                        windowId: 78,
                        tabs: [{ tabId: 456, url: 'https://personal.example.com/', title: 'Home' }],
                      },
                    ],
                  }),
                },
              ],
            },
          };
        }
        return { status: 'success', data: { content: [{ type: 'text', text: '{}' }] } };
      });

    try {
      // Session 1: both headers set -> opens a tracked tab in work and leases a tab in work.
      const sess1 = await initMcpSession(srv, {
        'X-MokuTab-Agent-Pane': ' w1:p3 ',
        'X-MokuTab-Agent-Session': '0b6f0c1e-0000-4000-8000-000000000000',
      });

      const navRes = await mcpPost(srv, sess1, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'chrome_navigate',
          arguments: { profile: 'work', url: 'https://docs.example.com/', newWindow: true },
        },
      }).expect(200);
      expect(navRes.body.result.isError).not.toBe(true);

      const leaseWorkRes = await mcpPost(srv, sess1, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'chrome_lease_tab',
          arguments: { profile: 'work', url: 'https://example.com/' },
        },
      }).expect(200);
      expect(leaseWorkRes.body.result.isError).not.toBe(true);

      // Session 2: empty/invalid headers -> stored as null; leases a tab in personal.
      const sess2 = await initMcpSession(srv, {
        'X-MokuTab-Agent-Pane': '   ',
        'X-MokuTab-Agent-Session': 'a'.repeat(201),
      });

      const leasePersonalRes = await mcpPost(srv, sess2, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'chrome_lease_tab',
          arguments: { profile: 'personal', url: 'https://personal.example.com/' },
        },
      }).expect(200);
      expect(leasePersonalRes.body.result.isError).not.toBe(true);

      // Tool result for chrome_list_profiles does not gain agent identity fields.
      const listed = await mcpPost(srv, sess1, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'chrome_list_profiles', arguments: {} },
      }).expect(200);
      const listPayload = JSON.parse(listed.body.result.content[0].text);
      expect(listPayload.agent_pane).toBeUndefined();
      expect(listPayload.agent_session).toBeUndefined();

      // Unfiltered GET /view/tabs covers both profiles.
      const allRes = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);

      expect(allRes.body.version).toBe(1);
      expect(allRes.body.tabs).toHaveLength(3);

      const leaseWork = allRes.body.tabs.find((t: any) => t.tab_id === 123);
      expect(leaseWork).toEqual({
        pane: 'w1:p3',
        session: '0b6f0c1e-0000-4000-8000-000000000000',
        mcp_session_started: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        profile: 'work',
        tab_id: 123,
        window_id: 45,
        url: 'https://example.com/',
        title: 'Example',
        kind: 'lease',
        since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        holder: {
          kind: 'agent',
          since: leaseWork.since,
        },
      });

      const openedWork = allRes.body.tabs.find((t: any) => t.tab_id === 201);
      expect(openedWork).toEqual({
        pane: 'w1:p3',
        session: '0b6f0c1e-0000-4000-8000-000000000000',
        mcp_session_started: leaseWork.mcp_session_started,
        profile: 'work',
        tab_id: 201,
        window_id: 45,
        url: 'https://docs.example.com/',
        title: 'Docs',
        kind: 'opened',
        since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        holder: {
          kind: 'agent',
          since: openedWork.since,
        },
      });

      const leasePersonal = allRes.body.tabs.find((t: any) => t.tab_id === 456);
      expect(leasePersonal).toMatchObject({
        pane: null,
        session: null,
        profile: 'personal',
        tab_id: 456,
        window_id: 78,
        url: 'https://personal.example.com/',
        title: 'Home',
        kind: 'lease',
        holder: { kind: 'agent' },
      });

      // get_windows_and_tabs preserved leasedTabs per profile so extension lease protection stays intact.
      expect(windowsCalls.find((c) => c.profile === 'work')?.leasedTabs).toEqual([123]);
      expect(windowsCalls.find((c) => c.profile === 'personal')?.leasedTabs).toEqual([456]);

      // Filter by ?pane= and ?session=.
      const byPane = await supertest(srv.getInstance().server)
        .get('/view/tabs?pane=w1:p3')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(byPane.body.tabs.map((t: any) => t.tab_id).sort()).toEqual([123, 201]);

      const bySession = await supertest(srv.getInstance().server)
        .get('/view/tabs?session=0b6f0c1e-0000-4000-8000-000000000000')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(bySession.body.tabs.map((t: any) => t.tab_id).sort()).toEqual([123, 201]);

      const noMatch = await supertest(srv.getInstance().server)
        .get('/view/tabs?pane=w1:p3&session=other')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(noMatch.body.tabs).toEqual([]);

      // Closing session 1 via DELETE /mcp drops its leased and opened tabs immediately.
      await supertest(srv.getInstance().server)
        .delete('/mcp')
        .set('mcp-session-id', sess1)
        .expect(200);

      const afterClose = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(afterClose.body.tabs.map((t: any) => t.tab_id)).toEqual([456]);

      // Even if a sweep retry restores an entry whose grace_until passed, session_closed keeps it hidden.
      const workLease = [...bridgeLeases.tabIdsIn('work')];
      expect(workLease).toEqual([123]);
      expect(bridgeTrackedTabs.has('work', 201)).toBe(true);
      await sweepBridgeTabs(Date.now() + 10 * 60 * 1000);
      const afterSweep = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(afterSweep.body.tabs.map((t: any) => t.tab_id)).toEqual([456]);
    } finally {
      connectedSpy.mockRestore();
      activeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });
});
