/**
 * HTTP Server - Core server implementation.
 *
 * Author: Roman Chikalenko
 * Version: 1.4.0
 *
 * Responsibilities:
 * - Fastify instance management
 * - Plugin registration (CORS, etc.)
 * - Route delegation to specialized modules
 * - MCP transport handling
 * - Server lifecycle management
 */
import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import fastifyWebsocket from '@fastify/websocket';
import { NATIVE_SERVER_PORT, SERVER_CONFIG, HTTP_STATUS, ERROR_MESSAGES } from '../constant';
import { NativeMessagingHost } from '../native-messaging-host';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from '../mcp/mcp-server';
import { profileRegistry } from './profile-registry';
import { isTruthyHeaderValue } from './http-headers';
import { requestedInventorySession } from './profile-activity';
import { describeAllowlist, requestedSessionProfile } from './profile-policy';
import { markMcpActivity } from '../update-checker';
import { watchManager } from '../mcp/watch-instance';
import { parseWaitQuery } from '../mcp/browser-watch';
import { requestedAgentIdentity } from '../mcp/agent-identity';
import { isAllowedOrigin, isAllowedWsOrigin, logRefusal, requestRefusal } from './origin-policy';
import {
  collectViewerTabs,
  isValidBearerToken,
  isViewPath,
  isViewTokenFile,
  parseViewTabsFilter,
  writeViewToken,
} from './viewer';
import { attachTurn, closeTurns, installTurns, turnsEnabled } from './turn-line';
import { parseStreamQuery, viewerStreamManager, type ParsedStreamQuery } from './viewer-stream';

const parsedStreamQueries = new WeakMap<FastifyRequest, ParsedStreamQuery>();

function isViewRequest(request: FastifyRequest): boolean {
  return isViewPath(request.routeOptions?.url) || isViewPath(request.url);
}

/** Header on POST /mcp `initialize` that keeps responses in `application/json` mode (no SSE progress). */
export const JSON_RESPONSE_HEADER = 'x-mokutab-json-response';

/** Return true when `x-mokutab-json-response` is `"1"` or `"true"` (case-insensitive, trimmed). */
export function requestedJsonResponse(request: { headers?: Record<string, unknown> }): boolean {
  return isTruthyHeaderValue(request.headers?.[JSON_RESPONSE_HEADER]);
}

// ============================================================
// Types
// ============================================================

const JSON_RPC_INTERNAL_ERROR = -32603;
const JSON_RPC_SERVER_ERROR = -32000;
const JSON_RPC_SESSION_NOT_FOUND = -32001;

function jsonRpcError(code: number, message: string) {
  return {
    jsonrpc: '2.0',
    error: {
      code,
      message,
    },
    id: null,
  };
}

function sendJsonRpcError(
  reply: FastifyReply,
  status: number,
  code: number,
  message: string,
): void {
  reply.code(status).type('application/json').send(jsonRpcError(code, message));
}

function writeRawJsonRpcError(
  reply: FastifyReply,
  status: number,
  code: number,
  message: string,
): void {
  reply.raw.writeHead(status, {
    'Content-Type': 'application/json',
  });
  reply.raw.end(JSON.stringify(jsonRpcError(code, message)));
}

// ============================================================
// Server Class
// ============================================================

export const TRANSPORT_CLOSE_TIMEOUT_MS = 1_000;

export class Server {
  private fastify: FastifyInstance;
  public isRunning = false;
  private nativeHost: NativeMessagingHost | null = null;
  private transportsMap: Map<string, StreamableHTTPServerTransport | SSEServerTransport> =
    new Map();
  private stopPromise: Promise<void> | null = null;
  private transportCloseTimeoutMs: number;
  private viewToken: string | null = null;

  constructor(options?: { transportCloseTimeoutMs?: number }) {
    this.transportCloseTimeoutMs = options?.transportCloseTimeoutMs ?? TRANSPORT_CLOSE_TIMEOUT_MS;
    viewerStreamManager.install(profileRegistry);
    if (turnsEnabled()) installTurns();
    this.fastify = Fastify({
      logger: SERVER_CONFIG.LOGGER_ENABLED,
      forceCloseConnections: true,
    });
    this.setupPlugins();
    this.fastify.after((error) => {
      if (error) {
        throw error;
      }

      this.setupRoutes();
    });
  }

  /**
   * Associate NativeMessagingHost instance.
   */
  public setNativeHost(nativeHost: NativeMessagingHost): void {
    this.nativeHost = nativeHost;
  }

