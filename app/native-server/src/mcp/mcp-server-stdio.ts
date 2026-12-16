#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  CallToolRequestSchema,
  CallToolResult,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListPromptsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CORE_TOOL_NAMES } from '@mokuhub/mokutab-shared';
import { INSTALLED_MODULES } from '../modules';
import { moduleSwitch } from './module-switch';
import { SESSION_PROFILE_ENV, SESSION_PROFILE_QUERY } from '../server/profile-policy';
import { agentIdentityHeaders } from './agent-identity';
import { readEnv } from '../env';
import { listedToolSchemas, withAliasToolSchemas } from './catalogue';
import {
  normalizeProgressToken,
  type ProgressNotification,
  type ProgressSender,
} from './call-progress';
import { withProfileRoutingToolSchemas } from './register-tools';
import { buildServerInstructions, SERVER_NAME, serverVersion } from './server-identity';
import { foldToolResult } from './tool-result';
import * as fs from 'fs';
import * as path from 'path';

/** How often the stdio proxy looks at the module switch file for a change. */
const MODULE_SWITCH_POLL_MS = 2000;

const enabledModules = () =>
  INSTALLED_MODULES.filter((module) => moduleSwitch.isEnabled(module.id));

let stdioMcpServer: Server | null = null;
let mcpClient: Client | null = null;
let mcpTransport: StreamableHTTPClientTransport | null = null;
let closingUpstream: Promise<void> | null = null;
/**
 * The profile of a successful chrome_switch_profile with lock:true. A rebuilt
 * upstream session (the bridge restarted, the old one failed a ping) starts
 * with it as its session profile, so the lock outlives the bridge session it
 * was made in.
 */
let lockedSessionProfile: string | null = null;
/** The tool an alias names (the proxy serves the modules' aliases too), else the name itself. */
const resolveAlias = (name: string): string => {
  for (const module of INSTALLED_MODULES) {
    const target = module.aliases?.[name];
    if (target) return target;
  }
  return name;
};

/** Forget a remembered locked switch (tests; a process serves one MCP client). */
export const forgetLockedSessionProfile = (): void => {
  lockedSessionProfile = null;
};

// Read configuration from stdio-config.json
const loadConfig = () => {
  try {
    const configPath = path.join(__dirname, 'stdio-config.json');
    const configData = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(configData);
  } catch (error) {
    console.error('Failed to load stdio-config.json:', error);
    throw new Error('Configuration file stdio-config.json not found or invalid');
  }
};

export const getStdioMcpServer = () => {
  if (stdioMcpServer) {
    return stdioMcpServer;
  }
  stdioMcpServer = new Server(
    {
      name: SERVER_NAME,
      version: serverVersion(),
    },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: {},
        prompts: {},
      },
      instructions: buildServerInstructions(INSTALLED_MODULES, (id) => moduleSwitch.isEnabled(id)),
    },
  );

  setupTools(stdioMcpServer);
  // The switch lives in the bridge config file, which this process reads too:
  // a change made in the popup reaches the stdio client as list_changed
  // within a poll interval.
  const server = stdioMcpServer;
  const previousOnClose = server.onclose;
  server.onclose = () => {
    void closeUpstreamSession();
    previousOnClose?.();
  };
  moduleSwitch.onChange(() => {
    void server.sendToolListChanged().catch(() => {});
  });
  setInterval(
    () => moduleSwitch.snapshot(INSTALLED_MODULES.map((module) => module.id)),
    MODULE_SWITCH_POLL_MS,
  ).unref();
  return stdioMcpServer;
};

