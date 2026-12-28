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
import * as http from 'node:http';
import * as os from 'os';
import * as path from 'path';
import supertest from 'supertest';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { Server as ServerClass } from './index';
import { profileRegistry } from './profile-registry';
import {
  clearViewerTabsCache,
  isValidBearerToken,
  isViewPath,
  isViewTokenFile,
  writeViewToken,
} from './viewer';
import { sanitizeAgentId } from '../mcp/agent-identity';
import { resetBridgeTabHygiene, sweepBridgeTabs } from '../mcp/tab-hygiene';
import { bridgeLeases, bridgeTrackedTabs, newLeaseId } from '../mcp/tab-leases';
import { watchManager } from '../mcp/watch-instance';
import * as updateChecker from '../update-checker';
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

describe('isValidBearerToken', () => {
  const token = 'a'.repeat(64);

  test('accepts exact token with Bearer or lower-case bearer scheme', () => {
    expect(isValidBearerToken(`Bearer ${token}`, token)).toBe(true);
    expect(isValidBearerToken(`bearer ${token}`, token)).toBe(true);
  });

  test('rejects null expected, missing header, wrong scheme, length mismatch, or wrong token', () => {
    expect(isValidBearerToken(`Bearer ${token}`, null)).toBe(false);
    expect(isValidBearerToken(undefined, token)).toBe(false);
    expect(isValidBearerToken('', token)).toBe(false);
    expect(isValidBearerToken(`Basic ${token}`, token)).toBe(false);
    expect(isValidBearerToken(`Bearer ${token} extra`, token)).toBe(false);
    expect(isValidBearerToken(`Bearer ${token.slice(0, 63)}`, token)).toBe(false);
    expect(isValidBearerToken(`Bearer ${token}0`, token)).toBe(false);
    expect(isValidBearerToken(`Bearer ${'b'.repeat(64)}`, token)).toBe(false);
  });
});