  private setupPlugins(): void {
    // First, for every route: a request from a foreign browser origin, or one
    // whose Host is not this bridge (a DNS-rebinding page is same-origin with
    // us but sends its own domain), is refused before it runs. CORS alone only
    // withholds headers: the route would still execute, /file would still
    // read the file. See origin-policy.ts.
    this.fastify.addHook('onRequest', async (request, reply) => {
      const pathOnly = request.url.split('?')[0];
      if (isViewRequest(request) && request.headers.origin !== undefined) {
        logRefusal(
          `${request.method} ${pathOnly}: origin ${JSON.stringify(request.headers.origin)} not allowed`,
        );
        return reply.code(HTTP_STATUS.FORBIDDEN).send({ error: 'origin not allowed' });
      }
      const refusal = requestRefusal({
        origin: request.headers.origin,
        host: request.headers.host,
        port: request.socket?.localPort ?? null,
      });
      if (!refusal) return;
      logRefusal(`${request.method} ${pathOnly}: ${refusal} not allowed`);
      return reply.code(HTTP_STATUS.FORBIDDEN).send({ error: `${refusal} not allowed` });
    });
    // Any request except health checks counts as activity; the update
    // checker's idle restart waits for this to go quiet.
    this.fastify.addHook('onRequest', async (request) => {
      // A held /watch/wait poll or /view/* poll is not activity: it must not block an idle update.
      const pathOnly = request.url.split('?')[0];
      if (pathOnly !== '/ping' && !pathOnly.startsWith('/watch/') && !isViewRequest(request)) {
        markMcpActivity();
      }
    });
    this.fastify.register(fastifyWebsocket);
    this.fastify.register(cors, {
      // No origin (curl, local MCP clients) is allowed; a browser origin must
      // match exactly. See origin-policy.ts.
      origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      credentials: true,
    });
  }

  private setupRoutes(): void {
    // Health check
    this.setupHealthRoutes();

    // File-read endpoint (bridge has Node.js filesystem access)
    this.setupFileRoutes();

    // MCP routes
    this.setupMcpRoutes();

    // WebSocket routes for Chrome profiles
    this.setupWebSocketRoutes();

    // Long poll for chrome_watch_* events (cli watch-wait)
    this.setupWatchRoutes();

    // Viewer API routes (/view/*)
    this.setupViewRoutes();
  }