/** Tell the bridge the stdio session ended so leases and tracked tabs enter close grace. */
export const closeUpstreamSession = (): Promise<void> => {
  if (closingUpstream) return closingUpstream;
  const transport = mcpTransport;
  const client = mcpClient;
  mcpTransport = null;
  mcpClient = null;
  if (!transport && !client) return Promise.resolve();

  closingUpstream = Promise.race([
    (async () => {
      try {
        await transport?.terminateSession();
      } catch {
        // Bridge may already be down or not support DELETE.
      }
      try {
        await client?.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    })(),
    new Promise<void>((resolve) => setTimeout(resolve, 2000).unref()),
  ]).finally(() => {
    closingUpstream = null;
  });
  return closingUpstream;
};

export const ensureMcpClient = async () => {
  try {
    if (mcpClient) {
      try {
        const pingResult = await mcpClient.ping();
        if (pingResult) {
          return mcpClient;
        }
      } catch {
        // Stale client: tear down the old upstream session before replacing it.
      }
      await closeUpstreamSession();
    }

    const config = loadConfig();
    mcpClient = new Client({ name: 'Mcp Chrome Proxy', version: '1.0.0' }, { capabilities: {} });
    // MOKUTAB_SESSION_PROFILE pins and locks the upstream session to a profile
    // from its first call; the bridge refuses one outside MOKUTAB_AGENT_PROFILES.
    const sessionProfile = readEnv(SESSION_PROFILE_ENV)?.trim() || lockedSessionProfile;
    // A query parameter, not a header: profile names are free text, and a name
    // outside Latin-1 makes `new Headers()` throw, so no call would connect.
    const url = new URL(config.url);
    if (sessionProfile) url.searchParams.set(SESSION_PROFILE_QUERY, sessionProfile);
    const headers = agentIdentityHeaders();
    const transport = headers
      ? new StreamableHTTPClientTransport(url, { requestInit: { headers } })
      : new StreamableHTTPClientTransport(url);
    mcpTransport = transport;
    await mcpClient.connect(transport);
    return mcpClient;
  } catch (error) {
    mcpClient?.close().catch(() => {});
    mcpClient = null;
    mcpTransport = null;
    console.error('Failed to connect to MCP server:', error);
  }
};

export const setupTools = (server: Server) => {
  // List tools handler
  // Calls go to the HTTP bridge, which resolves aliases itself.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const enabled = enabledModules();
    return {
      tools: withAliasToolSchemas(
        withProfileRoutingToolSchemas(listedToolSchemas(enabled)),
        enabled,
      ),
    };
  });

  // Call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    handleToolCall(request.params.name, request.params.arguments || {}, {
      progressToken: extra?._meta?.progressToken ?? request.params?._meta?.progressToken,
      sendNotification: extra?.sendNotification as ProgressSender | undefined,
      signal: extra?.signal,
    }),
  );

  // List resources handler - REQUIRED BY MCP PROTOCOL
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));

  // List prompts handler - REQUIRED BY MCP PROTOCOL
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));
};

/** Default per-call inactivity timeout for upstream stdio -> HTTP bridge calls (120 s). */
export const DEFAULT_CALL_TIMEOUT_MS = 2 * 60 * 1000;

export interface StdioToolCallExtra {
  progressToken?: unknown;
  sendNotification?: ProgressSender;
  signal?: AbortSignal;
}

export const handleToolCall = async (
  name: string,
  args: any,
  extra?: StdioToolCallExtra,
): Promise<CallToolResult> => {
  try {
    const client = await ensureMcpClient();
    if (!client) {
      throw new Error('Failed to connect to MCP server');
    }

    const clientToken = normalizeProgressToken(extra?.progressToken);
    const sendNotification = extra?.sendNotification;
    let done = false;
    let forwardedProgress = 0;

    // Always request upstream progress with resetTimeoutOnProgress so bridge heartbeats keep the
    // 120 s timeout alive during long calls even when the local stdio client sent no token.
    const callOptions = {
      timeout: DEFAULT_CALL_TIMEOUT_MS,
      resetTimeoutOnProgress: true,
      onprogress: (progress: { progress: number; total?: number; message?: string }) => {
        if (done || clientToken === null || typeof sendNotification !== 'function') return;
        if (extra?.signal?.aborted) return;
        const rawProgress = progress?.progress;
        const nextProgress =
          typeof rawProgress === 'number' &&
          Number.isFinite(rawProgress) &&
          rawProgress > forwardedProgress
            ? rawProgress
            : forwardedProgress + 1;
        forwardedProgress = nextProgress;
        const params: ProgressNotification['params'] = {
          progressToken: clientToken,
          progress: nextProgress,
        };
        if (typeof progress?.total === 'number' && Number.isFinite(progress.total)) {
          params.total = progress.total;
        }
        if (typeof progress?.message === 'string' && progress.message.length > 0) {
          params.message = progress.message;
        }
        try {
          Promise.resolve(
            sendNotification({
              method: 'notifications/progress',
              params,
            }),
          ).catch(() => {});
        } catch {
          // Never fail a tool call because a progress notification could not be sent.
        }
      },
      ...(extra?.signal ? { signal: extra.signal } : {}),
    };

    let result: unknown;
    try {
      result = await client.callTool({ name, arguments: args }, undefined, callOptions);
    } finally {
      done = true;
    }
    const outcome = result as CallToolResult;
    if (
      resolveAlias(name) === CORE_TOOL_NAMES.BRIDGE.SWITCH_PROFILE &&
      args?.lock === true &&
      outcome.isError !== true &&
      typeof args?.profile === 'string' &&
      args.profile.trim() !== ''
    ) {
      lockedSessionProfile = args.profile.trim();
    }
    return outcome;
  } catch (error: any) {
    // Same shape as a failure the bridge reports itself.
    return foldToolResult({
      content: [
        {
          type: 'text',
          text: `Error calling tool: ${error.message}`,
        },
      ],
      isError: true,
    });
  }
};

async function main() {
  const shutdown = () => {
    void closeUpstreamSession().finally(() => process.exit(0));
  };
  process.stdin.once('end', () => {
    void closeUpstreamSession();
  });
  process.stdin.once('close', () => {
    void closeUpstreamSession();
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  const transport = new StdioServerTransport();
  await getStdioMcpServer().connect(transport);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Fatal error in the MokuTab stdio server:', error);
    process.exit(1);
  });
}