describe('isViewPath', () => {
  test('matches raw, repeated-slash, and percent-encoded /view paths', () => {
    expect(isViewPath('/view/tabs')).toBe(true);
    expect(isViewPath('/view/tabs?pane=w1:p3')).toBe(true);
    expect(isViewPath('/%76iew/tabs')).toBe(true);
    expect(isViewPath('/%76%69%65%77/tabs')).toBe(true);
    expect(isViewPath('//view/tabs')).toBe(true);
    expect(isViewPath('/ping')).toBe(false);
    expect(isViewPath('/mcp')).toBe(false);
    expect(isViewPath('/%ZZ')).toBe(false);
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

  const parseMcpResult = (
    response: { headers: Record<string, any>; text: string; body: any },
    id: number,
  ) => {
    const ct = String(response.headers['content-type'] || '');
    if (ct.includes('text/event-stream')) {
      for (const line of response.text.split(/\r?\n/)) {
        if (!line.startsWith('data: ')) continue;
        const payload = line.slice('data: '.length).trim();
        if (!payload) continue;
        try {
          const parsed = JSON.parse(payload);
          if (parsed.id === id) return parsed;
        } catch {
          // Ignore partial lines.
        }
      }
      return null;
    }
    return response.body;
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

    srv = new ServerClass();
    await srv.start(0, {} as any);
    activeToken = fs.readFileSync(tokenFile, 'utf8');
  });

  beforeEach(() => {
    clearViewerTabsCache();
    resetBridgeTabHygiene();
    errorSpy.mockClear();
    logSpy.mockClear();
  });

  afterEach(() => {
    clearViewerTabsCache();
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
      expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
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
      // Restore active token file for subsequent tests on srv.
      fs.writeFileSync(tokenFile, activeToken, { mode: 0o600 });
    }
  });

  test('writeViewToken removes stale token on failure, logs once on Server.start, and retries win32 EPERM/EBUSY', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-token-fail-'));
    try {
      const target = path.join(dir, 'view-token');
      fs.writeFileSync(target, 'stale-token-from-earlier-run');

      expect(() =>
        writeViewToken({
          env: { MOKUTAB_DATA_DIR: dir },
          renameSync: () => {
            const err: any = new Error('disk full');
            err.code = 'ENOSPC';
            throw err;
          },
        }),
      ).toThrow('disk full');
      // Stale token file must be gone after failure.
      expect(fs.existsSync(target)).toBe(false);

      // win32 EPERM / EBUSY retries once and succeeds.
      let calls = 0;
      const retriedToken = writeViewToken({
        env: { MOKUTAB_DATA_DIR: dir },
        platform: 'win32',
        renameSync: (from, to) => {
          calls += 1;
          if (calls === 1) {
            const err: any = new Error('busy');
            err.code = 'EBUSY';
            throw err;
          }
          fs.renameSync(from, to);
        },
      });
      expect(calls).toBe(2);
      expect(fs.readFileSync(target, 'utf8')).toBe(retriedToken);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Server.start logs one line without token on write failure and /view/tabs answers 401', async () => {
    const prev = process.env.MOKUTAB_DATA_DIR;
    // Point MOKUTAB_DATA_DIR at a regular file so mkdirSync fails.
    const blockingFile = path.join(os.tmpdir(), `mokutab-not-a-dir-${process.pid}`);
    fs.writeFileSync(blockingFile, 'x');
    process.env.MOKUTAB_DATA_DIR = blockingFile;
    const failedSrv = new ServerClass();
    try {
      errorSpy.mockClear();
      await failedSrv.start(0, {} as any);
      const errLines = errorSpy.mock.calls.map((c) => c.map(String).join(' '));
      expect(errLines.filter((l) => l.includes('could not write view-token'))).toHaveLength(1);
      await supertest(failedSrv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(401);
    } finally {
      await failedSrv.stop();
      fs.rmSync(blockingFile, { force: true });
      if (prev === undefined) delete process.env.MOKUTAB_DATA_DIR;
      else process.env.MOKUTAB_DATA_DIR = prev;
    }
  });

  describe('POST /view/lease-target', () => {
    const post = () => supertest(srv.getInstance().server).post('/view/lease-target');
    const auth = () => post().set('Authorization', `Bearer ${activeToken}`);
    const lease = newLeaseId();
    const origin = 'https://1234567-sb1.app.netsuite.com';
    const data = { tabId: 123, exists: true, origin };
    const request = () => auth().send({ lease }).expect('Cache-Control', 'no-store').expect(200);
    beforeEach(() => {
      bridgeLeases.add({
        lease,
        profile: 'work',
        tabId: 123,
        windowId: 45,
        owner: 'first',
        created_at: 4,
        last_used: 5,
      });
    });

    test('requires a bearer, refuses browser origins and malformed or missing leases', async () => {
      await post().send({ lease }).expect(401);
      await auth().set('Origin', 'http://127.0.0.1:5173').send({ lease }).expect(403);
      await auth()
        .send({ lease: [lease] })
        .expect(400);
      await auth().send({}).expect(400);
      const unknown = await auth().send({ lease: newLeaseId() }).expect(200);
      expect(unknown.body.target).toBeNull();
    });

    test('reads the exact lease fresh without disclosing the lease, page details or refreshing its lifetime', async () => {
      const serial = jest.spyOn(profileRegistry, 'getConnectionSerial').mockReturnValue(7);
      const send = jest.spyOn(profileRegistry, 'sendRequest');
      try {
        for (const current of [origin, 'https://1234567.app.netsuite.com']) {
          send.mockResolvedValueOnce({
            status: 'success',
            data: { ...data, origin: current, title: 'private' },
          });
          const res = await request();
          expect(res.body).toEqual({
            version: 1,
            target: { profile: 'work', tab_id: 123, origin: current },
          });
          expect(send).toHaveBeenLastCalledWith(
            'work',
            { tabId: 123, origin_only: true },
            NativeMessageType.AGENT_TAB_INFO,
            3000,
          );
        }
        expect(send).toHaveBeenCalledTimes(2);
        expect(bridgeLeases.get(lease)?.last_used).toBe(5);
      } finally {
        send.mockRestore();
        serial.mockRestore();
      }
    });

    test('returns no target on timeout, old extension, malformed reply, reconnect or release', async () => {
      const serial = jest.spyOn(profileRegistry, 'getConnectionSerial').mockReturnValue(7);
      const send = jest.spyOn(profileRegistry, 'sendRequest');
      try {
        send.mockRejectedValueOnce(new Error('timeout'));
        expect((await request()).body.target).toBeNull();
        for (const reply of [
          { ...data, exists: false },
          { ...data, tabId: 456 },
          { tabId: 123, exists: true, url: origin },
          { ...data, origin: origin + '/private' },
          { ...data, origin: 'invalid' },
          { ...data, origin: 'file:///path' },
        ]) {
          send.mockResolvedValueOnce({ status: 'success', data: reply });
          expect((await request()).body.target).toBeNull();
        }
        serial.mockReturnValueOnce(6);
        send.mockResolvedValueOnce({ status: 'success', data });
        expect((await request()).body.target).toBeNull();
        send.mockImplementationOnce(async () => {
          bridgeLeases.delete(lease);
          return { status: 'success', data };
        });
        expect((await request()).body.target).toBeNull();
      } finally {
        send.mockRestore();
        serial.mockRestore();
      }
    });
  });

  test('GET /view/tabs returns 401 with identical body for missing, malformed, or wrong token', async () => {
    const httpReq = () => supertest(srv.getInstance().server);
    const missing = await httpReq().get('/view/tabs').expect(401);
    const wrong = await httpReq()
      .get('/view/tabs')
      .set('Authorization', `Bearer ${'0'.repeat(64)}`)
      .expect(401);
    const nonBearer = await httpReq()
      .get('/view/tabs')
      .set('Authorization', `Basic ${activeToken}`)
      .expect(401);

    expect(missing.body).toEqual({ error: 'unauthorized' });
    expect(wrong.body).toEqual(missing.body);
    expect(nonBearer.body).toEqual(missing.body);
  });

  test('any Origin header (including percent-encoded /%76iew/tabs) returns 403 even with a valid token', async () => {
    const origins = [
      'http://127.0.0.1:5173',
      `chrome-extension://${EXTENSION_IDS[0]}`,
      'https://evil.example',
      '',
    ];
    for (const reqPath of ['/view/tabs', '/%76iew/tabs']) {
      for (const origin of origins) {
        const res = await supertest(srv.getInstance().server)
          .get(reqPath)
          .set('Origin', origin)
          .set('Authorization', `Bearer ${activeToken}`)
          .expect(403);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
      }

      const preflight = await supertest(srv.getInstance().server)
        .options(reqPath)
        .set('Origin', 'http://127.0.0.1:12306')
        .set('Access-Control-Request-Method', 'GET')
        .expect(403);
      expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
    }

    await supertest(srv.getInstance().server)
      .get('/view/tabs')
      .set('Host', 'attacker.example:12306')
      .set('Authorization', `Bearer ${activeToken}`)
      .expect(403);
  });

  test('/view/* requests (including encoded paths) do not count as bridge MCP activity', async () => {
    const activitySpy = jest.spyOn(updateChecker, 'markMcpActivity').mockImplementation(() => {});
    try {
      await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      await supertest(srv.getInstance().server)
        .get('/%76iew/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      await supertest(srv.getInstance().server)
        .get('/%76iew/tabs')
        .set('Origin', 'http://127.0.0.1:5173')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(403);
      expect(activitySpy).not.toHaveBeenCalled();

      await initMcpSession(srv);
      expect(activitySpy).toHaveBeenCalledTimes(1);
    } finally {
      activitySpy.mockRestore();
    }
  });

  test('/file refuses view-token, a symlink or hard link to it, and its temp files, while serving normal files', async () => {
    const tmpFile = path.join(tmpDataDir, '.view-token.9999.abcdef123456.tmp');
    const linkFile = path.join(os.tmpdir(), `mokutab-token-link-${process.pid}`);
    const hardLinkFile = path.join(tmpDataDir, `token-hardlink-${process.pid}`);
    const okFile = path.join(tmpDataDir, 'note.txt');
    fs.writeFileSync(tmpFile, 'temp-secret');
    fs.writeFileSync(okFile, 'plain-note');
    let symlinkCreated = false;
    let hardLinkCreated = false;
    try {
      try {
        fs.symlinkSync(tokenFile, linkFile);
        symlinkCreated = true;
      } catch {
        // Symlink creation may require privilege on Windows.
      }
      try {
        fs.linkSync(tokenFile, hardLinkFile);
        hardLinkCreated = true;
      } catch {
        // Hard link creation may be unsupported on some filesystems.
      }

      const tokenRead = await supertest(srv.getInstance().server)
        .get('/file')
        .query({ path: tokenFile })
        .expect(403);
      expect(tokenRead.text).not.toContain(activeToken);

      const tmpRead = await supertest(srv.getInstance().server)
        .get('/file')
        .query({ path: tmpFile })
        .expect(403);
      expect(tmpRead.text).not.toContain('temp-secret');

      if (symlinkCreated) {
        expect(isViewTokenFile(linkFile)).toBe(true);
        const linkRead = await supertest(srv.getInstance().server)
          .get('/file')
          .query({ path: linkFile })
          .expect(403);
        expect(linkRead.text).not.toContain(activeToken);
      }

      expect(hardLinkCreated).toBe(true);
      if (hardLinkCreated) {
        expect(isViewTokenFile(hardLinkFile)).toBe(true);
        const hardLinkRead = await supertest(srv.getInstance().server)
          .get('/file')
          .query({ path: hardLinkFile })
          .expect(403);
        expect(hardLinkRead.text).not.toContain(activeToken);
      }

      const okRead = await supertest(srv.getInstance().server)
        .get('/file')
        .query({ path: okFile })
        .expect(200);
      expect(okRead.text).toBe('plain-note');
    } finally {
      fs.rmSync(tmpFile, { force: true });
      fs.rmSync(okFile, { force: true });
      if (symlinkCreated) fs.rmSync(linkFile, { force: true });
      if (hardLinkCreated) fs.rmSync(hardLinkFile, { force: true });
    }
  });

  test('GET /view/tabs rejects empty or repeated ?pane= and ?session= filters with 400 bad filter', async () => {
    for (const qs of [
      '?pane=',
      '?session=',
      '?pane=%20%20',
      '?pane=a&pane=b',
      '?session=a&session=b',
    ]) {
      const res = await supertest(srv.getInstance().server)
        .get(`/view/tabs${qs}`)
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(400);
      expect(res.body).toEqual({ error: 'bad filter' });
    }
  });

  test('identity headers reach leases and opened tabs, filter by pane/session, and leave tool results and last_used untouched', async () => {
    const windowsCalls: Array<{ profile: string; leasedTabs?: number[] }> = [];
    const connectedSpy = jest
      .spyOn(profileRegistry, 'getConnectedProfiles')
      .mockReturnValue(['work', 'personal']);
    const activeSpy = jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    const sendSpy = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (profile: string, payload: any, type: string) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          return {
            status: 'success',
            data: { tabId: profile === 'work' ? 123 : 456, windowId: profile === 'work' ? 45 : 78 },
          };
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
      expect(parseMcpResult(navRes, 2).result.isError).not.toBe(true);

      const leaseWorkRes = await mcpPost(srv, sess1, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'chrome_lease_tab',
          arguments: { profile: 'work', url: 'https://example.com/' },
        },
      }).expect(200);
      expect(parseMcpResult(leaseWorkRes, 3).result.isError).not.toBe(true);

      const sess2 = await initMcpSession(srv, {
        'X-MokuTab-Agent-Pane': '   ',
        'X-MokuTab-Agent-Session': 'a'.repeat(201),
      });

      await mcpPost(srv, sess2, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'chrome_lease_tab',
          arguments: { profile: 'personal', url: 'https://personal.example.com/' },
        },
      }).expect(200);

      const listed = await mcpPost(srv, sess1, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'chrome_list_profiles', arguments: {} },
      }).expect(200);
      const listPayload = JSON.parse(parseMcpResult(listed, 5).result.content[0].text);
      expect(listPayload.agent_pane).toBeUndefined();
      expect(listPayload.agent_session).toBeUndefined();

      const leaseBefore = bridgeLeases.findByTab('work', 123)!.last_used;
      const trackedBefore = bridgeTrackedTabs.ownedTabs(
        bridgeLeases.findByTab('work', 123)!.owner,
      )[0].last_used;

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
        holder: { kind: 'agent', since: leaseWork.since },
      });

      const openedWork = allRes.body.tabs.find((t: any) => t.tab_id === 201);
      expect(openedWork).toMatchObject({
        pane: 'w1:p3',
        session: '0b6f0c1e-0000-4000-8000-000000000000',
        mcp_session_started: leaseWork.mcp_session_started,
        profile: 'work',
        tab_id: 201,
        window_id: 45,
        url: 'https://docs.example.com/',
        title: 'Docs',
        kind: 'opened',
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
      });

      // Viewer polling must not refresh last_used of leases or tracked tabs.
      expect(bridgeLeases.findByTab('work', 123)!.last_used).toBe(leaseBefore);
      expect(
        bridgeTrackedTabs.ownedTabs(bridgeLeases.findByTab('work', 123)!.owner)[0].last_used,
      ).toBe(trackedBefore);

      // get_windows_and_tabs preserved leasedTabs per profile.
      expect(windowsCalls.find((c) => c.profile === 'work')?.leasedTabs).toEqual([123]);
      expect(windowsCalls.find((c) => c.profile === 'personal')?.leasedTabs).toEqual([456]);

      // ?pane= and ?session= filtering.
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
    } finally {
      connectedSpy.mockRestore();
      activeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  test('closed MCP sessions and swept closed entries drop out of GET /view/tabs', async () => {
    const connectedSpy = jest
      .spyOn(profileRegistry, 'getConnectedProfiles')
      .mockReturnValue(['work']);
    const activeSpy = jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    const sendSpy = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: string, payload: any, type: string) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          return { status: 'success', data: { tabId: 301, windowId: 10 } };
        }
        if (type === NativeMessageType.AGENT_TAB_INFO) {
          // Active tab in focused window forces safeAutoCloseTab to retry instead of closing.
          return {
            status: 'success',
            data: { exists: true, active: true, window_focused: true },
          };
        }
        if (type === NativeMessageType.CALL_TOOL && payload?.name === 'get_windows_and_tabs') {
          return {
            status: 'success',
            data: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    windows: [
                      {
                        windowId: 10,
                        tabs: [{ tabId: 301, url: 'https://a.example', title: 'A' }],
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
      const sess = await initMcpSession(srv, { 'X-MokuTab-Agent-Pane': 'w1:p5' });
      await mcpPost(srv, sess, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'chrome_lease_tab', arguments: { profile: 'work' } },
      }).expect(200);

      const beforeClose = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(beforeClose.body.tabs).toHaveLength(1);

      await supertest(srv.getInstance().server)
        .delete('/mcp')
        .set('mcp-session-id', sess)
        .expect(200);

      const afterClose = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(afterClose.body.tabs).toEqual([]);

      // Even after a sweep retry restores the entry without grace_until, session_closed hides it.
      await sweepBridgeTabs(Date.now() + 10 * 60 * 1000);
      expect(bridgeLeases.findByTab('work', 301)?.session_closed).toBe(true);
      const afterSweep = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(afterSweep.body.tabs).toEqual([]);
    } finally {
      connectedSpy.mockRestore();
      activeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  test('/sse identity headers reach leases in GET /view/tabs', async () => {
    const connectedSpy = jest
      .spyOn(profileRegistry, 'getConnectedProfiles')
      .mockReturnValue(['work']);
    const activeSpy = jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    const sendSpy = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: string, payload: any, type: string) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          return { status: 'success', data: { tabId: 777, windowId: 7 } };
        }
        if (type === NativeMessageType.CALL_TOOL && payload?.name === 'get_windows_and_tabs') {
          return {
            status: 'success',
            data: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    windows: [
                      {
                        windowId: 7,
                        tabs: [{ tabId: 777, url: 'https://sse.example/', title: 'SSE' }],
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

    const sseSrv = new ServerClass();
    let sseReq: http.ClientRequest | undefined;
    let sseRes: http.IncomingMessage | undefined;
    try {
      await sseSrv.start(0, {} as any);
      const sseToken = fs.readFileSync(tokenFile, 'utf8');
      const { port } = sseSrv.getInstance().server.address() as { port: number };

      let resolveEndpoint!: (ep: string) => void;
      const endpointPromise = new Promise<string>((resolve) => {
        resolveEndpoint = resolve;
      });
      sseRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
        sseReq = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/sse',
            method: 'GET',
            headers: {
              'X-MokuTab-Agent-Pane': 'w2:p9',
              'X-MokuTab-Agent-Session': 'sse-session-id',
            },
          },
          (res) => {
            let buf = '';
            res.on('data', (chunk: Buffer) => {
              buf += chunk.toString('utf8');
              const match = buf.match(/data:\s*(\/messages\?sessionId=[^\r\n]+)/);
              if (match) resolveEndpoint(match[1]);
            });
            res.on('error', () => {});
            resolve(res);
          },
        );
        sseReq.on('error', reject);
        sseReq.end();
      });
      sseReq.removeAllListeners('error');
      sseReq.on('error', () => {});

      const messagesPath = await endpointPromise;
      await supertest(sseSrv.getInstance().server)
        .post(messagesPath)
        .set('Content-Type', 'application/json')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'sse-test', version: '0.0.0' },
          },
        })
        .expect(202);
      await supertest(sseSrv.getInstance().server)
        .post(messagesPath)
        .set('Content-Type', 'application/json')
        .send({ jsonrpc: '2.0', method: 'notifications/initialized' })
        .expect(202);
      await supertest(sseSrv.getInstance().server)
        .post(messagesPath)
        .set('Content-Type', 'application/json')
        .send({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'chrome_lease_tab', arguments: { profile: 'work' } },
        })
        .expect(202);

      for (let i = 0; i < 30 && bridgeLeases.size === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(bridgeLeases.size).toBe(1);

      const viewRes = await supertest(sseSrv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${sseToken}`)
        .expect(200);
      expect(viewRes.body.tabs).toHaveLength(1);
      expect(viewRes.body.tabs[0]).toMatchObject({
        pane: 'w2:p9',
        session: 'sse-session-id',
        profile: 'work',
        tab_id: 777,
        url: 'https://sse.example/',
        title: 'SSE',
        kind: 'lease',
      });
    } finally {
      sseReq?.destroy();
      sseRes?.destroy();
      await sseSrv.stop();
      fs.writeFileSync(tokenFile, activeToken, { mode: 0o600 });
      connectedSpy.mockRestore();
      activeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  test('tabs missing from an answering profile are dropped, while non-answering/timed-out profiles keep null url and title', async () => {
    const connectedSpy = jest
      .spyOn(profileRegistry, 'getConnectedProfiles')
      .mockReturnValue(['work', 'slow']);
    const activeSpy = jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    const sendSpy = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (profile: string, payload: any, type: string) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          return {
            status: 'success',
            data: { tabId: profile === 'work' ? 10 : 20, windowId: profile === 'work' ? 1 : 2 },
          };
        }
        if (type === NativeMessageType.CALL_TOOL && payload?.name === 'get_windows_and_tabs') {
          if (profile === 'work') {
            // Live tab 10 is present, tab 999 (added directly below) is gone from Chrome.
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
                          tabs: [{ tabId: 10, url: 'https://ok.example', title: 'OK' }],
                        },
                      ],
                    }),
                  },
                ],
              },
            };
          }
          throw new Error('Request to profile "slow" timed out after 3000ms');
        }
        return { status: 'success', data: { content: [{ type: 'text', text: '{}' }] } };
      });

    try {
      const sess = await initMcpSession(srv, { 'X-MokuTab-Agent-Pane': 'w1:p6' });
      await mcpPost(srv, sess, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'chrome_lease_tab', arguments: { profile: 'work' } },
      }).expect(200);
      await mcpPost(srv, sess, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'chrome_lease_tab', arguments: { profile: 'slow' } },
      }).expect(200);

      // Add a pre-query tracked tab in work that is missing from work's live get_windows_and_tabs response.
      const owner = bridgeLeases.findByTab('work', 10)!.owner;
      const olderThanQuery = Date.now() - 1000;
      bridgeTrackedTabs.track('work', 999, owner, olderThanQuery, {
        pane: 'w1:p6',
        session: null,
        mcp_session_started: olderThanQuery,
      });

      const res = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);

      expect(res.body.tabs.map((t: any) => t.tab_id).sort((a: number, b: number) => a - b)).toEqual(
        [10, 20],
      );
      const slowTab = res.body.tabs.find((t: any) => t.tab_id === 20);
      expect(slowTab).toMatchObject({
        profile: 'slow',
        tab_id: 20,
        window_id: 2,
        url: null,
        title: null,
      });
    } finally {
      connectedSpy.mockRestore();
      activeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  test('single-flight coalesces parallel GET /view/tabs requests and caches per profile for 2 s', async () => {
    let queryCount = 0;
    let resolveQuery!: (val: any) => void;
    const connectedSpy = jest
      .spyOn(profileRegistry, 'getConnectedProfiles')
      .mockReturnValue(['work']);
    const activeSpy = jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    const sendSpy = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: string, payload: any, type: string) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          return { status: 'success', data: { tabId: 50, windowId: 5 } };
        }
        if (type === NativeMessageType.CALL_TOOL && payload?.name === 'get_windows_and_tabs') {
          queryCount += 1;
          return new Promise((resolve) => {
            resolveQuery = resolve;
          });
        }
        return { status: 'success', data: { content: [{ type: 'text', text: '{}' }] } };
      });

    try {
      const sess = await initMcpSession(srv, { 'X-MokuTab-Agent-Pane': 'w1:p7' });
      await mcpPost(srv, sess, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'chrome_lease_tab', arguments: { profile: 'work' } },
      }).expect(200);

      const reqA = supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`);
      const reqB = supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`);

      // Wait a tick for both requests to reach getProfileTabsCached before resolving.
      const pA = reqA.then((r) => r);
      const pB = reqB.then((r) => r);
      for (let i = 0; i < 20 && !resolveQuery; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(queryCount).toBe(1);
      resolveQuery({
        status: 'success',
        data: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                windows: [
                  { windowId: 5, tabs: [{ tabId: 50, url: 'https://c.example', title: 'C' }] },
                ],
              }),
            },
          ],
        },
      });

      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(resA.body.tabs).toHaveLength(1);
      expect(resB.body.tabs).toHaveLength(1);
      expect(queryCount).toBe(1);

      // Immediate third request within 2 s TTL hits cache with no extra extension call.
      const resC = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(resC.body.tabs).toHaveLength(1);
      expect(queryCount).toBe(1);
    } finally {
      connectedSpy.mockRestore();
      activeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  test('tabs leased or opened within the 2 s cache window after the cached snapshot are kept with null url and title', async () => {
    let queryCount = 0;
    let nextTabId = 50;
    const connectedSpy = jest
      .spyOn(profileRegistry, 'getConnectedProfiles')
      .mockReturnValue(['work']);
    const activeSpy = jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    const sendSpy = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile: string, payload: any, type: string) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          const tabId = nextTabId++;
          return { status: 'success', data: { tabId, windowId: 5 } };
        }
        if (type === NativeMessageType.CALL_TOOL && payload?.name === 'get_windows_and_tabs') {
          queryCount += 1;
          return {
            status: 'success',
            data: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    windows: [
                      {
                        windowId: 5,
                        tabs: [{ tabId: 50, url: 'https://first.example', title: 'First' }],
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
      const sess = await initMcpSession(srv, { 'X-MokuTab-Agent-Pane': 'w1:p8' });
      await mcpPost(srv, sess, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'chrome_lease_tab', arguments: { profile: 'work' } },
      }).expect(200);

      // Populate the 2 s cache with tab 50.
      const first = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(first.body.tabs.map((t: any) => t.tab_id)).toEqual([50]);
      expect(queryCount).toBe(1);

      // Ensure the second lease timestamp is strictly newer than the cached fetchedAt.
      await new Promise((r) => setTimeout(r, 15));

      // Lease tab 51 while the 2 s cache for work is still warm.
      await mcpPost(srv, sess, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'chrome_lease_tab', arguments: { profile: 'work' } },
      }).expect(200);

      const second = await supertest(srv.getInstance().server)
        .get('/view/tabs')
        .set('Authorization', `Bearer ${activeToken}`)
        .expect(200);
      expect(queryCount).toBe(1);
      expect(
        second.body.tabs.map((t: any) => t.tab_id).sort((a: number, b: number) => a - b),
      ).toEqual([50, 51]);
      const freshTab = second.body.tabs.find((t: any) => t.tab_id === 51);
      expect(freshTab).toMatchObject({
        profile: 'work',
        tab_id: 51,
        window_id: 5,
        url: null,
        title: null,
        kind: 'lease',
      });
    } finally {
      connectedSpy.mockRestore();
      activeSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });
});