  private setupViewRoutes(): void {
    this.fastify.get(
      '/view/tabs',
      async (
        request: FastifyRequest<{ Querystring: { pane?: unknown; session?: unknown } }>,
        reply: FastifyReply,
      ) => {
        if (!isValidBearerToken(request.headers.authorization, this.viewToken)) {
          return reply.code(HTTP_STATUS.UNAUTHORIZED).send({ error: 'unauthorized' });
        }
        const filter = parseViewTabsFilter(request.query as Record<string, unknown> | undefined);
        if (!filter.ok) {
          return reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: 'bad filter' });
        }
        const payload = await collectViewerTabs({ pane: filter.pane, session: filter.session });
        return reply.code(HTTP_STATUS.OK).send(payload);
      },
    );

    this.fastify.get(
      '/view/stream',
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (request.headers.origin !== undefined) {
            await reply.code(HTTP_STATUS.FORBIDDEN).send({ error: 'origin not allowed' });
            return;
          }
          if (!isValidBearerToken(request.headers.authorization, this.viewToken)) {
            await reply.code(HTTP_STATUS.UNAUTHORIZED).send({ error: 'unauthorized' });
            return;
          }
          const parsed = parseStreamQuery(request.query as Record<string, unknown> | undefined);
          if (!parsed.ok) {
            await reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: parsed.error });
            return;
          }
          parsedStreamQueries.set(request, parsed.value);
        },
      },
      (socket, req) => {
        const parsed = parsedStreamQueries.get(req);
        if (
          req.headers.origin !== undefined ||
          !isValidBearerToken(req.headers.authorization, this.viewToken) ||
          !parsed
        ) {
          socket.close();
          return;
        }
        void viewerStreamManager.attach(socket, parsed);
      },
    );

    if (!turnsEnabled()) return;
    this.fastify.get(
      '/view/turn',
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (request.headers.origin !== undefined) {
            await reply.code(HTTP_STATUS.FORBIDDEN).send({ error: 'origin not allowed' });
          } else if (!isValidBearerToken(request.headers.authorization, this.viewToken)) {
            await reply.code(HTTP_STATUS.UNAUTHORIZED).send({ error: 'unauthorized' });
          }
        },
      },
      (socket, req) => {
        const known = isValidBearerToken(req.headers.authorization, this.viewToken);
        if (req.headers.origin !== undefined || !known) socket.close();
        else attachTurn(socket);
      },
    );
  }

  private setupWatchRoutes(): void {
    this.fastify.get('/watch/wait', async (request: FastifyRequest, reply: FastifyReply) => {
      const { ids, cursor, timeoutMs } = parseWaitQuery((request.query ?? {}) as any);
      let abort: (() => void) | null = null;
      // The waiter goes away with its client (a killed watch-wait process).
      reply.raw.on('close', () => {
        if (!reply.raw.writableFinished) abort?.();
      });
      const result = await watchManager.waitEvents(ids, cursor, timeoutMs, {
        onAbort: (fn) => {
          abort = fn;
        },
      });
      return reply.status(HTTP_STATUS.OK).send(result);
    });
  }

  private setupWebSocketRoutes(): void {
    this.fastify.get(
      '/ws-client',
      {
        websocket: true,
        // A socket that gets through registers as a Chrome profile and
        // receives that profile's tool calls: only this extension (or no
        // Origin). Refused here, before the upgrade, so the client sees a
        // failed connection and backs off; a socket accepted and then closed
        // looks like a working bridge and reconnects at once, forever.
        preValidation: async (request, reply) => {
          const origin = request.headers.origin;
          if (isAllowedWsOrigin(origin)) return;
          logRefusal(`a /ws-client upgrade from origin ${JSON.stringify(origin)}`);
          await reply.code(403).send({ error: 'origin not allowed' });
        },
      },
      (socket, req) => {
        // Second line, should the hook ever be bypassed.
        const origin = req.headers.origin;
        if (!isAllowedWsOrigin(origin)) {
          logRefusal(`a /ws-client socket from origin ${JSON.stringify(origin)}`);
          socket.close();
          return;
        }

        const profileName = (req.query as any)?.profile || 'default';
        profileRegistry.register(profileName, socket);
      },
    );
  }

  // ============================================================
  // File Routes — let the extension stream local files via the
  // bridge so file contents never have to live in agent context.
  // Loopback-only by design (bridge binds 127.0.0.1).
  // ============================================================

  private setupFileRoutes(): void {
    this.fastify.get(
      '/file',
      {
        // It reads any local file by path, and only the extension needs it
        // (lookup table CSV imports): the profile socket's rule, no Origin or
        // this extension, not local http pages.
        preValidation: async (request, reply) => {
          const origin = request.headers.origin;
          if (isAllowedWsOrigin(origin)) return;
          logRefusal(`a /file read from origin ${JSON.stringify(origin)}`);
          await reply.code(HTTP_STATUS.FORBIDDEN).send({ error: 'origin not allowed' });
        },
      },
      async (request: FastifyRequest<{ Querystring: { path?: string } }>, reply: FastifyReply) => {
        const filePath = request.query?.path;
        if (typeof filePath !== 'string' || filePath.length === 0) {
          reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: 'missing required query param: path' });
          return;
        }
        if (isViewTokenFile(filePath)) {
          logRefusal('a /file read of the viewer token');
          reply.code(HTTP_STATUS.FORBIDDEN).send({ error: 'access denied' });
          return;
        }
        try {
          // Lazy require so we don't pay startup cost when /file is unused.
          const fs = await import('node:fs/promises');
          const path = await import('node:path');
          const resolved = path.resolve(filePath);
          const stat = await fs.stat(resolved);
          if (!stat.isFile()) {
            reply.code(HTTP_STATUS.BAD_REQUEST).send({ error: 'path is not a file' });
            return;
          }
          const ext = path.extname(resolved).toLowerCase();
          const contentType =
            ext === '.csv'
              ? 'text/csv; charset=utf-8'
              : ext === '.json'
                ? 'application/json; charset=utf-8'
                : ext === '.txt'
                  ? 'text/plain; charset=utf-8'
                  : 'application/octet-stream';
          const buf = await fs.readFile(resolved);
          reply
            .code(HTTP_STATUS.OK)
            .header('content-type', contentType)
            .header('content-length', String(buf.byteLength))
            .header('x-file-path', resolved)
            .send(buf);
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          if (e?.code === 'ENOENT') {
            reply.code(404).send({ error: 'file not found', path: filePath });
          } else if (e?.code === 'EACCES' || e?.code === 'EPERM') {
            reply.code(403).send({ error: 'permission denied', path: filePath });
          } else {
            reply
              .code(HTTP_STATUS.INTERNAL_SERVER_ERROR)
              .send({ error: `failed to read file: ${e?.message ?? String(err)}` });
          }
        }
      },
    );
  }

  // ============================================================
  // Health Routes
  // ============================================================

  private setupHealthRoutes(): void {
    this.fastify.get('/ping', async (_request: FastifyRequest, reply: FastifyReply) => {
      reply.status(HTTP_STATUS.OK).send({
        status: 'ok',
        message: 'pong',
      });
    });
  }

  // ============================================================
  // MCP Routes
  // ============================================================

  private setupMcpRoutes(): void {
    // SSE endpoint
    this.fastify.get('/sse', async (req, reply) => {
      reply.hijack();
      try {
        const transport = new SSEServerTransport('/messages', reply.raw);
        this.transportsMap.set(transport.sessionId, transport);

        reply.raw.on('close', () => {
          this.transportsMap.delete(transport.sessionId);
        });

        const server = createMcpServer({
          sessionProfile: requestedSessionProfile(req),
          agentIdentity: requestedAgentIdentity(req),
          inventorySession: requestedInventorySession(req),
        });
        await server.connect(transport);
      } catch (error) {
        if (!reply.raw.writableEnded) {
          reply.raw.writeHead(HTTP_STATUS.INTERNAL_SERVER_ERROR, {
            'Content-Type': 'application/json',
          });
          reply.raw.end(JSON.stringify({ error: ERROR_MESSAGES.INTERNAL_SERVER_ERROR }));
        }
      }
    });

    // SSE messages endpoint
    this.fastify.post('/messages', async (req, reply) => {
      try {
        const { sessionId } = req.query as { sessionId?: string };
        const transport = this.transportsMap.get(sessionId || '') as SSEServerTransport;
        if (!sessionId || !transport) {
          reply.code(HTTP_STATUS.BAD_REQUEST).send('No transport found for sessionId');
          return;
        }

        await transport.handlePostMessage(req.raw, reply.raw, req.body);
      } catch (error) {
        if (!reply.sent) {
          reply.code(HTTP_STATUS.INTERNAL_SERVER_ERROR).send(ERROR_MESSAGES.INTERNAL_SERVER_ERROR);
        }
      }
    });

    // MCP POST endpoint
    this.fastify.post('/mcp', async (request, reply) => {
      const sessionId = request.headers['mcp-session-id'] as string | undefined;
      let transport: StreamableHTTPServerTransport | undefined = this.transportsMap.get(
        sessionId || '',
      ) as StreamableHTTPServerTransport;

      if (transport) {
        // Transport found, proceed
      } else if (!sessionId && isInitializeRequest(request.body)) {
        const newSessionId = randomUUID();
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => newSessionId,
          enableJsonResponse: requestedJsonResponse(request),
          onsessioninitialized: (initializedSessionId) => {
            if (transport && initializedSessionId === newSessionId) {
              this.transportsMap.set(initializedSessionId, transport);
            }
          },
        });

        transport.onclose = () => {
          if (transport?.sessionId && this.transportsMap.get(transport.sessionId)) {
            this.transportsMap.delete(transport.sessionId);
          }
        };
        await createMcpServer({
          sessionProfile: requestedSessionProfile(request),
          agentIdentity: requestedAgentIdentity(request),
          inventorySession: requestedInventorySession(request),
        }).connect(transport);
      } else {
        const hasStaleSession = Boolean(sessionId);
        sendJsonRpcError(
          reply,
          hasStaleSession ? HTTP_STATUS.NOT_FOUND : HTTP_STATUS.BAD_REQUEST,
          hasStaleSession ? JSON_RPC_SESSION_NOT_FOUND : JSON_RPC_SERVER_ERROR,
          hasStaleSession ? 'Session not found' : ERROR_MESSAGES.INVALID_MCP_REQUEST,
        );
        return;
      }

      reply.hijack();
      try {
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } catch (error) {
        if (!reply.raw.writableEnded) {
          writeRawJsonRpcError(
            reply,
            HTTP_STATUS.INTERNAL_SERVER_ERROR,
            JSON_RPC_INTERNAL_ERROR,
            ERROR_MESSAGES.MCP_REQUEST_PROCESSING_ERROR,
          );
        }
      }
    });

    // MCP GET endpoint (SSE stream)
    this.fastify.get('/mcp', async (request, reply) => {
      const sessionId = request.headers['mcp-session-id'] as string | undefined;
      const transport = sessionId
        ? (this.transportsMap.get(sessionId) as StreamableHTTPServerTransport)
        : undefined;

      if (!transport) {
        sendJsonRpcError(
          reply,
          sessionId ? HTTP_STATUS.NOT_FOUND : HTTP_STATUS.BAD_REQUEST,
          sessionId ? JSON_RPC_SESSION_NOT_FOUND : JSON_RPC_SERVER_ERROR,
          sessionId ? 'Session not found' : ERROR_MESSAGES.INVALID_SSE_SESSION,
        );
        return;
      }

      reply.hijack();

      try {
        await transport.handleRequest(request.raw, reply.raw);
      } catch (error) {
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }

      request.socket.on('close', () => {
        request.log.info(`SSE client disconnected for session: ${sessionId}`);
      });
    });

    // MCP DELETE endpoint
    this.fastify.delete('/mcp', async (request, reply) => {
      const sessionId = request.headers['mcp-session-id'] as string | undefined;
      const transport = sessionId
        ? (this.transportsMap.get(sessionId) as StreamableHTTPServerTransport)
        : undefined;

      if (!transport) {
        sendJsonRpcError(
          reply,
          sessionId ? HTTP_STATUS.NOT_FOUND : HTTP_STATUS.BAD_REQUEST,
          sessionId ? JSON_RPC_SESSION_NOT_FOUND : JSON_RPC_SERVER_ERROR,
          sessionId ? 'Session not found' : ERROR_MESSAGES.INVALID_SESSION_ID,
        );
        return;
      }

      reply.hijack();
      try {
        await transport.handleRequest(request.raw, reply.raw);
        if (!reply.raw.writableEnded) {
          reply.raw.writeHead(HTTP_STATUS.NO_CONTENT);
          reply.raw.end();
        }
      } catch (error) {
        if (!reply.raw.writableEnded) {
          writeRawJsonRpcError(
            reply,
            HTTP_STATUS.INTERNAL_SERVER_ERROR,
            JSON_RPC_INTERNAL_ERROR,
            ERROR_MESSAGES.MCP_SESSION_DELETION_ERROR,
          );
        }
      }
    });
  }

  // ============================================================
  // Server Lifecycle
  // ============================================================

  public async start(port = NATIVE_SERVER_PORT, nativeHost: NativeMessagingHost): Promise<void> {
    if (!this.nativeHost) {
      this.nativeHost = nativeHost;
    } else if (this.nativeHost !== nativeHost) {
      this.nativeHost = nativeHost;
    }

    if (this.isRunning) {
      return;
    }

    try {
      await this.fastify.listen({ port, host: SERVER_CONFIG.HOST });

      // Set port environment variables after successful listen for Chrome MCP URL resolution
      process.env.CHROME_MCP_PORT = String(port);
      process.env.MCP_HTTP_PORT = String(port);

      this.isRunning = true;
      try {
        this.viewToken = writeViewToken();
      } catch (err: any) {
        this.viewToken = null;
        console.error(`[bridge] could not write view-token: ${err?.message || String(err)}`);
      }
      // The allowlist is read from this process's environment (inherited from
      // Chrome or the host wrapper): say what it came out as, so a variable set
      // in an MCP client's env block, which this process never sees, shows up.
      const allowlist = describeAllowlist();
      console.error(
        `[bridge] ${allowlist.warn ? 'WARNING: ' : 'agent profile allowlist: '}${allowlist.text}`,
      );
      // Watches (chrome_watch_start) are persisted and resume with the process
      // that owns the port; a host that lost the port race never runs them.
      watchManager.init();
    } catch (err) {
      this.isRunning = false;
      throw err;
    }
  }

  public stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (!this.isRunning) {
      return Promise.resolve();
    }

    this.stopPromise = this.shutdown().finally(() => {
      this.stopPromise = null;
    });

    return this.stopPromise;
  }

  private async shutdown(): Promise<void> {
    try {
      viewerStreamManager.closeAll();
      closeTurns();
      // Held long polls would keep close() waiting for minutes.
      watchManager.releaseWaiters();
      watchManager.flush();
      // Close tracked MCP transports so session onclose hooks run before sockets tear down.
      // Cap how long we wait so a wedged transport cannot hold the listener open.
      const transports = [...this.transportsMap.values()];
      this.transportsMap.clear();
      if (transports.length > 0) {
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.transportCloseTimeoutMs);
          timer.unref?.();
        });
        await Promise.race([
          Promise.allSettled(
            transports.map((transport) => Promise.resolve().then(() => transport.close())),
          ),
          deadline,
        ]);
        clearTimeout(timer);
      }
      await this.fastify.close();
    } finally {
      this.viewToken = null;
      this.isRunning = false;
    }
  }

  public getInstance(): FastifyInstance {
    return this.fastify;
  }
}

const serverInstance = new Server();
export default serverInstance;
