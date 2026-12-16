import {
  describe,
  expect,
  test,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  jest,
} from '@jest/globals';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'os';
import * as path from 'path';
import supertest from 'supertest';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import Server, { Server as ServerClass } from './index';
import { watchManager } from '../mcp/watch-instance';
import { liveMcpServerCount } from '../mcp/mcp-server';
import { bridgeLeases } from '../mcp/tab-leases';
import { profileActivity } from './profile-activity';
import { profileRegistry } from './profile-registry';
import { SERVER_NAME } from '../mcp/server-identity';
import { EXTENSION_IDS } from '../scripts/constant';

function parseSseJsonRpc(text: string): any[] {
  const messages: any[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue;
    const payload = line.slice('data: '.length).trim();
    if (!payload) continue;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // Ignore partial or non-JSON event data lines.
    }
  }
  return messages;
}

function parseMcpResponse(response: {
  headers: Record<string, any>;
  text: string;
  body: any;
}): any[] {
  const ct = String(response.headers['content-type'] || '');
  if (ct.includes('text/event-stream')) {
    return parseSseJsonRpc(response.text);
  }
  return Array.isArray(response.body) ? response.body : [response.body];
}

describe('server tests', () => {
  beforeAll(async () => {
    await Server.getInstance().ready();
  });

  afterAll(async () => {
    await Server.stop();
  });

  test('GET /ping should return correct response', async () => {
    const response = await supertest(Server.getInstance().server)
      .get('/ping')
      .expect(200)
      .expect('Content-Type', /json/);

    expect(response.body).toEqual({
      status: 'ok',
      message: 'pong',
    });
  });

  test('POST /mcp initialize should return a JSON-RPC response as text/event-stream by default', async () => {
    const response = await supertest(Server.getInstance().server)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: {
            name: 'codex-regression-test',
            version: '0.0.0',
          },
        },
      })
      .expect(200)
      .expect('Content-Type', /text\/event-stream/);

    expect(parseSseJsonRpc(response.text)[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: SERVER_NAME,
        },
      },
    });
    expect(response.headers['mcp-session-id']).toBeTruthy();
  });

  test('POST /mcp pins and locks the session to the profile its header names', async () => {
    const post = (sessionId: string | null, body: object, profile?: string) => {
      let req = supertest(Server.getInstance().server)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json');
      if (sessionId) req = req.set('mcp-session-id', sessionId);
      if (profile) req = req.set('x-mokutab-session-profile', profile);
      return req.send(body);
    };
    const init = await post(
      null,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 't', version: '0' },
        },
      },
      'agent',
    ).expect(200);
    const sessionId = init.headers['mcp-session-id'];
    const listed = await post(sessionId, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'chrome_list_profiles', arguments: {} },
    }).expect(200);
    const listedMsg = parseMcpResponse(listed).find((m) => m.id === 2);
    const payload = JSON.parse(listedMsg.result.content[0].text);
    expect(payload.session_profile).toBe('agent');
    expect(payload.session_locked).toBe(true);
  });

  test('POST /mcp x-mokutab-json-response opts a session into application/json while default stays SSE', async () => {
    const postInit = (jsonHeader?: string) => {
      let req = supertest(Server.getInstance().server)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json');
      if (jsonHeader !== undefined) req = req.set('x-mokutab-json-response', jsonHeader);
      return req.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'json-optout-test', version: '0.0.0' },
        },
      });
    };

    const postCall = (sessionId: string, id: number, extraHeaders?: Record<string, string>) => {
      let req = supertest(Server.getInstance().server)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .set('mcp-session-id', sessionId);
      for (const [k, v] of Object.entries(extraHeaders ?? {})) {
        req = req.set(k, v);
      }
      return req.send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'chrome_list_profiles', arguments: {} },
      });
    };

    for (const val of ['1', 'true', 'TRUE']) {
      const res = await postInit(val)
        .expect(200)
        .expect('Content-Type', /application\/json/);
      expect(res.body.id).toBe(1);
      expect(res.body.result.serverInfo.name).toBe(SERVER_NAME);

      const sessionId = res.headers['mcp-session-id'];
      // Session stays pinned to JSON mode even if a later POST sends a different header.
      const callRes = await postCall(sessionId, 2, { 'x-mokutab-json-response': '0' })
        .expect(200)
        .expect('Content-Type', /application\/json/);
      expect(callRes.body.id).toBe(2);
      const listed = JSON.parse(callRes.body.result.content[0].text);
      expect(Array.isArray(listed.connected_profiles)).toBe(true);
    }

    for (const val of ['0', '', 'yes', undefined]) {
      const res = await postInit(val)
        .expect(200)
        .expect('Content-Type', /text\/event-stream/);
      expect(parseSseJsonRpc(res.text)[0].id).toBe(1);

      const sessionId = res.headers['mcp-session-id'];
      const callRes = await postCall(sessionId, 2)
        .expect(200)
        .expect('Content-Type', /text\/event-stream/);
      const callMsg = parseSseJsonRpc(callRes.text).find((m) => m.id === 2);
      expect(callMsg).toBeDefined();
      const listed = JSON.parse(callMsg.result.content[0].text);
      expect(Array.isArray(listed.connected_profiles)).toBe(true);
    }
  });

  test('POST /mcp streams notifications/progress over SSE before the final tool result', async () => {
    class SlowTempProfileSocket extends EventEmitter {
      public closed = false;
      send(raw: string): void {
        const msg = JSON.parse(raw);
        if (!msg.requestId) return;
        setTimeout(() => {
          if (this.closed) return;
          this.emit(
            'message',
            Buffer.from(
              JSON.stringify({
                responseToRequestId: msg.requestId,
                payload: {
                  status: 'success',
                  data: { content: [{ type: 'text', text: JSON.stringify({ slow: 'done' }) }] },
                },
              }),
            ),
          );
        }, 65);
      }
    }

    const workSock = new SlowTempProfileSocket();
    profileRegistry.register('work', workSock);
    profileActivity.resetForTest();

    const realSetInterval = global.setInterval;
    const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((
      fn: (...args: any[]) => void,
      ms?: number,
      ...args: any[]
    ) => {
      const effectiveMs = ms === 30_000 ? 25 : ms;
      return realSetInterval(fn, effectiveMs, ...args);
    }) as typeof setInterval);

    try {
      const init = await supertest(Server.getInstance().server)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'http-progress-test', version: '0.0.0' },
          },
        })
        .expect(200);
      const sessionId = init.headers['mcp-session-id'];

      const callRes = await supertest(Server.getInstance().server)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .set('mcp-session-id', sessionId)
        .send({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'get_windows_and_tabs',
            arguments: { profile: 'work' },
            _meta: { progressToken: 'http-tok' },
          },
        })
        .expect(200)
        .expect('Content-Type', /text\/event-stream/);

      const events = parseSseJsonRpc(callRes.text);
      const progressIdx = events.findIndex((m) => m.method === 'notifications/progress');
      const resultIdx = events.findIndex((m) => m.id === 2);

      expect(progressIdx).toBeGreaterThanOrEqual(0);
      expect(resultIdx).toBeGreaterThan(progressIdx);
      expect(events[progressIdx]).toMatchObject({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: {
          progressToken: 'http-tok',
          progress: 1,
        },
      });
      expect(JSON.parse(events[resultIdx].result.content[0].text)).toEqual({ slow: 'done' });
    } finally {
      intervalSpy.mockRestore();
      workSock.closed = true;
      workSock.emit('close');
      profileActivity.resetForTest();
    }
  });

  test('POST /mcp reads x-mokutab-inventory and skips last_call_at only for 1/true', async () => {
    class TempProfileSocket extends EventEmitter {
      public sent: Array<{ type: string; payload: any; requestId?: string }> = [];
      public closed = false;
      send(raw: string): void {
        const msg = JSON.parse(raw);
        this.sent.push(msg);
        if (!msg.requestId) return;
        queueMicrotask(() => {
          if (this.closed) return;
          this.emit(
            'message',
            Buffer.from(
              JSON.stringify({
                responseToRequestId: msg.requestId,
                payload: { status: 'success', data: { content: [{ type: 'text', text: 'tabs' }] } },
              }),
            ),
          );
        });
      }
    }

    const workSock = new TempProfileSocket();
    profileRegistry.register('work', workSock);
    profileActivity.resetForTest();

    const post = (sessionId: string | null, body: object, inventoryHeader?: string) => {
      let req = supertest(Server.getInstance().server)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json');
      if (sessionId) req = req.set('mcp-session-id', sessionId);
      if (inventoryHeader !== undefined) req = req.set('x-mokutab-inventory', inventoryHeader);
      return req.send(body);
    };

    const initBody = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'inv-test', version: '0.0.0' },
      },
    };

    try {
      for (const value of ['1', 'true', 'TRUE']) {
        const init = await post(null, initBody, value).expect(200);
        const sessionId = init.headers['mcp-session-id'];
        const listedRes = await post(sessionId, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'chrome_list_profiles', arguments: {} },
        }).expect(200);
        const listed = JSON.parse(
          parseMcpResponse(listedRes).find((m) => m.id === 2).result.content[0].text,
        );
        expect(listed.inventory_session).toBe(true);

        await post(sessionId, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'get_windows_and_tabs', arguments: { profile: 'work' } },
        }).expect(200);
        expect(profileActivity.snapshot().last_call_at).toEqual({});
      }

      expect(
        workSock.sent.filter(
          (m) =>
            m.type === NativeMessageType.CALL_TOOL && m.payload?.name === 'get_windows_and_tabs',
        ),
      ).toHaveLength(3);

      for (const value of ['0', '', 'yes', undefined]) {
        profileActivity.resetForTest();
        const init = await post(null, initBody, value).expect(200);
        const sessionId = init.headers['mcp-session-id'];
        const listedRes = await post(sessionId, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'chrome_list_profiles', arguments: {} },
        }).expect(200);
        const listed = JSON.parse(
          parseMcpResponse(listedRes).find((m) => m.id === 2).result.content[0].text,
        );
        expect('inventory_session' in listed).toBe(false);

        await post(sessionId, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'get_windows_and_tabs', arguments: { profile: 'work' } },
        }).expect(200);
        expect(typeof profileActivity.snapshot().last_call_at.work).toBe('string');
      }
    } finally {
      workSock.closed = true;
      workSock.emit('close');
      profileActivity.resetForTest();
    }
  });

  test('GET /sse reads x-mokutab-inventory header for new SSE MCP sessions', async () => {
    const prevChromePort = process.env.CHROME_MCP_PORT;
    const prevMcpPort = process.env.MCP_HTTP_PORT;
    const initSpy = jest.spyOn(watchManager, 'init').mockImplementation(() => undefined);
    const flushSpy = jest.spyOn(watchManager, 'flush').mockImplementation(() => undefined);

    const srv = new ServerClass();
    let sseReq: http.ClientRequest | undefined;
    let sseRes: http.IncomingMessage | undefined;

    try {
      await srv.start(0, {} as any);
      const { port } = srv.getInstance().server.address() as { port: number };

      let resolveEndpoint!: (endpoint: string) => void;
      const endpointPromise = new Promise<string>((resolve) => {
        resolveEndpoint = resolve;
      });
      let resolveListReply!: (payload: any) => void;
      const listReplyPromise = new Promise<any>((resolve) => {
        resolveListReply = resolve;
      });

      sseRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
        sseReq = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/sse',
            method: 'GET',
            headers: { 'x-mokutab-inventory': 'true' },
          },
          (res) => {
            let buf = '';
            res.on('data', (chunk: Buffer) => {
              buf += chunk.toString('utf8');
              const endpointMatch = buf.match(/data:\s*(\/messages\?sessionId=[^\r\n]+)/);
              if (endpointMatch) resolveEndpoint(endpointMatch[1]);
              for (const line of buf.split(/\r?\n/)) {
                if (!line.startsWith('data: {')) continue;
                try {
                  const parsed = JSON.parse(line.slice('data: '.length));
                  if (parsed.id === 2) resolveListReply(parsed);
                } catch {
                  // partial JSON chunk
                }
              }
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
      const postMessage = (body: object): Promise<number> =>
        new Promise((resolve, reject) => {
          const payload = JSON.stringify(body);
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: messagesPath,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode ?? 0));
            },
          );
          req.on('error', reject);
          req.write(payload);
          req.end();
        });

      expect(
        await postMessage({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'sse-inv-test', version: '0.0.0' },
          },
        }),
      ).toBe(202);
      expect(
        await postMessage({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      ).toBe(202);
      expect(
        await postMessage({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'chrome_list_profiles', arguments: {} },
        }),
      ).toBe(202);

      const listMsg = await listReplyPromise;
      const listed = JSON.parse(listMsg.result.content[0].text);
      expect(listed.inventory_session).toBe(true);
    } finally {
      sseReq?.destroy();
      sseRes?.destroy();
      if (srv.isRunning) {
        await srv.stop();
      }
      initSpy.mockRestore();
      flushSpy.mockRestore();
      if (prevChromePort === undefined) delete process.env.CHROME_MCP_PORT;
      else process.env.CHROME_MCP_PORT = prevChromePort;
      if (prevMcpPort === undefined) delete process.env.MCP_HTTP_PORT;
      else process.env.MCP_HTTP_PORT = prevMcpPort;
    }
  });

  test('GET /sse delivers notifications/progress events before the final tool result', async () => {
    class SlowSseProfileSocket extends EventEmitter {
      public closed = false;
      send(raw: string): void {
        const msg = JSON.parse(raw);
        if (!msg.requestId) return;
        setTimeout(() => {
          if (this.closed) return;
          this.emit(
            'message',
            Buffer.from(
              JSON.stringify({
                responseToRequestId: msg.requestId,
                payload: {
                  status: 'success',
                  data: { content: [{ type: 'text', text: JSON.stringify({ sse: 'ok' }) }] },
                },
              }),
            ),
          );
        }, 65);
      }
    }

    const workSock = new SlowSseProfileSocket();
    profileRegistry.register('work', workSock);
    profileActivity.resetForTest();

    const prevChromePort = process.env.CHROME_MCP_PORT;
    const prevMcpPort = process.env.MCP_HTTP_PORT;
    const initSpy = jest.spyOn(watchManager, 'init').mockImplementation(() => undefined);
    const flushSpy = jest.spyOn(watchManager, 'flush').mockImplementation(() => undefined);
    const realSetInterval = global.setInterval;
    const intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((
      fn: (...args: any[]) => void,
      ms?: number,
      ...args: any[]
    ) => {
      const effectiveMs = ms === 30_000 ? 25 : ms;
      return realSetInterval(fn, effectiveMs, ...args);
    }) as typeof setInterval);

    const srv = new ServerClass();
    let sseReq: http.ClientRequest | undefined;
    let sseRes: http.IncomingMessage | undefined;

    try {
      await srv.start(0, {} as any);
      const { port } = srv.getInstance().server.address() as { port: number };

      let resolveEndpoint!: (endpoint: string) => void;
      const endpointPromise = new Promise<string>((resolve) => {
        resolveEndpoint = resolve;
      });
      const sseEvents: any[] = [];
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      sseRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
        sseReq = http.request({ host: '127.0.0.1', port, path: '/sse', method: 'GET' }, (res) => {
          let buf = '';
          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            const endpointMatch = buf.match(/data:\s*(\/messages\?sessionId=[^\r\n]+)/);
            if (endpointMatch) resolveEndpoint(endpointMatch[1]);
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.startsWith('data: {')) continue;
              try {
                const parsed = JSON.parse(line.slice('data: '.length));
                sseEvents.push(parsed);
                if (parsed.id === 2) resolveDone();
              } catch {
                // Ignore partial JSON chunk.
              }
            }
          });
          res.on('error', () => {});
          resolve(res);
        });
        sseReq.on('error', reject);
        sseReq.end();
      });
      sseReq.removeAllListeners('error');
      sseReq.on('error', () => {});

      const messagesPath = await endpointPromise;
      const postMessage = (body: object): Promise<number> =>
        new Promise((resolve, reject) => {
          const payload = JSON.stringify(body);
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: messagesPath,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode ?? 0));
            },
          );
          req.on('error', reject);
          req.write(payload);
          req.end();
        });

      await postMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'sse-progress-test', version: '0.0.0' },
        },
      });
      await postMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await postMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'get_windows_and_tabs',
          arguments: { profile: 'work' },
          _meta: { progressToken: 'sse-tok' },
        },
      });

      await donePromise;
      const progressIdx = sseEvents.findIndex((m) => m.method === 'notifications/progress');
      const resultIdx = sseEvents.findIndex((m) => m.id === 2);
      expect(progressIdx).toBeGreaterThanOrEqual(0);
      expect(resultIdx).toBeGreaterThan(progressIdx);
      expect(sseEvents[progressIdx]).toMatchObject({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: {
          progressToken: 'sse-tok',
          progress: 1,
        },
      });
      expect(JSON.parse(sseEvents[resultIdx].result.content[0].text)).toEqual({ sse: 'ok' });
    } finally {
      intervalSpy.mockRestore();
      sseReq?.destroy();
      sseRes?.destroy();
      workSock.closed = true;
      workSock.emit('close');
      profileActivity.resetForTest();
      if (srv.isRunning) {
        await srv.stop();
      }
      initSpy.mockRestore();
      flushSpy.mockRestore();
      if (prevChromePort === undefined) delete process.env.CHROME_MCP_PORT;
      else process.env.CHROME_MCP_PORT = prevChromePort;
      if (prevMcpPort === undefined) delete process.env.MCP_HTTP_PORT;
      else process.env.MCP_HTTP_PORT = prevMcpPort;
    }
  });

  test('POST /mcp with an invalid session should return a JSON-RPC error', async () => {
    const response = await supertest(Server.getInstance().server)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .set('mcp-session-id', 'stale-session')
      .send({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'chrome_list_profiles',
          arguments: {},
        },
      })
      .expect(404)
      .expect('Content-Type', /application\/json/);

    expect(response.body).toEqual({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Session not found',
      },
      id: null,
    });
  });

  test('GET /ws-client should register the accepted WebSocket for the requested profile', async () => {
    const registerSpy = jest.spyOn(profileRegistry, 'register').mockImplementation(() => undefined);
    let ws: { close: () => void } | undefined;

    try {
      ws = await (Server.getInstance() as any).injectWS('/ws-client?profile=probe');

      expect(registerSpy).toHaveBeenCalledWith(
        'probe',
        expect.objectContaining({
          close: expect.any(Function),
          on: expect.any(Function),
          send: expect.any(Function),
        }),
      );
    } finally {
      ws?.close();
      registerSpy.mockRestore();
    }
  });

  test('GET /ws-client refuses any other origin with a 403 at the upgrade, and logs it', async () => {
    const registerSpy = jest.spyOn(profileRegistry, 'register').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const upgrade = (headers: Record<string, string>) =>
      (Server.getInstance() as any).injectWS('/ws-client?profile=personal', { headers });
    try {
      for (const origin of [
        'http://127.0.0.1.attacker.tld',
        'chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh',
        // Local pages may use the HTTP routes, never the profile socket.
        'http://127.0.0.1:5173',
        // Upstream's Web Store id is not ours any more.
        'chrome-extension://hbdgbgagpkpjffpklnamcljpakneikee',
      ]) {
        // Refused before the upgrade: the client gets an error, not an open socket.
        await expect(upgrade({ origin })).rejects.toThrow('Unexpected server response: 403');
      }
      expect(registerSpy).not.toHaveBeenCalled();
      const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
      // Foreign origins stop at the guard every route has...
      expect(logged).toMatch(
        /\[bridge\] refused GET \/ws-client: origin "http:\/\/127\.0\.0\.1\.attacker\.tld" not allowed/,
      );
      // ...a local page passes it, and the socket's own rule refuses it.
      expect(logged).toMatch(
        /\[bridge\] refused a \/ws-client upgrade from origin "http:\/\/127\.0\.0\.1:5173"/,
      );

      const ours = await upgrade({ origin: `chrome-extension://${EXTENSION_IDS[0]}` });
      ours.close();
      const noOrigin = await upgrade({});
      noOrigin.close();
      expect(registerSpy).toHaveBeenCalledTimes(2);
    } finally {
      registerSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  describe('every HTTP route refuses a foreign origin or host before it runs', () => {
    const http = () => supertest(Server.getInstance().server);
    const initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'guard-test', version: '0.0.0' },
      },
    };
    let errorSpy: { mock: { calls: unknown[][] }; mockRestore: () => void };
    let file: string;

    beforeAll(() => {
      file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-')), 'secret.txt');
      fs.writeFileSync(file, 'top secret');
    });

    beforeEach(() => {
      errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    test('a DNS-rebinding Host is refused, with or without an Origin', async () => {
      for (const host of ['attacker.example:12306', 'attacker.example', '127.0.0.1.attacker.tld']) {
        await http().get('/ping').set('Host', host).expect(403);
        const mcp = await http()
          .post('/mcp')
          .set('Host', host)
          .set('Origin', `http://${host}`)
          .set('Accept', 'application/json, text/event-stream')
          .set('Content-Type', 'application/json')
          .send(initialize);
        expect(mcp.status).toBe(403);
      }
      expect(errorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(
        /\[bridge\] refused GET \/ping: host "attacker\.example:12306" not allowed/,
      );
    });

    test('a local host name on another port is refused', async () => {
      await http().get('/ping').set('Host', '127.0.0.1:1').expect(403);
    });

    test('a foreign Origin is refused on /mcp and /file; the route never runs', async () => {
      const mcp = await http()
        .post('/mcp')
        .set('Origin', 'https://evil.example')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .send(initialize);
      expect(mcp.status).toBe(403);
      expect(mcp.headers['mcp-session-id']).toBeUndefined();

      const read = await http()
        .get('/file')
        .query({ path: file })
        .set('Origin', 'chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh');
      expect(read.status).toBe(403);
      expect(read.text).not.toContain('top secret');
    });

    test('a local client (no Origin, the right Host) and the extension still get through', async () => {
      // supertest sends Host 127.0.0.1:<the port it listens on>, and no Origin:
      // what Claude Code's HTTP client and watch-wait send.
      await http().get('/ping').expect(200);
      const mcp = await http()
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .send(initialize);
      expect(mcp.status).toBe(200);

      const read = await http()
        .get('/file')
        .query({ path: file })
        .set('Origin', `chrome-extension://${EXTENSION_IDS[0]}`);
      expect(read.status).toBe(200);
      expect(read.text).toBe('top secret');
    });

    test('/file takes only the extension or no Origin, never a local page', async () => {
      const page = await http()
        .get('/file')
        .query({ path: file })
        .set('Origin', 'http://127.0.0.1:5173');
      expect(page.status).toBe(403);
      expect(page.text).not.toContain('top secret');
      expect(errorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(
        /\[bridge\] refused a \/file read from origin "http:\/\/127\.0\.0\.1:5173"/,
      );
      // The same local page may still use the other routes.
      await http().get('/ping').set('Origin', 'http://127.0.0.1:5173').expect(200);

      const extension = await http()
        .get('/file')
        .query({ path: file })
        .set('Origin', `chrome-extension://${EXTENSION_IDS[0]}`);
      expect(extension.status).toBe(200);
      expect(extension.text).toBe('top secret');

      const noOrigin = await http().get('/file').query({ path: file });
      expect(noOrigin.status).toBe(200);
      expect(noOrigin.text).toBe('top secret');
    });

    test('localhost on the bridge port is the same bridge', async () => {
      const server = Server.getInstance().server;
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      try {
        const port = (server.address() as { port: number }).port;
        await supertest(server).get('/ping').set('Host', `localhost:${port}`).expect(200);
        await supertest(server).get('/ping').set('Host', `127.0.0.1:${port}`).expect(200);
        await supertest(server)
          .get('/ping')
          .set('Host', `localhost:${port + 1}`)
          .expect(403);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  test('CORS answers a preflight only for allowed origins', async () => {
    const preflight = (origin: string) =>
      supertest(Server.getInstance().server)
        .options('/mcp')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type');

    const local = await preflight('http://127.0.0.1:12306');
    expect(local.headers['access-control-allow-origin']).toBe('http://127.0.0.1:12306');

    const ours = await preflight(`chrome-extension://${EXTENSION_IDS[0]}`);
    expect(ours.headers['access-control-allow-origin']).toBe(
      `chrome-extension://${EXTENSION_IDS[0]}`,
    );

    for (const origin of [
      'http://127.0.0.1.attacker.tld',
      'chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh',
    ]) {
      const refused = await preflight(origin);
      expect(refused.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  test('stop() resolves quickly while clients hold open SSE, keep-alive, and raw connections', async () => {
    const prevChromePort = process.env.CHROME_MCP_PORT;
    const prevMcpPort = process.env.MCP_HTTP_PORT;
    const initSpy = jest.spyOn(watchManager, 'init').mockImplementation(() => undefined);
    const flushSpy = jest.spyOn(watchManager, 'flush').mockImplementation(() => undefined);

    const srv = new ServerClass();
    const agent = new http.Agent({ keepAlive: true });
    let sseReq: http.ClientRequest | undefined;
    let sseRes: http.IncomingMessage | undefined;
    let keepAliveReq: http.ClientRequest | undefined;
    let rawSocket: net.Socket | undefined;

    try {
      await srv.start(0, {} as any);
      const addr = srv.getInstance().server.address() as { port: number };
      const port = addr.port;

      // 1. Open SSE stream that stays open indefinitely.
      sseRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
        sseReq = http.request({ host: '127.0.0.1', port, path: '/sse', method: 'GET' }, (res) => {
          res.on('error', () => {});
          resolve(res);
        });
        sseReq.on('error', reject);
        sseReq.end();
      });
      // Replace reject handler with no-op once connected so forced close does not surface.
      sseReq.removeAllListeners('error');
      sseReq.on('error', () => {});
      expect(sseRes.statusCode).toBe(200);

      // 2. Idle HTTP keep-alive connection held open in the agent pool.
      await new Promise<void>((resolve, reject) => {
        keepAliveReq = http.request(
          { host: '127.0.0.1', port, path: '/ping', method: 'GET', agent },
          (res) => {
            res.on('error', () => {});
            res.resume();
            res.on('end', () => resolve());
          },
        );
        keepAliveReq.on('socket', (sock) => {
          sock.on('error', () => {});
        });
        keepAliveReq.on('error', reject);
        keepAliveReq.end();
      });

      // 3. Raw TCP socket that stays open without sending an HTTP request.
      rawSocket = await new Promise<net.Socket>((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => resolve(sock));
        sock.on('error', reject);
      });
      rawSocket.removeAllListeners('error');
      rawSocket.on('error', () => {});

      const started = Date.now();
      await srv.stop();
      const elapsedMs = Date.now() - started;

      expect(srv.isRunning).toBe(false);
      expect(elapsedMs).toBeLessThan(2000);
    } finally {
      sseReq?.destroy();
      sseRes?.destroy();
      keepAliveReq?.destroy();
      rawSocket?.destroy();
      agent.destroy();
      if (srv.isRunning) {
        await srv.stop();
      }
      initSpy.mockRestore();
      flushSpy.mockRestore();
      if (prevChromePort === undefined) {
        delete process.env.CHROME_MCP_PORT;
      } else {
        process.env.CHROME_MCP_PORT = prevChromePort;
      }
      if (prevMcpPort === undefined) {
        delete process.env.MCP_HTTP_PORT;
      } else {
        process.env.MCP_HTTP_PORT = prevMcpPort;
      }
    }
  });

  test('stop() closes open MCP transports, fires router onclose, and ends the client stream cleanly', async () => {
    const prevChromePort = process.env.CHROME_MCP_PORT;
    const prevMcpPort = process.env.MCP_HTTP_PORT;
    const initSpy = jest.spyOn(watchManager, 'init').mockImplementation(() => undefined);
    const flushSpy = jest.spyOn(watchManager, 'flush').mockImplementation(() => undefined);
    const markClosedSpy = jest.spyOn(bridgeLeases, 'markSessionClosed');

    const srv = new ServerClass();
    const baselineServers = liveMcpServerCount();
    let sseReq: http.ClientRequest | undefined;
    let sseRes: http.IncomingMessage | undefined;

    try {
      await srv.start(0, {} as any);
      const { port } = srv.getInstance().server.address() as { port: number };

      let sseEnded = false;
      const sseErrors: Error[] = [];
      let resolveEndpoint!: (endpoint: string) => void;
      const endpointPromise = new Promise<string>((resolve) => {
        resolveEndpoint = resolve;
      });

      sseRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
        sseReq = http.request({ host: '127.0.0.1', port, path: '/sse', method: 'GET' }, (res) => {
          let buf = '';
          res.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            const match = buf.match(/data:\s*(\/messages\?sessionId=[^\r\n]+)/);
            if (match) resolveEndpoint(match[1]);
          });
          res.on('end', () => {
            sseEnded = true;
          });
          res.on('error', (err) => sseErrors.push(err));
          resolve(res);
        });
        sseReq.on('error', reject);
        sseReq.end();
      });
      sseReq.removeAllListeners('error');
      sseReq.on('error', (err) => sseErrors.push(err));
      expect(sseRes.statusCode).toBe(200);

      const messagesPath = await endpointPromise;

      const postMessage = (body: object): Promise<number> =>
        new Promise((resolve, reject) => {
          const payload = JSON.stringify(body);
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: messagesPath,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode ?? 0));
            },
          );
          req.on('error', reject);
          req.write(payload);
          req.end();
        });

      const initStatus = await postMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'transport-close-test', version: '0.0.0' },
        },
      });
      expect(initStatus).toBe(202);

      const initializedStatus = await postMessage({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      expect(initializedStatus).toBe(202);

      // Wait briefly for the async SSE message handler to complete initialization.
      for (let i = 0; i < 20 && liveMcpServerCount() === baselineServers; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(liveMcpServerCount()).toBe(baselineServers + 1);

      await srv.stop();
      // Give the client socket a tick to deliver the final chunk/FIN if already written.
      await new Promise((r) => setTimeout(r, 20));

      expect(markClosedSpy).toHaveBeenCalledTimes(1);
      expect(liveMcpServerCount()).toBe(baselineServers);
      expect(sseEnded).toBe(true);
      expect(sseRes.complete).toBe(true);
      expect(sseErrors).toEqual([]);
    } finally {
      sseReq?.destroy();
      sseRes?.destroy();
      if (srv.isRunning) {
        await srv.stop();
      }
      markClosedSpy.mockRestore();
      initSpy.mockRestore();
      flushSpy.mockRestore();
      if (prevChromePort === undefined) {
        delete process.env.CHROME_MCP_PORT;
      } else {
        process.env.CHROME_MCP_PORT = prevChromePort;
      }
      if (prevMcpPort === undefined) {
        delete process.env.MCP_HTTP_PORT;
      } else {
        process.env.MCP_HTTP_PORT = prevMcpPort;
      }
    }
  });

  test('stop() caps a hanging transport.close() and still closes the listener', async () => {
    const prevChromePort = process.env.CHROME_MCP_PORT;
    const prevMcpPort = process.env.MCP_HTTP_PORT;
    const initSpy = jest.spyOn(watchManager, 'init').mockImplementation(() => undefined);
    const flushSpy = jest.spyOn(watchManager, 'flush').mockImplementation(() => undefined);

    const srv = new ServerClass({ transportCloseTimeoutMs: 50 });
    try {
      await srv.start(0, {} as any);
      (srv as any).transportsMap.set('wedged', {
        close: () => new Promise<void>(() => {}),
      });

      const started = Date.now();
      await srv.stop();
      const elapsedMs = Date.now() - started;

      expect(srv.isRunning).toBe(false);
      expect(elapsedMs).toBeLessThan(1000);
      expect(srv.getInstance().server.listening).toBe(false);
    } finally {
      if (srv.isRunning) {
        await srv.stop();
      }
      initSpy.mockRestore();
      flushSpy.mockRestore();
      if (prevChromePort === undefined) {
        delete process.env.CHROME_MCP_PORT;
      } else {
        process.env.CHROME_MCP_PORT = prevChromePort;
      }
      if (prevMcpPort === undefined) {
        delete process.env.MCP_HTTP_PORT;
      } else {
        process.env.MCP_HTTP_PORT = prevMcpPort;
      }
    }
  });

  test('stop() clears stopPromise after a sync throw before the first await', async () => {
    const prevChromePort = process.env.CHROME_MCP_PORT;
    const prevMcpPort = process.env.MCP_HTTP_PORT;
    const initSpy = jest.spyOn(watchManager, 'init').mockImplementation(() => undefined);
    const flushSpy = jest.spyOn(watchManager, 'flush').mockImplementation(() => undefined);
    const releaseSpy = jest.spyOn(watchManager, 'releaseWaiters').mockImplementationOnce(() => {
      throw new Error('release failed');
    });

    const srv = new ServerClass();
    try {
      await srv.start(0, {} as any);
      await expect(srv.stop()).rejects.toThrow('release failed');
      expect(srv.isRunning).toBe(false);
      await expect(srv.stop()).resolves.toBeUndefined();
    } finally {
      if (srv.getInstance().server.listening) {
        await srv.getInstance().close();
      }
      releaseSpy.mockRestore();
      initSpy.mockRestore();
      flushSpy.mockRestore();
      if (prevChromePort === undefined) {
        delete process.env.CHROME_MCP_PORT;
      } else {
        process.env.CHROME_MCP_PORT = prevChromePort;
      }
      if (prevMcpPort === undefined) {
        delete process.env.MCP_HTTP_PORT;
      } else {
        process.env.MCP_HTTP_PORT = prevMcpPort;
      }
    }
  });
});
