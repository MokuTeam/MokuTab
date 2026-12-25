/**
 * MCP Tools Registry.
 * Handles listing and dispatching MCP tool calls to the active WebSocket Chrome profile connection.
 *
 * The router is core: profile routing, the session pin of profile + tab,
 * leases and strict mode, watches, browser functions, fetch-to-file and
 * auto-file. Module tools reach it through the BridgeModule interface
 * (module-api.ts); the installed modules come from src/modules/index.ts.
 *
 * Author: Roman Chikalenko
 * Version: 1.4.0
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  CallToolResult,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import nativeMessagingHostInstance from '../native-messaging-host';
import {
  CORE_TOOL_NAMES,
  NativeMessageType,
  aliasOffMessage,
  moduleOffMessage,
} from '@mokuhub/mokutab-shared';
import { INSTALLED_MODULES } from '../modules';
import { isAllowedOnHeldTab, listedToolSchemas, withAliasToolSchemas } from './catalogue';
import type {
  BridgeModule,
  ExtensionRequest,
  JsonObject,
  ModuleCallContext,
  PreparedModuleCall,
} from './module-api';
import { moduleSwitch, type ModuleSwitchView } from './module-switch';
import { foldToolResult, stampContextBlock } from './tool-result';
import { handleBridgeInfoCall, isBridgeInfoTool, servedToolSchemas } from './bridge-info';
import { handleReloadExtensionCall, isCheckOnly, isReloadExtensionTool } from './reload-extension';
import {
  applyAutoFile,
  combineAutoFileRules,
  CORE_AUTO_FILE_RULES,
  prepareAutoFileCall,
  RAW_OUTPUT_ARG,
  withOutFileToolSchemas,
  type AutoFilePlan,
  type AutoFileRules,
} from './auto-file';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  createCallProgressFromExtra,
  NOOP_CALL_PROGRESS,
  type CallProgress,
} from './call-progress';
import { beginInFlightMcpCall, endInFlightMcpCall } from '../update-checker';
import { profileRegistry } from '../server/profile-registry';
import { profileActivity } from '../server/profile-activity';
import { SessionTabs, type LeaseCloseOutcome } from './session-tabs';
import {
  allowedProfiles,
  assertProfileAllowed,
  assertUnnamedRouteAllowed,
  profileNotAllowedMessage,
} from '../server/profile-policy';
import {
  LEASE_ARG,
  LEASE_TAB_TOOL,
  RELEASE_TAB_TOOL,
  SESSION_TABS_TOOL,
  applyLease,
  bridgeLeases,
  bridgeTrackedTabs,
  extractResultTabId,
  leaseResult,
  newLeaseId,
  newSessionKey,
  takeOpenedTabIds,
  takeRetiredTabIds,
  toolTargetsTab,
  withLeasedTabs,
  strictTabsFromEnv,
  strictTabsViolation,
  withLeaseToolSchemas,
  type SessionStamp,
  type TabLease,
} from './tab-leases';
import type { AgentIdentity } from './agent-identity';
import {
  getProfileIdleMinutes,
  markSessionClosed,
  releaseTabToPerson,
  safeAutoCloseTab,
  scheduleBridgeSweep,
  sweepBridgeTabs,
} from './tab-hygiene';
import {
  handleWatchToolCall,
  isWatchTool,
  WATCH_START_TOOL,
  type WatchManager,
} from './browser-watch';
import { watchManager } from './watch-instance';
import {
  finishFetchToFile,
  isFetchToFileTool,
  prepareFetchToFileCall,
} from './chrome-fetch-to-file';
import {
  CONDITIONAL_TAB_TOOL,
  forgetDriverTab,
  holdRetiringTab,
  mayOpenBrowserTab,
  recordDriverTab,
  recheckAgentTabs,
  reserveAgentTab,
  reserveTabReplacement,
  tabAdmissionInfo,
} from './tab-admission';
import { handleFnToolCall, isFnTool, profileDriver, type FnDeps } from './browser-functions';
import { FnRegistry } from './fn-registry';
import { FnRunsLog } from './fn-runs-log';
import { bitwardenVault } from './fn-vault';
import { FN_BRIDGE_TOOL_ALLOWLIST } from './fn-definition';
import { bridgeJournals, isJournalableTool } from './fn-journal';
import { ActionLog, bridgeActionLog, type FnActionMeta } from './action-log';
import {
  heldByPersonErrorPayload,
  heldByPersonResult,
  viewerStreamManager,
} from '../server/viewer-stream';

const ADMISSION_INFO_TIMEOUT_MS = 1000;

async function retryTabReservation(slots = 1): Promise<ReturnType<typeof reserveAgentTab>> {
  const dropped = await profileActivity.exit(() =>
    recheckAgentTabs(async (profile, tabId) => {
      const payload = { tabId, existence_only: true };
      const type = NativeMessageType.AGENT_TAB_INFO;
      if (profile === null) {
        assertUnnamedRouteAllowed('the legacy native-messaging host (it cannot name its profile)');
        const reply = await nativeMessagingHostInstance.sendRequestToExtensionAndWait(
          payload,
          type,
          ADMISSION_INFO_TIMEOUT_MS,
        );
        return reply?.status === 'success' ? reply.data?.exists : undefined;
      }
      const serial = profileRegistry.getConnectionSerial(profile);
      const reply = await profileRegistry.sendRequest(
        profile,
        payload,
        type,
        ADMISSION_INFO_TIMEOUT_MS,
      );
      return reply?.status === 'success' && profileRegistry.getConnectionSerial(profile) === serial
        ? reply.data?.exists
        : undefined;
    }),
  );
  if (dropped) scheduleBridgeSweep();
  return reserveAgentTab(slots);
}

// The extension resolves reuse and checks the refusal immediately before creating a tab.
async function sendBrowserTool(
  name: string,
  args: JsonObject,
  targetProfile: string | null,
  send: (payload: JsonObject, fixedRoute: boolean) => Promise<any>,
  record?: (result: CallToolResult) => CallToolResult | undefined,
  probe: boolean | string = false,
  trackOnlyGuarded = false,
): Promise<any> {
  const conditional = mayOpenBrowserTab(name, args);
  // Owner sets are handed to the person on return. Reserve the entire batch
  // while it opens, without adding the resulting owner tabs to session hygiene.
  const ownerBatch =
    name === CORE_TOOL_NAMES.BROWSER.OWNER_TABS &&
    (args.action === 'open' || args.action === 'add') &&
    Array.isArray(args.tabs) &&
    args.tabs.length <= 20
      ? args.tabs.length
      : 0;
  const replacement =
    conditional && name === CORE_TOOL_NAMES.BROWSER.NAVIGATE && typeof args.tabId === 'number'
      ? reserveTabReplacement(targetProfile, args.tabId)
      : undefined;
  const initial = replacement
    ? { refusal: replacement.refusal }
    : conditional || probe || ownerBatch
      ? reserveAgentTab(ownerBatch || 1)
      : {};
  const admission = initial.atCap ? await retryTabReservation(ownerBatch || 1) : initial;
  if (!conditional && admission.refusal) {
    const hint = typeof probe === 'string' ? ` ${probe}` : '';
    return { status: 'success', data: routeError(admission.refusal + hint) };
  }
  try {
    const guarded =
      (conditional || probe) && (replacement || admission.release || admission.refusal);
    let response = await send(
      {
        name,
        args,
        ...(guarded
          ? { tabAdmission: { tool: CONDITIONAL_TAB_TOOL, refusal: admission.refusal } }
          : {}),
      },
      !!guarded,
    );
    if (
      guarded &&
      response.status === 'success' &&
      response.data?.isError &&
      response.data.content?.[0]?.text === `Tool ${CONDITIONAL_TAB_TOOL} not found`
    ) {
      // A counted target keeps its slot even if it vanishes and the plain retry replaces it.
      if (admission.refusal && !replacement) {
        return { status: 'success', data: routeError(admission.refusal) };
      }
      // The exact unknown-wrapper error means no tool ran. Keep the reservation
      // until the plain call has replied and its reported tabs are tracked.
      response = await send({ name, args }, true);
    }
    if (response.status === 'success' && name === CORE_TOOL_NAMES.BROWSER.CLOSE_TABS) {
      const admissionEnabled = !!tabAdmissionInfo();
      const { tabIds, cleaned } = takeRetiredTabIds(response.data, admissionEnabled);
      if (!trackOnlyGuarded || admissionEnabled) {
        for (const id of tabIds) {
          forgetDriverTab(targetProfile, id);
          if (targetProfile && bridgeTrackedTabs.untrack(targetProfile, id)) scheduleBridgeSweep();
        }
      }
      response = { ...response, data: cleaned };
    }
    if (response.status === 'success' && record && (!trackOnlyGuarded || guarded)) {
      if (replacement) {
        const { tabIds } = takeOpenedTabIds(response.data);
        const reported = extractResultTabId(response.data);
        if (
          response.data?.admitted_tab_ids?.length ||
          (reported !== null && tabIds.includes(reported))
        ) {
          replacement.replaced();
        }
      }
      return { ...response, data: record(response.data) };
    }
    return response;
  } finally {
    admission.release?.();
    replacement?.release();
  }
}

// One registry and run log per bridge process, shared by every MCP session.
let fnDepsInstance: FnDeps | null = null;
function fnDeps(): FnDeps {
  if (!fnDepsInstance) {
    fnDepsInstance = {
      registry: new FnRegistry(),
      log: new FnRunsLog(),
      vault: bitwardenVault(),
      driverFor: (profile) =>
        profileDriver(profile, async (target, payload, type, timeoutMs) => {
          const p = payload as Record<string, any> | undefined;
          if (
            (type === NativeMessageType.AGENT_TAB_NAVIGATE ||
              type === NativeMessageType.AGENT_TAB_PASTE ||
              type === NativeMessageType.AGENT_TAB_CLOSE) &&
            typeof p?.tabId === 'number' &&
            viewerStreamManager.isHeld(target, p.tabId)
          ) {
            return {
              status: 'error',
              error: JSON.stringify(heldByPersonErrorPayload()),
            };
          }
          if (
            type === NativeMessageType.CALL_TOOL &&
            typeof p?.name === 'string' &&
            !isAllowedOnHeldTab(p.name, p.args, INSTALLED_MODULES) &&
            typeof p?.args?.tabId === 'number' &&
            viewerStreamManager.isHeld(target, p.args.tabId)
          ) {
            return {
              status: 'success',
              data: heldByPersonResult(),
            };
          }
          const send = (body: unknown) =>
            profileRegistry.sendRequest(target, outgoing(body, type, target), type, timeoutMs);
          if (type === NativeMessageType.AGENT_TAB_OPEN) {
            const initial = reserveAgentTab();
            const admission = initial.atCap ? await retryTabReservation() : initial;
            if (admission.refusal) return { status: 'error', error: admission.refusal };
            try {
              const reply = await send(payload);
              if (
                admission.release &&
                reply?.status === 'success' &&
                typeof reply.data?.tabId === 'number'
              ) {
                recordDriverTab(target, reply.data.tabId);
              }
              return reply;
            } finally {
              admission.release?.();
            }
          }
          if (type === NativeMessageType.CALL_TOOL && typeof p?.name === 'string') {
            return sendBrowserTool(
              p.name,
              p.args,
              target,
              send,
              (result) => {
                const { tabIds, cleaned } = takeOpenedTabIds(result);
                for (const id of tabIds) recordDriverTab(target, id);
                return cleaned;
              },
              false,
              true,
            );
          }
          const reply = await send(payload);
          if (
            typeof p?.tabId === 'number' &&
            reply?.status === 'success' &&
            ((type === NativeMessageType.AGENT_TAB_CLOSE &&
              ((reply.data?.gone ?? reply.data?.closed) === true ||
                reply.data?.skipped === 'kept')) ||
              (type === NativeMessageType.AGENT_TAB_INFO && reply.data?.exists === false))
          )
            forgetDriverTab(target, p.tabId);
          return reply;
        }),
      connectedProfiles: () => profileRegistry.getConnectedProfiles(),
      activeProfile: () => profileRegistry.getActiveProfile(),
      now: () => Date.now(),
      isTabHeld: (profile, tabId) => viewerStreamManager.isHeld(profile, tabId),
      onTabHoldEnd: (profile, tabId, cb) => viewerStreamManager.onHoldEnd(profile, tabId, cb),
      callBridgeTool: (name, args, profile, timeoutMs) =>
        callModuleToolForFunction(name, args, profile, timeoutMs),
    };
  }
  return fnDepsInstance;
}

/**
 * @internal
 * Test hook: drop the cached fnDeps instance so env overrides take effect.
 */
export function resetFnDepsForTest(): void {
  fnDepsInstance = null;
}

/**
 * A module's bridge-side tool, called from a browser function step: only a
 * tool on the function allowlist, owned by an installed module that is on and
 * answers it in the bridge. Exported for tests (modules, switch and the
 * extension request are injectable).
 */
export async function callModuleToolForFunction(
  name: string,
  args: Record<string, unknown>,
  profile: string,
  timeoutMs: number,
  deps: {
    modules?: readonly BridgeModule[];
    switch?: ModuleSwitchView;
    request?: typeof sendRequestToExtension;
  } = {},
): Promise<CallToolResult> {
  const refuse = (text: string): CallToolResult => ({
    content: [{ type: 'text', text }],
    isError: true,
  });
  if (!FN_BRIDGE_TOOL_ALLOWLIST.includes(name)) {
    return refuse(`Error: ${name} may not be called from a browser function`);
  }
  const owner = (deps.modules ?? INSTALLED_MODULES).find((module) => module.owns(name));
  if (!owner?.handle) return refuse(`Error: ${name} is not a bridge tool`);
  if (!(deps.switch ?? moduleSwitch).isEnabled(owner.id))
    return refuse(moduleOffMessage(owner, name));
  const request = deps.request ?? sendRequestToExtension;
  const handled = owner.handle(name, args, {
    profile,
    session: null,
    callExtension: async (toolName, toolArgs) => {
      const response = await request(
        { name: toolName, args: toolArgs },
        NativeMessageType.CALL_TOOL,
        timeoutMs,
        profile,
      );
      return response.status === 'success'
        ? response.data
        : refuse(`Error calling tool: ${response.error}`);
    },
  });
  if (!handled) return refuse(`Error: ${name} is not answered in the bridge`);
  return handled;
}

export const PROFILE_ROUTING_ARG = 'profile';
export const TAB_ROUTING_ARG = 'tabId';

const PROFILE_ROUTING_PROPERTY = {
  type: 'string',
  // Served on ~150 tools: the long form lives in chrome_switch_profile.
  description: 'Chrome profile for this call only (default: the session profile).',
};

const PROFILE_MANAGEMENT_TOOLS = new Set([
  CORE_TOOL_NAMES.BRIDGE.LIST_PROFILES,
  CORE_TOOL_NAMES.BRIDGE.SWITCH_PROFILE,
  // Its own `profile` argument selects which profiles reload, not where to route.
  CORE_TOOL_NAMES.BRIDGE.RELOAD_EXTENSION,
]);

interface RoutedArgs {
  args: JsonObject;
  profile: string | null;
}

/**
 * What this MCP session is pinned to.
 *
 * Core pins profile + tab: a tab id means something only inside one Chrome
 * profile, and a long session must not drift to another tab. A module adds
 * what the pinned tab IS for its tools (Workato: host, workspace, environment)
 * under its id in `modules`; the router stores those fields and hands them
 * back to the module, but never reads them. Pinning the tuple, and refusing to
 * route around it, is what keeps a long session on one target.
 */
export interface SessionContext {
  profile: string;
  tabId: number | null;
  /** Pin fields each module added on top of profile + tab, by module id. */
  modules: Record<string, JsonObject>;
  /** ISO timestamp of the pin. */
  pinned_at: string;
  /**
   * profileRegistry generation observed when the context was last verified. A
   * change means a profile connected or disconnected, so a module's pin is
   * re-checked before the next call is routed.
   */
  generation: number;
  /** Set by chrome_switch_profile lock:true or the session profile env: no other profile for this session. */
  locked?: boolean;
}

interface ToolRouter {
  listTools: () => Promise<{ tools: Tool[] }>;
  handleToolCall: (
    name: string,
    args: any,
    signal?: AbortSignal,
    progress?: CallProgress,
  ) => Promise<CallToolResult>;
  close: () => void;
}

export interface ToolRouterOptions {
  /** Installed modules; defaults to src/modules/index.ts. */
  modules?: readonly BridgeModule[];
  /** Which modules are on; defaults to the bridge config file. */
  switch?: ModuleSwitchView;
  /**
   * Start the session pinned and locked to this profile (MOKUTAB_SESSION_PROFILE
   * on the stdio proxy, a header or query parameter on the HTTP endpoint).
   */
  sessionProfile?: string;
  /** Opaque agent identity headers recorded on this session's leases and opened tabs. */
  agentIdentity?: AgentIdentity;
  /** Override the bridge-wide action log (for tests). */
  actionLog?: ActionLog;
  /** Override the bridge-wide watch manager (for tests). */
  watchManager?: WatchManager;
  /** When true, tool calls in this session never stamp ProfileActivity.last_call_at. */
  inventorySession?: boolean;
}

interface ActionLogCallMeta {
  realTool: string;
  profile: string | null;
  tabId: number | null;
  rawArgs: Record<string, unknown>;
  fnMeta?: FnActionMeta;
}

const CANCELLED_TEXT =
  'CallCancelled: cancelled by the MCP client; the browser may still finish the action.';
const CANCELLED_BEFORE_START_TEXT =
  'CallCancelled: cancelled by the MCP client before the call was sent; nothing was run.';

function isCancelledBeforeStart(toolName: string, signal?: AbortSignal): boolean {
  return signal?.aborted === true && toolName !== LEASE_TAB_TOOL;
}

/** The code of a failed call to a profile: the one a script may want to tell apart. */
function transportCode(err: any): string {
  return /timed out/i.test(err?.message || '') ? 'CallTimeout' : 'ProfileCallFailed';
}

/**
 * Stop waiting when the client cancels (or its request timed out): the handler
 * returns at once instead of holding the call for up to 120s. The browser side
 * is not interrupted, which the message says.
 */
export function raceAbort(
  work: Promise<CallToolResult>,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  if (!signal) return work;
  const cancelled: CallToolResult = {
    content: [{ type: 'text', text: CANCELLED_TEXT }],
    isError: true,
  };
  if (signal.aborted) return Promise.resolve(cancelled);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(cancelled);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function withProfileRoutingToolSchemas(tools: Tool[]): Tool[] {
  return tools.map((tool) => {
    if (PROFILE_MANAGEMENT_TOOLS.has(tool.name)) return tool;

    const inputSchema = (tool.inputSchema || { type: 'object' }) as JsonObject;
    if (inputSchema.type !== 'object') return tool;

    const properties = { ...(inputSchema.properties || {}) };
    if (!properties[PROFILE_ROUTING_ARG]) {
      properties[PROFILE_ROUTING_ARG] = PROFILE_ROUTING_PROPERTY;
    }

    return {
      ...tool,
      inputSchema: {
        ...inputSchema,
        type: 'object',
        properties,
        required: Array.isArray(inputSchema.required) ? inputSchema.required : [],
      },
    };
  });
}

/** Auto-file rules of core plus every installed module. */
export function autoFileRulesFor(modules: readonly BridgeModule[]): AutoFileRules {
  return combineAutoFileRules([
    CORE_AUTO_FILE_RULES,
    ...modules.flatMap((module) => (module.autoFile ? [module.autoFile] : [])),
  ]);
}

export { listedToolSchemas };

/**
 * The tools/list payload: routing, file and lease params added the same way
 * for core and module tools, then the enabled modules' aliases as copies of
 * the served tools they name.
 */
export function servedToolList(enabled: readonly BridgeModule[], rules: AutoFileRules): Tool[] {
  return withAliasToolSchemas(
    withLeaseToolSchemas(
      withOutFileToolSchemas(withProfileRoutingToolSchemas(listedToolSchemas(enabled)), rules),
    ),
    enabled,
  );
}

function routeError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function normalizeProfile(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${PROFILE_ROUTING_ARG} must be a non-empty connected profile name`);
  }
  return value.trim();
}

function extractRoutedArgs(args: any): RoutedArgs {
  const source = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const profile = normalizeProfile(source[PROFILE_ROUTING_ARG]);
  const { [PROFILE_ROUTING_ARG]: _profile, ...cleanArgs } = source;
  return { args: cleanArgs, profile };
}

function normalizeTabId(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${TAB_ROUTING_ARG} must be a non-negative integer Chrome tab id`);
  }
  return value;
}

function isConnectedProfile(profile: string): boolean {
  return profileRegistry.getConnectedProfiles().includes(profile);
}

function requireConnectedProfile(profile: string): void {
  if (!isConnectedProfile(profile)) {
    throw new Error(
      `ProfileNotConnected: profile "${profile}" is not connected. Connected profiles: ${JSON.stringify(
        profileRegistry.getConnectedProfiles(),
      )}`,
    );
  }
}

function tabAdmissionPayload(payload: any): any {
  if (!payload?.tabAdmission) return payload;
  const { tabAdmission, ...body } = payload;
  return {
    ...body,
    name: tabAdmission.tool,
    tabAdmission: { name: body.name, refusal: tabAdmission.refusal },
  };
}

/** The payload of a message to a profile: a tool call gains leased and held tab sets. */
function outgoing(
  payload: any,
  messageType: string,
  profile: string,
  modules: readonly BridgeModule[] = INSTALLED_MODULES,
): any {
  if (messageType !== NativeMessageType.CALL_TOOL) return payload;
  const next = withLeasedTabs(payload, profile);
  if (next && typeof next.name === 'string') {
    return {
      ...tabAdmissionPayload(next),
      heldTabs: viewerStreamManager.heldTabIdsIn(profile),
      readOnly: isAllowedOnHeldTab(next.name, next.args, modules),
    };
  }
  return next;
}

/**
 * Route one message to the extension.
 *
 * A pinned profile is honoured absolutely: a failure there is reported, never
 * retried against another profile or the stdio native-messaging host, because
 * "the call silently went somewhere else" is the drift this whole subsystem
 * exists to stop. The native host stays reachable only when no Chrome profile
 * is connected at all, and the response says so.
 */
async function sendRequestToExtension(
  messagePayload: any,
  messageType: string = 'request_data',
  timeoutMs?: number,
  profile: string | null = null,
  modules: readonly BridgeModule[] = INSTALLED_MODULES,
  forceLegacy = false,
  pinned = profile !== null,
): Promise<any> {
  if (profile) {
    assertProfileAllowed(profile);
    requireConnectedProfile(profile);
    try {
      return await profileRegistry.sendRequest(
        profile,
        outgoing(messagePayload, messageType, profile, modules),
        messageType,
        timeoutMs,
      );
    } catch (err: any) {
      if (!pinned) {
        throw new Error(
          `${transportCode(err)}: call to the bridge default profile "${profile}" failed: ` +
            `${err?.message || String(err)}. Connected profiles: ` +
            `${JSON.stringify(profileRegistry.getConnectedProfiles())}. No profile is pinned for this MCP session.`,
        );
      }
      throw new Error(
        `${transportCode(err)}: call to pinned profile "${profile}" failed: ${err?.message || String(err)}. ` +
          `Connected profiles: ${JSON.stringify(profileRegistry.getConnectedProfiles())}. ` +
          'The call was NOT re-sent to another profile or to the native-messaging host, because ' +
          'this session is pinned. Use chrome_switch_profile to move the session deliberately.',
      );
    }
  }

  const activeProfile = forceLegacy ? null : profileRegistry.getActiveProfile();
  if (activeProfile) {
    assertProfileAllowed(activeProfile);
    try {
      return await profileRegistry.sendRequest(
        activeProfile,
        outgoing(messagePayload, messageType, activeProfile, modules),
        messageType,
        timeoutMs,
      );
    } catch (err: any) {
      throw new Error(
        `${transportCode(err)}: call to the bridge default profile "${activeProfile}" failed: ` +
          `${err?.message || String(err)}. Connected profiles: ` +
          `${JSON.stringify(profileRegistry.getConnectedProfiles())}. No profile is pinned for ` +
          'this MCP session and the call was NOT re-sent through the native-messaging host, ' +
          'because a Chrome profile is connected. Pin the intended one with ' +
          'chrome_switch_profile(profile, tabId).',
      );
    }
  }

  // No Chrome profile is connected at all: the legacy stdio host is the only
  // transport left, and the caller is told that is what happened. It cannot
  // name its profile, so an agent profile allowlist refuses it.
  assertUnnamedRouteAllowed('the legacy native-messaging host (it cannot name its profile)');
  try {
    return await nativeMessagingHostInstance.sendRequestToExtensionAndWait(
      tabAdmissionPayload(messagePayload),
      messageType,
      timeoutMs,
    );
  } catch (err: any) {
    throw new Error(
      `no Chrome profile is connected to the bridge, so the call was sent through the legacy ` +
        `native-messaging host, which failed: ${err?.message || String(err)}. Open Chrome with ` +
        'the MokuTab extension, then check chrome_list_profiles.',
    );
  }
}

/** A tool call to the extension, routed like any other: what module hooks get. */
const requestExtension: ExtensionRequest = (name, args, profile, timeoutMs) =>
  sendRequestToExtension({ name, args }, NativeMessageType.CALL_TOOL, timeoutMs, profile);

export const setupTools = (server: Server, options: ToolRouterOptions = {}) => {
  const router = createToolRouter(options);

  // List tools handler
  server.setRequestHandler(ListToolsRequestSchema, router.listTools);

  // Call tool handler
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    router.handleToolCall(
      request.params.name,
      request.params.arguments || {},
      extra?.signal,
      createCallProgressFromExtra(extra as any),
    ),
  );

  const previousOnClose = server.onclose;
  server.onclose = () => {
    router.close();
    previousOnClose?.();
  };
};

export function createToolRouter(options: ToolRouterOptions = {}): ToolRouter {
  const installed = options.modules ?? INSTALLED_MODULES;
  const switches = options.switch ?? moduleSwitch;
  const actionLog = options.actionLog ?? bridgeActionLog;
  const watches = options.watchManager ?? watchManager;
  const inventorySession = options.inventorySession === true;
  const autoFileRules = autoFileRulesFor(installed);

  const enabledModules = (): BridgeModule[] =>
    installed.filter((module) => switches.isEnabled(module.id));
  const installedOwner = (name: string): BridgeModule | undefined =>
    installed.find((module) => module.owns(name));
  /** The module that owns `name`, when it is on. */
  const enabledOwner = (name: string): BridgeModule | undefined => {
    const owner = installedOwner(name);
    return owner && switches.isEnabled(owner.id) ? owner : undefined;
  };
  /** Old tool name -> the module keeping it and the tool it now names. */
  const aliases = new Map<string, { module: BridgeModule; target: string }>();
  for (const module of installed) {
    for (const [alias, target] of Object.entries(module.aliases ?? {})) {
      aliases.set(alias, { module, target });
    }
  }

  // The served catalogue changes only when a module is switched; bridge_info
  // hashes it, so the same array is reused while the switch stays put.
  let servedCache: { key: string; tools: Tool[] } | null = null;
  const servedCatalogue = (): Tool[] => {
    const enabled = enabledModules();
    const key = enabled.map((module) => module.id).join(',');
    if (!servedCache || servedCache.key !== key) {
      servedCache = {
        key,
        tools: withAliasToolSchemas(
          servedToolSchemas(listedToolSchemas(enabled), autoFileRules),
          enabled,
        ),
      };
    }
    return servedCache.tools;
  };

  // One pinned tuple per MCP session (one createToolRouter per transport).
  let session: SessionContext | null = null;

  // A session profile from the environment or the endpoint: pinned and locked
  // before the first call. Outside the allowlist it is refused at that call.
  const sessionProfileOption = options.sessionProfile?.trim() || null;
  let sessionProfileChecked = false;
  const startSessionProfile = (): CallToolResult | null => {
    if (!sessionProfileOption || sessionProfileChecked) return null;
    const allowed = allowedProfiles();
    if (allowed !== null && !allowed.includes(sessionProfileOption)) {
      // Stays unchecked: every call of this session is refused the same way.
      return routeError(
        profileNotAllowedMessage(`the session profile "${sessionProfileOption}"`, allowed),
      );
    }
    sessionProfileChecked = true;
    session = {
      profile: sessionProfileOption,
      tabId: null,
      modules: {},
      pinned_at: new Date().toISOString(),
      generation: profileRegistry.getGeneration(),
      locked: true,
    };
    return null;
  };

  /** ProfileLocked: a locked session names no other profile. */
  const lockRefusal = (named: string | null): string | null => {
    if (!session?.locked || named === null || named === session.profile) return null;
    return (
      `ProfileLocked: this session is locked to profile "${session.profile}" and cannot ` +
      `use profile "${named}". Nothing was sent to the browser.`
    );
  };

  const getRoutingProfile = (callProfile: string | null): string | null =>
    callProfile || session?.profile || null;

  /**
   * Put the session's pinned tab, and the owning module's pin, on a call.
   *
   * Applied to the top-level call and to every nested orchestrator call, so a
   * multi-step operation cannot read one tab and write another. An explicit
   * tabId/windowId always wins, and the module decides what else a call
   * carries (Workato: expected_context, unless allow_context_mismatch:true).
   */
  const withSessionTarget = (
    name: string,
    args: JsonObject,
    routingProfile: string | null,
  ): JsonObject => {
    if (!session) return args;
    const owner = enabledOwner(name);
    const hooks = owner?.session;
    if (!owner || !hooks || !hooks.targets(name)) return args;
    // Tab ids and module pins belong to one Chrome profile: a call routed to
    // another profile (explicit profile arg, or a lease there) gets nothing
    // from this pin.
    if (routingProfile !== null && routingProfile !== session.profile) return args;
    let next = args;
    if (
      session.tabId !== null &&
      typeof args.tabId !== 'number' &&
      typeof args.windowId !== 'number'
    ) {
      next = { ...next, tabId: session.tabId };
    }
    const pin = session.modules[owner.id];
    return pin ? hooks.inject(name, next, pin) : next;
  };

  // One lease table for the bridge; sessionKey marks the leases and tracked
  // tabs THIS MCP session owns. Subagents share the session, so the lease id
  // they pass is what tells their calls apart; other sessions are kept off a
  // leased tab. One bridge-wide sweep timer expires idle leases and tracked tabs.
  const leases = bridgeLeases;
  const sessionKey = newSessionKey();
  const sessionStamp: SessionStamp = {
    pane: options.agentIdentity?.pane ?? null,
    session: options.agentIdentity?.session ?? null,
    mcp_session_started: Date.now(),
  };
  let closed = false;

  const closeLeaseTab = async (
    lease: TabLease,
  ): Promise<{ error: string | null; beforeunloadAccepted: boolean }> => {
    if (viewerStreamManager.isHeld(lease.profile, lease.tabId)) {
      return {
        error: 'a person has control of this tab: it stays open',
        beforeunloadAccepted: false,
      };
    }
    try {
      const reply = await profileRegistry.sendRequest(
        lease.profile,
        { tabId: lease.tabId },
        NativeMessageType.AGENT_TAB_CLOSE,
        15000,
      );
      if (reply?.status !== 'success') {
        return { error: reply?.error || 'the extension refused', beforeunloadAccepted: false };
      }
      if (reply?.data?.skipped === 'kept') {
        return { error: 'a person took this tab: it stays open', beforeunloadAccepted: false };
      }
      // A page that asked to stay can outlive the close: the tab is still open.
      if (reply?.data?.gone === false) {
        return {
          error: 'the tab is still open (its page may be asking to stay)',
          beforeunloadAccepted: false,
        };
      }
      return { error: null, beforeunloadAccepted: reply?.data?.beforeunload_accepted === true };
    } catch (err: any) {
      return { error: err?.message || String(err), beforeunloadAccepted: false };
    }
  };

  /**
   * Close a leased tab on behalf of chrome_session_tabs. Unlike an explicit
   * release, it never closes a tab the user took over: the extension re-checks
   * right before closing and keeps a pinned tab, one on the keep list and one
   * that is active in a focused window.
   */
  const closeLeaseTabForSession = async (lease: TabLease): Promise<LeaseCloseOutcome> => {
    if (viewerStreamManager.isHeld(lease.profile, lease.tabId)) {
      return { status: 'kept', reason: 'held by a person: left open' };
    }
    try {
      const reply = await profileRegistry.sendRequest(
        lease.profile,
        { tabId: lease.tabId, skip_if_focused: true, skip_if_kept: true },
        NativeMessageType.AGENT_TAB_CLOSE,
        15000,
      );
      if (reply?.status !== 'success') {
        return { status: 'error', error: reply?.error || 'the extension refused' };
      }
      const data = reply?.data;
      if (data?.skipped === 'held') {
        return { status: 'kept', reason: 'held by a person: left open' };
      }
      if (data?.skipped === 'kept') {
        return {
          status: 'kept',
          reason: 'pinned, on the keep list or taken by a person: left open, lease released',
          release: true,
        };
      }
      if (data?.skipped === 'active_focused') {
        return { status: 'kept', reason: 'in use (active in a focused window): left open' };
      }
      if (data?.gone === false) {
        return { status: 'kept', reason: 'still open (the page asked to stay): left open' };
      }
      return { status: 'closed' };
    } catch (err: any) {
      return { status: 'error', error: err?.message || String(err) };
    }
  };

  const sessionTabs = new SessionTabs({
    owner: sessionKey,
    leases,
    tracked: bridgeTrackedTabs,
    send: (profile, payload, type, timeoutMs) =>
      profileRegistry.sendRequest(profile, payload, type, timeoutMs),
    closeLeaseTab: closeLeaseTabForSession,
    closeTrackedTab: (profile, tabId, lastUsed) =>
      safeAutoCloseTab(profile, tabId, { kind: 'tracked', lastUsed }),
    rescan: () => scheduleBridgeSweep(),
    releaseTab: (profile, tabId) => releaseTabToPerson(profile, tabId),
  });

  /**
   * The window of `tabId` in `profile`, or null when the profile has no such
   * tab. Reads get_windows_and_tabs once: cheap, and it proves the tab exists
   * before a lease points every later call at it.
   */
  const findTabWindow = async (profile: string, tabId: number): Promise<number | null> => {
    const reply = await profileRegistry.sendRequest(
      profile,
      withLeasedTabs({ name: CORE_TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS, args: {} }, profile),
      NativeMessageType.CALL_TOOL,
      15000,
    );
    const text = reply?.data?.content?.[0]?.text;
    if (reply?.status !== 'success' || typeof text !== 'string') {
      throw new Error(
        `could not list the tabs of profile "${profile}": ${reply?.error || 'no data'}`,
      );
    }
    const windows = JSON.parse(text)?.windows;
    for (const win of Array.isArray(windows) ? windows : []) {
      for (const tab of Array.isArray(win?.tabs) ? win.tabs : []) {
        if (tab?.tabId === tabId) return typeof win.windowId === 'number' ? win.windowId : null;
      }
    }
    return null;
  };

  const handleLeaseTab = async (
    args: JsonObject,
    profile: string | null,
    signal?: AbortSignal,
  ): Promise<CallToolResult> => {
    const target = profile ?? profileRegistry.getActiveProfile();
    if (!target) return routeError('Error: no Chrome profile is connected to lease a tab in.');
    assertProfileAllowed(target);
    requireConnectedProfile(target);

    let tabId: number;
    let windowId: number | null;
    const adopt = args.adopt_tab_id;
    if (adopt !== undefined) {
      if (typeof adopt !== 'number' || !Number.isInteger(adopt) || adopt < 0) {
        return routeError('Error: adopt_tab_id must be a tab id (a non-negative integer).');
      }
      if (viewerStreamManager.isHeld(target, adopt)) {
        return heldByPersonResult();
      }
      const held = leases.findByTab(target, adopt);
      if (held) {
        return routeError(
          held.owner === sessionKey
            ? `Error: tab ${adopt} is already leased as ${held.lease} in this session. Nothing was leased.`
            : `TabLeased: tab ${adopt} is leased by another agent session. Nothing was leased.`,
        );
      }
      let found: number | null;
      try {
        found = await findTabWindow(target, adopt);
      } catch (err: any) {
        return routeError(`Error: ${err?.message || String(err)}. Nothing was leased.`);
      }
      if (found === null) {
        return routeError(
          `Error: tab ${adopt} is not open in profile "${target}". Nothing was leased.`,
        );
      }
      tabId = adopt;
      windowId = found;
    } else {
      const reply = await profileRegistry.sendRequest(
        target,
        {
          url: typeof args.url === 'string' ? args.url : undefined,
          own_window: args.own_window === true,
        },
        NativeMessageType.AGENT_TAB_OPEN,
        20000,
      );
      if (reply?.status !== 'success' || typeof reply?.data?.tabId !== 'number') {
        return routeError(
          `Error: could not open a tab in profile "${target}": ` +
            `${reply?.error || 'no tab id came back'}`,
        );
      }
      tabId = reply.data.tabId;
      windowId = typeof reply.data.windowId === 'number' ? reply.data.windowId : null;
    }

    const now = Date.now();
    const adopted = adopt !== undefined;
    const lease: TabLease = {
      lease: newLeaseId(),
      profile: target,
      tabId,
      windowId,
      owner: sessionKey,
      created_at: Math.max(now, sessionStamp.mcp_session_started),
      last_used: now,
      ...sessionStamp,
      ...(adopted ? { adopted: true } : {}),
      ...(adopted && bridgeTrackedTabs.has(target, tabId) ? { adoptedTracked: true } : {}),
    };
    if (signal?.aborted) {
      // The caller gave up: nobody will ever pass this lease, and holding it
      // would switch the session into strict mode. Close a tab we opened.
      if (!adopted) await closeLeaseTab(lease);
      return routeError('Error: the call was cancelled; no lease was kept.');
    }
    leases.add(lease);
    if (adopted) {
      // Adopting a tracked tab moves it out of idle tracking into lease rules.
      bridgeTrackedTabs.untrack(target, tabId);
    }
    if (closed) {
      markSessionClosed(sessionKey, now);
    } else {
      scheduleBridgeSweep(now);
    }
    // An adopted tab may be the user's: it is not moved into the session's group.
    if (!adopted) void profileActivity.exit(() => sessionTabs.group(target, [tabId]));
    const idleMinutes = getProfileIdleMinutes(target);
    const idleNote =
      idleMinutes === null
        ? 'idle auto-close is off for this profile'
        : `idle leases expire after ${idleMinutes} minutes`;
    const openedTabs = bridgeTrackedTabs.summary(now, sessionKey);
    return leaseResult({
      lease: lease.lease,
      tabId: lease.tabId,
      windowId: lease.windowId,
      profile: lease.profile,
      ...(adopted ? { adopted: true } : {}),
      ...(openedTabs.length > 0 ? { opened_tabs: openedTabs } : {}),
      note:
        'Pass lease on every browser call. While this session holds a lease, calls that name ' +
        `no tab are refused. Release it with chrome_release_tab when done (${idleNote}).` +
        (adopted
          ? ' This tab was adopted, so releasing or expiring the lease leaves it open ' +
            '(chrome_release_tab keep_tab:false closes it).'
          : ''),
    });
  };

  /**
   * chrome_close_tabs must not close a tab another agent of this session holds
   * a lease on: tabIds naming one are refused (release it instead), and a url
   * close is refused while leased tabs exist in that profile, since the url
   * match could reach them.
   */
  const leasedTabCloseGuard = (
    name: string,
    args: JsonObject,
    profile: string | null,
  ): string | null => {
    if (name !== CORE_TOOL_NAMES.BROWSER.CLOSE_TABS || leases.size === 0) return null;
    const target = profile ?? profileRegistry.getActiveProfile();
    if (!target) return null;
    const leased = leases.tabIdsIn(target);
    if (leased.size === 0) return null;
    const ids: unknown[] = Array.isArray(args.tabIds) ? args.tabIds : [];
    const hit = ids.filter((id) => typeof id === 'number' && leased.has(id));
    if (hit.length > 0) {
      return (
        `Error: tab(s) ${hit.join(', ')} are leased (in this session or another agent's); the ` +
        'holder closes them with chrome_release_tab(lease). Nothing was closed.'
      );
    }
    if (typeof args.url === 'string' && args.url.trim() !== '') {
      return (
        'Error: closing by url is refused while agents hold leased tabs in profile ' +
        `"${target}" (the url could match a tab another agent leased). Pass tabIds instead. ` +
        'Nothing was closed.'
      );
    }
    return null;
  };

  /** Refusal text when `tabId` is a tab another MCP session holds a lease on, else null. */
  const foreignLeaseRefusal = (tabId: unknown, profile: string | null): string | null => {
    if (typeof tabId !== 'number' || leases.size === 0) return null;
    const target = profile ?? profileRegistry.getActiveProfile();
    if (!target) return null;
    const held = leases.findByTab(target, tabId);
    if (!held || held.owner === sessionKey) return null;
    const idleMinutes = Math.round((Date.now() - held.last_used) / 60_000);
    const limitMinutes = getProfileIdleMinutes(target);
    const limitText =
      limitMinutes === null
        ? 'idle auto-close is off for this profile'
        : `an idle lease ends after ${limitMinutes} min`;
    return (
      `TabLeased: tab ${tabId} in profile "${target}" is leased by another agent session ` +
      `(idle ${idleMinutes} min; ${limitText}). Nothing ` +
      'was sent. Work in a tab of your own: chrome_lease_tab.'
    );
  };

  const handleReleaseTab = async (args: JsonObject): Promise<CallToolResult> => {
    const id = typeof args.lease === 'string' ? args.lease.trim() : '';
    const lease = leases.get(id);
    if (!lease) {
      return routeError(
        `Error: unknown lease "${args.lease}". Leases of this session: ` +
          `${JSON.stringify(leases.ids(sessionKey))}.`,
      );
    }
    if (viewerStreamManager.isHeld(lease.profile, lease.tabId)) {
      return heldByPersonResult();
    }
    const releaseSlot = !lease.adopted || lease.adoptedTracked ? holdRetiringTab(lease) : undefined;
    try {
      leases.delete(id);
      scheduleBridgeSweep();
      // An adopted tab stays open unless the caller explicitly asks to close it.
      const keep = lease.adopted ? args.keep_tab !== false : args.keep_tab === true;
      // A kept tab is the person's from now on: the extension disarms its
      // beforeunload guard before this call answers (an older one just declines).
      if (keep) await releaseTabToPerson(lease.profile, lease.tabId);
      const close = keep ? null : await closeLeaseTab(lease);
      const closeError = close?.error ?? null;
      forgetDriverTab(lease.profile, lease.tabId);
      // A tab that stayed open with no lease left is the person's from now on.
      if (closeError) await releaseTabToPerson(lease.profile, lease.tabId);
      return leaseResult({
        released: lease.lease,
        tabId: lease.tabId,
        tab_closed: !keep && closeError === null,
        ...(closeError ? { close_error: closeError } : {}),
        // The close went through over a "Leave site?" prompt: unsaved input was dropped.
        ...(close?.beforeunloadAccepted ? { beforeunload_accepted: true } : {}),
      });
    } finally {
      releaseSlot?.();
    }
  };

  /** `{profile, tab_id, <each module's pin fields>, pinned_at}`, or null. */
  const sessionSummary = (): JsonObject | null => {
    if (!session) return null;
    const summary: JsonObject = { profile: session.profile, tab_id: session.tabId };
    for (const module of enabledModules()) {
      if (module.session)
        Object.assign(summary, module.session.summary(session.modules[module.id]));
    }
    summary.pinned_at = session.pinned_at;
    if (session.locked) summary.locked = true;
    return summary;
  };

  const recordOpenedTabs = (
    result: CallToolResult | undefined,
    profile: string | null,
    afterTrack?: (cleaned: CallToolResult | undefined) => void,
  ) => {
    const { tabIds, cleaned } = takeOpenedTabIds(result);
    if (profile === null) {
      // The legacy stdio transport has no profile id for tab hygiene.
      if (tabIds.length > 0 && tabAdmissionInfo()) {
        for (const id of tabIds) recordDriverTab(null, id);
      }
      afterTrack?.(cleaned);
      return cleaned;
    }
    const now = Date.now();
    const newlyTracked = tabIds.filter((id) => !leases.findByTab(profile, id));
    for (const id of newlyTracked)
      bridgeTrackedTabs.track(profile, id, sessionKey, now, sessionStamp);
    if (newlyTracked.length > 0) {
      void profileActivity.exit(() => sessionTabs.group(profile, newlyTracked));
    }
    afterTrack?.(cleaned);
    if (tabIds.length > 0 && closed) markSessionClosed(sessionKey, now);
    else if (newlyTracked.length > 0) scheduleBridgeSweep(now);
    return cleaned;
  };

  /**
   * An extension call the way the router makes one, for a module's bridge-side
   * tools: the same pinned tab and module pin as a top-level call (an
   * orchestrator that reads in one tab must not write in another), and the
   * same file-param resolution, so an orchestrator can pass code_path straight
   * through to the save tool.
   */
  const moduleContext = (routingProfile: string | null): ModuleCallContext => ({
    profile: routingProfile,
    session: sessionSummary(),
    callExtension: async (toolName, toolArgs) => {
      let nestedArgs: JsonObject = withSessionTarget(toolName, toolArgs || {}, routingProfile);
      let nested: PreparedModuleCall | undefined;
      const nestedOwner = enabledOwner(toolName);
      const targetProfile = routingProfile ?? profileRegistry.getActiveProfile();
      if (nestedOwner?.prepare) {
        nested = nestedOwner.prepare(toolName, nestedArgs, targetProfile);
        if (nested.refusal) return routeError(nested.refusal);
        nestedArgs = nested.args;
      }
      if (
        targetProfile &&
        !isAllowedOnHeldTab(toolName, nestedArgs, installed) &&
        typeof nestedArgs?.tabId === 'number' &&
        viewerStreamManager.isHeld(targetProfile, nestedArgs.tabId)
      ) {
        return heldByPersonResult();
      }
      const response = await sendBrowserTool(
        toolName,
        nestedArgs,
        targetProfile,
        (payload, fixedRoute) =>
          sendRequestToExtension(
            payload,
            NativeMessageType.CALL_TOOL,
            120000,
            fixedRoute ? targetProfile : routingProfile,
            installed,
            fixedRoute && targetProfile === null,
            routingProfile !== null,
          ),
        (result) => recordOpenedTabs(result, targetProfile),
        nestedOwner?.opensTab?.(toolName, nestedArgs),
        true,
      );
      if (response.status === 'success') {
        return nested?.finish
          ? nested.finish(response.data, { profile: routingProfile, args: nestedArgs })
          : response.data;
      }
      return {
        content: [{ type: 'text', text: `Error calling tool: ${response.error}` }],
        isError: true,
      };
    },
  });

  const handleToolCall = async (
    requested: string,
    args: any,
    signal?: AbortSignal,
    callMeta?: ActionLogCallMeta,
    progress?: CallProgress,
  ): Promise<CallToolResult> => {
    try {
      const sessionRefusal = startSessionProfile();
      if (sessionRefusal) {
        if (callMeta) callMeta.profile = sessionProfileOption;
        return sessionRefusal;
      }

      // 0. An alias runs the tool it names, while the module keeping it is on.
      // Everything below sees the real name, so routing, the pin, strict mode
      // and auto-file treat the two names alike.
      const alias = aliases.get(requested);
      if (alias && !switches.isEnabled(alias.module.id)) {
        return routeError(aliasOffMessage(alias.module, requested, alias.target));
      }
      const name = alias ? alias.target : requested;
      if (callMeta) callMeta.realTool = name;
      if (isCancelledBeforeStart(name, signal)) {
        return routeError(CANCELLED_BEFORE_START_TEXT);
      }

      // A module switched off on this machine refuses its tools, named, so
      // a session that still has the old tool list learns why.
      const owner = installedOwner(name);
      if (owner && !switches.isEnabled(owner.id)) {
        return routeError(moduleOffMessage(owner, name));
      }

      // 1. Check for Profile Management Admin Tools
      if (name === CORE_TOOL_NAMES.BRIDGE.LIST_PROFILES) {
        const now = Date.now();
        void sweepBridgeTabs(now);
        const defaultProfile = profileRegistry.getActiveProfile();
        if (callMeta) callMeta.profile = session?.profile || defaultProfile;
        const connected = profileRegistry.getConnectedProfiles();
        const agentProfiles = allowedProfiles();
        const activity = profileActivity.snapshot(agentProfiles);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  active_profile: session?.profile || defaultProfile,
                  session_profile: session?.profile ?? null,
                  session_tab_id: session?.tabId ?? null,
                  session_context: sessionSummary(),
                  server_default_profile: defaultProfile,
                  connected_profiles: connected,
                  ...(agentProfiles ? { agent_profiles: agentProfiles } : {}),
                  ...(session?.locked ? { session_locked: true } : {}),
                  ...(inventorySession ? { inventory_session: true } : {}),
                  leases: leases.summary(now, sessionKey),
                  opened_tabs: bridgeTrackedTabs.summary(now, sessionKey),
                  last_call_at: activity.last_call_at,
                  last_call_since: activity.last_call_since,
                  active_watches: watches.activeCountsByProfile(agentProfiles),
                  routing_note: session
                    ? `This session is pinned to profile "${session.profile}"` +
                      (session.tabId !== null ? ` and tab ${session.tabId}` : '') +
                      '. Calls never fall back to another profile or transport.'
                    : connected.length > 0
                      ? 'No profile is pinned: calls follow the bridge default profile, which ' +
                        'can change when profiles connect or disconnect. Pin one with ' +
                        'chrome_switch_profile(profile, tabId).'
                      : 'No Chrome profile is connected: calls go through the legacy ' +
                        'native-messaging host, which has no profile or tab identity.',
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      if (name === CORE_TOOL_NAMES.BRIDGE.SWITCH_PROFILE) {
        const targetProfile = normalizeProfile(args?.profile);
        if (!targetProfile) {
          return routeError('Error: target profile parameter is required.');
        }
        if (callMeta) callMeta.profile = targetProfile;
        assertProfileAllowed(targetProfile);
        const switchLocked = lockRefusal(targetProfile);
        if (switchLocked) return routeError(switchLocked);
        if (!isConnectedProfile(targetProfile)) {
          return routeError(
            `Error: profile "${targetProfile}" is not connected. Connected profiles: ${JSON.stringify(
              profileRegistry.getConnectedProfiles(),
            )}`,
          );
        }
        const nextSessionTabId = normalizeTabId(args?.tabId);
        if (callMeta && nextSessionTabId !== null) callMeta.tabId = nextSessionTabId;
        const foreignPin = foreignLeaseRefusal(nextSessionTabId, targetProfile);
        if (foreignPin) return routeError(foreignPin);
        if (nextSessionTabId !== null) {
          bridgeTrackedTabs.touch(
            targetProfile,
            nextSessionTabId,
            Date.now(),
            sessionKey,
            sessionStamp,
          );
        }
        const profileChanged = session?.profile !== targetProfile;
        const nextTabId =
          nextSessionTabId !== null
            ? nextSessionTabId
            : profileChanged
              ? null
              : (session?.tabId ?? null);
        const next: SessionContext = {
          profile: targetProfile,
          tabId: nextTabId,
          modules: {},
          pinned_at: new Date().toISOString(),
          generation: profileRegistry.getGeneration(),
          ...(session?.locked || args?.lock === true ? { locked: true } : {}),
        };

        // Each module that pins more than the tab reads it off the tab now.
        const pinning = enabledModules().filter((module) => module.session);
        let contextNote = '';
        if (nextTabId !== null) {
          for (const module of pinning) {
            const probe = await module.session!.probe(targetProfile, nextTabId, requestExtension);
            if (probe.pin) next.modules[module.id] = probe.pin;
            else if (probe.note) contextNote += probe.note;
          }
        }
        session = next;
        if (callMeta) callMeta.tabId = next.tabId;

        const summary = sessionSummary();
        const tabLabel =
          pinning.find((module) => module.session?.tabLabel)?.session?.tabLabel ?? 'tab ID';
        const pinned = session;
        return {
          content: [
            {
              type: 'text',
              text:
                `Successfully switched this MCP session to profile context: "${targetProfile}"` +
                (pinned.locked ? ' (locked: this session cannot use another profile)' : '') +
                (pinned.tabId !== null ? ` and ${tabLabel}: ${pinned.tabId}` : '') +
                pinning
                  .map((module) => module.session!.describe(pinned.modules[module.id]))
                  .join('') +
                contextNote +
                `\n${JSON.stringify({ session_context: summary })}`,
            },
          ],
        };
      }

      // Runs across every connected profile, so it bypasses profile routing.
      if (isReloadExtensionTool(name)) {
        // A locked session reloads its own profile only: naming another is
        // refused, and without a name the reload does not fan out.
        const reloadNamed =
          typeof args?.profile === 'string' && args.profile.trim() !== ''
            ? args.profile.trim()
            : null;
        if (callMeta) {
          callMeta.profile = reloadNamed ?? session?.profile ?? profileRegistry.getActiveProfile();
        }
        const reloadLocked = lockRefusal(reloadNamed);
        if (reloadLocked) return routeError(reloadLocked);
        return handleReloadExtensionCall(args, {
          connectedProfiles: () => {
            const allowed = allowedProfiles();
            const connected = profileRegistry.getConnectedProfiles();
            const listed = allowed ? connected.filter((p) => allowed.includes(p)) : connected;
            return session?.locked ? listed.filter((p) => p === session!.profile) : listed;
          },
          connectionSerial: (profile) => profileRegistry.getConnectionSerial(profile),
          defaultProfile: () => {
            if (session?.locked) return session.profile;
            const active = profileRegistry.getActiveProfile();
            const allowed = allowedProfiles();
            return active && allowed && !allowed.includes(active) ? null : active;
          },
          request: (profile, type, payload, timeoutMs) =>
            profileRegistry.sendRequest(profile, payload, type, timeoutMs),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          now: () => Date.now(),
        });
      }

      void sweepBridgeTabs();
      const routed = extractRoutedArgs(args);
      if (routed.profile !== null && !isBridgeInfoTool(name)) {
        if (callMeta) callMeta.profile = routed.profile;
        assertProfileAllowed(routed.profile);
        const locked = lockRefusal(routed.profile);
        if (locked) return routeError(locked);
      }
      if (name === LEASE_TAB_TOOL) {
        const leaseTarget = getRoutingProfile(routed.profile);
        if (callMeta) {
          callMeta.profile = leaseTarget ?? profileRegistry.getActiveProfile();
          if (typeof routed.args.adopt_tab_id === 'number') {
            callMeta.tabId = routed.args.adopt_tab_id;
          }
        }
        // Awaited here so a rejection becomes a tool error, not a protocol error.
        const initial = routed.args.adopt_tab_id === undefined ? reserveAgentTab() : {};
        const admission = initial.atCap ? await retryTabReservation() : initial;
        if (admission.refusal) return routeError(admission.refusal);
        try {
          return await handleLeaseTab(routed.args, leaseTarget, signal);
        } finally {
          admission.release?.();
        }
      }
      if (name === RELEASE_TAB_TOOL) {
        if (callMeta && typeof routed.args.lease === 'string') {
          const held = leases.get(routed.args.lease.trim());
          if (held) {
            callMeta.profile = held.profile;
            callMeta.tabId = held.tabId;
          }
        }
        return await handleReleaseTab(routed.args);
      }
      if (name === SESSION_TABS_TOOL) {
        if (callMeta) {
          callMeta.profile = routed.profile ?? session?.profile ?? null;
        }
        return await sessionTabs.handle(routed.args, routed.profile);
      }

      // A lease names both the profile and the tab of this call.
      let leaseProfile: string | null = null;
      if (routed.args[LEASE_ARG] !== undefined) {
        const applied = applyLease(name, routed.args, leases, Date.now(), sessionKey, sessionStamp);
        if (!applied.ok) return routeError(`Error: ${applied.error}`);
        if (callMeta) {
          callMeta.profile = applied.lease.profile;
          callMeta.tabId = applied.lease.tabId;
        }
        if (routed.profile && routed.profile !== applied.lease.profile) {
          return routeError(
            `Error: lease ${applied.lease.lease} is in profile "${applied.lease.profile}", ` +
              `but the call passed profile "${routed.profile}".`,
          );
        }
        const leaseLocked = lockRefusal(applied.lease.profile);
        if (leaseLocked) return routeError(leaseLocked);
        routed.args = applied.args;
        leaseProfile = applied.lease.profile;
      }
      const routingProfile = getRoutingProfile(leaseProfile ?? routed.profile);
      const effectiveProfile = routingProfile ?? profileRegistry.getActiveProfile();
      if (callMeta) callMeta.profile = effectiveProfile;

      // Watches live in the bridge, outside any one session; start reads its tabs
      // in the routed profile.
      if (isWatchTool(name)) {
        if (name === WATCH_START_TOOL && effectiveProfile) assertProfileAllowed(effectiveProfile);
        // A watch runs its script in the tabs it names: not in a tab another
        // session leased. (A url pattern still reads every tab it matches.)
        if (name === WATCH_START_TOOL && Array.isArray(routed.args.tabIds)) {
          for (const tabId of routed.args.tabIds) {
            const foreign = foreignLeaseRefusal(tabId, routingProfile);
            if (foreign) return routeError(foreign);
          }
          if (effectiveProfile) {
            const now = Date.now();
            for (const tabId of routed.args.tabIds) {
              if (typeof tabId === 'number') {
                bridgeTrackedTabs.touch(effectiveProfile, tabId, now, sessionKey, sessionStamp);
              }
            }
          }
        }
        return await handleWatchToolCall(watches, name, routed.args, effectiveProfile);
      }

      // Browser functions run here: registry files, the run log, and a window
      // of their own driven through tab and tool messages.
      if (isFnTool(name)) {
        return await handleFnToolCall(
          name,
          routed.args,
          {
            callProfile: routed.profile,
            sessionProfile: session?.profile ?? null,
            sessionLocked: session?.locked === true,
            journal: bridgeJournals.get(sessionKey),
            signal,
            onProgress: progress ? (message) => progress.report(message) : undefined,
            onActionMeta: callMeta
              ? (meta) => {
                  callMeta.fnMeta = { ...callMeta.fnMeta, ...meta };
                  if (meta.profile !== undefined) callMeta.profile = meta.profile;
                }
              : undefined,
          },
          fnDeps(),
        );
      }

      // A profile that reconnected may be a different browser session: the
      // owning module re-checks its pin once per registry generation before
      // anything is routed.
      const hooks = owner?.session;
      // The session this check reads; a switch_profile during the probe
      // replaces `session`, and the answer must not land on the new pin.
      const checkedSession = session;
      if (owner && hooks && checkedSession && checkedSession.tabId !== null) {
        const pin = checkedSession.modules[owner.id];
        if (pin && hooks.needsRecheck(name, pin)) {
          const generation = profileRegistry.getGeneration();
          if (generation !== checkedSession.generation) {
            const checked = await hooks.recheck(
              pin,
              { profile: checkedSession.profile, tabId: checkedSession.tabId },
              requestExtension,
            );
            // Both answers concern the session that was read. A re-pin during
            // the probe made it moot: the call goes on under the new pin.
            if (checked.refusal && session === checkedSession) {
              return routeError(checked.refusal);
            }
            // A failed probe leaves the generation alone so the next call retries;
            // the call itself surfaces the real transport failure.
            if (checked.pin && session === checkedSession) {
              checkedSession.modules[owner.id] = checked.pin;
              checkedSession.generation = generation;
            }
          }
        }
      }

      // Strict targeting looks at the caller's own arguments (lease applied),
      // before the session pin is injected: the pin is shared by every agent
      // of the session, so it must not count as naming a tab.
      const strictRefusal = strictTabsViolation(
        name,
        routed.args || {},
        leases.ownedBy(sessionKey) > 0 || strictTabsFromEnv(),
      );
      if (strictRefusal) return routeError(strictRefusal);
      const closeRefusal = leasedTabCloseGuard(name, routed.args || {}, routingProfile);
      if (closeRefusal) return routeError(closeRefusal);
      let effectiveArgs: any = withSessionTarget(name, routed.args || {}, routingProfile);
      if (callMeta && typeof effectiveArgs?.tabId === 'number') {
        callMeta.tabId = effectiveArgs.tabId;
      }
      const allowedOnHeld = isAllowedOnHeldTab(name, effectiveArgs, installed);
      if (!allowedOnHeld && effectiveProfile) {
        const ownerNoteTabId =
          name === 'chrome_owner_tabs' &&
          effectiveArgs?.action === 'note' &&
          typeof effectiveArgs?.tab_id === 'number'
            ? effectiveArgs.tab_id
            : null;
        const directTabId =
          typeof effectiveArgs?.tabId === 'number' ? effectiveArgs.tabId : ownerNoteTabId;
        if (directTabId !== null && viewerStreamManager.isHeld(effectiveProfile, directTabId)) {
          return heldByPersonResult();
        }
        if (
          Array.isArray(effectiveArgs?.tabIds) &&
          effectiveArgs.tabIds.some(
            (id: unknown) =>
              typeof id === 'number' && viewerStreamManager.isHeld(effectiveProfile, id),
          )
        ) {
          return heldByPersonResult();
        }
        if (
          directTabId === null &&
          session &&
          session.profile === effectiveProfile &&
          session.tabId !== null &&
          toolTargetsTab(name) &&
          !(name === CORE_TOOL_NAMES.BROWSER.CLOSE_TABS && Array.isArray(effectiveArgs?.tabIds)) &&
          !(
            name === CORE_TOOL_NAMES.BROWSER.CLOSE_TABS && typeof effectiveArgs?.url === 'string'
          ) &&
          !(name === CORE_TOOL_NAMES.BROWSER.NAVIGATE && effectiveArgs?.newWindow === true) &&
          viewerStreamManager.isHeld(effectiveProfile, session.tabId)
        ) {
          return heldByPersonResult();
        }
      }
      // A tab another session leased is that session's: naming it (or being
      // pinned to it) without its lease is refused.
      if (leaseProfile === null) {
        const foreign = foreignLeaseRefusal(effectiveArgs?.tabId, routingProfile);
        if (foreign) return routeError(foreign);
      }
      if (effectiveProfile && typeof effectiveArgs?.tabId === 'number') {
        const usedAt = Date.now();
        bridgeTrackedTabs.touch(
          effectiveProfile,
          effectiveArgs.tabId,
          usedAt,
          sessionKey,
          sessionStamp,
        );
        if (leaseProfile === null) {
          leases.touchByOwner(effectiveProfile, effectiveArgs.tabId, sessionKey, usedAt);
        }
      }
      // Unredacted output is the bridge's call, never the caller's: drop any
      // rawOutput here, whatever the tool. prepareAutoFileCall sets it again
      // only for chrome_javascript with an explicit out_file.
      if (effectiveArgs && RAW_OUTPUT_ARG in effectiveArgs) {
        effectiveArgs = { ...effectiveArgs };
        delete effectiveArgs[RAW_OUTPUT_ARG];
      }

      // A module's own file params (Workato: recipe out_file / code_path, LCAP
      // content_path): resolved here, since this process has filesystem access.
      let prepared: PreparedModuleCall | undefined;
      if (owner?.prepare) {
        prepared = owner.prepare(name, effectiveArgs || {}, effectiveProfile);
        if (prepared.refusal) return routeError(prepared.refusal);
        effectiveArgs = prepared.args;
      }

      // chrome_fetch_to_file(out_file): the extension replies with the body as
      // base64, which only the file writer below may see. See chrome-fetch-to-file.ts.
      let fetchOutFile: string | undefined;
      if (isFetchToFileTool(name)) {
        const preparedFetch = prepareFetchToFileCall(effectiveArgs || {});
        effectiveArgs = preparedFetch.args;
        fetchOutFile = preparedFetch.outFile;
      }

      // Generic out_file / auto-file for every other read tool and for
      // chrome_screenshot: strip the file params here, spill the result on the
      // way back out. See auto-file.ts.
      let autoFilePlan: AutoFilePlan | undefined;
      {
        const preparedAutoFile = prepareAutoFileCall(name, effectiveArgs || {}, autoFileRules);
        effectiveArgs = preparedAutoFile.args;
        autoFilePlan = preparedAutoFile.plan;
      }

      // A module's bridge-side tools: pure helpers, and orchestrators that drive
      // several extension tools in sequence. Returned as is, like before.
      if (owner?.handle) {
        const handled = owner.handle(name, effectiveArgs || {}, moduleContext(routingProfile));
        if (handled) {
          const settledHandled = await handled;
          if (
            !settledHandled.isError &&
            effectiveProfile &&
            typeof effectiveArgs?.tabId !== 'number' &&
            toolTargetsTab(name)
          ) {
            const now = Date.now();
            const reported = extractResultTabId(settledHandled);
            if (reported !== null)
              bridgeTrackedTabs.touch(effectiveProfile, reported, now, sessionKey, sessionStamp);
            else bridgeTrackedTabs.touchSessionInProfile(effectiveProfile, sessionKey, now);
          }
          return settledHandled;
        }
      }

      // `chrome_bridge_info` reports this build's own identity, locally.
      if (isBridgeInfoTool(name)) {
        return handleBridgeInfoCall(
          {
            connected_profiles: profileRegistry.getConnectedProfiles(),
            session_context: sessionSummary(),
            default_profile: profileRegistry.getActiveProfile(),
            agent_profiles: allowedProfiles(),
            tab_admission: tabAdmissionInfo(),
          },
          servedCatalogue(),
        );
      }

      const recordTabHygieneAfterCall = (result: CallToolResult) =>
        recordOpenedTabs(result, effectiveProfile, (cleaned) => {
          if (
            effectiveProfile &&
            typeof effectiveArgs?.tabId !== 'number' &&
            toolTargetsTab(name) &&
            !cleaned?.isError
          ) {
            const now = Date.now();
            const reported = extractResultTabId(cleaned);
            if (reported !== null) {
              bridgeTrackedTabs.touch(effectiveProfile, reported, now, sessionKey, sessionStamp);
            } else {
              bridgeTrackedTabs.touchSessionInProfile(effectiveProfile, sessionKey, now);
            }
          }
        });

      const response = await sendBrowserTool(
        name,
        effectiveArgs,
        effectiveProfile,
        (payload, fixedRoute) =>
          sendRequestToExtension(
            payload,
            NativeMessageType.CALL_TOOL,
            120000,
            fixedRoute ? effectiveProfile : routingProfile,
            installed,
            fixedRoute && effectiveProfile === null,
            routingProfile !== null,
          ),
        recordTabHygieneAfterCall,
        owner?.opensTab?.(name, effectiveArgs),
      );
      if (response.status === 'success') {
        const toolResult = response.data;
        if (!closed && !toolResult?.isError && isJournalableTool(name)) {
          try {
            bridgeJournals.forSession(sessionKey).record({
              tool: name,
              args: effectiveArgs || {},
              result: toolResult,
              profile: effectiveProfile,
              tabId:
                typeof effectiveArgs?.tabId === 'number'
                  ? effectiveArgs.tabId
                  : extractResultTabId(toolResult),
            });
          } catch {
            // A journal failure must never turn a succeeded call into an error.
          }
        }
        if (prepared?.finish) {
          return await prepared.finish(toolResult, {
            profile: routingProfile,
            args: effectiveArgs,
          });
        }
        if (fetchOutFile) return finishFetchToFile(fetchOutFile, toolResult);
        // A call whose job is to change the pinned context: a pin on the profile
        // that just switched follows it, or its next call reports ContextChanged.
        if (hooks?.isContextChanging(name) && session && session.profile === routingProfile) {
          const followed = hooks.follow(toolResult, session.modules[owner!.id]);
          if (followed) {
            session = {
              ...session,
              modules: { ...session.modules, [owner!.id]: followed },
              generation: profileRegistry.getGeneration(),
            };
          }
        }
        // Single return path for a routed tool response: spill a large result
        // to disk first (the context block is kept out of the file), then stamp
        // the profile into the context block (only this side knows the name).
        return stampContextBlock(applyAutoFile(name, autoFilePlan, toolResult), routingProfile);
      } else {
        return {
          content: [
            {
              type: 'text',
              text: `Error calling tool: ${response.error}`,
            },
          ],
          isError: true,
        };
      }
    } catch (error: any) {
      return {
        content: [
          {
            type: 'text',
            text: `Error calling tool: ${error.message}`,
          },
        ],
        isError: true,
      };
    }
  };

  const listTools = async () => ({ tools: servedToolList(enabledModules(), autoFileRules) });

  // Every way out of a call (a refusal, a bridge-side tool, a routed reply, a
  // cancel) leaves as one JSON object: see foldToolResult.
  const handleToolCallWithCancel = (
    name: string,
    args: any,
    signal?: AbortSignal,
    progress?: CallProgress,
  ) => {
    const startedAt = Date.now();
    const rawArgs =
      args && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    const initialAlias = aliases.get(name);
    const initialRealTool = initialAlias ? initialAlias.target : name;
    const callMeta: ActionLogCallMeta = {
      realTool: initialRealTool,
      profile: session?.profile ?? null,
      tabId: typeof rawArgs.tabId === 'number' ? rawArgs.tabId : null,
      rawArgs,
    };
    const reporter = progress ?? NOOP_CALL_PROGRESS;
    beginInFlightMcpCall();
    reporter.start();
    // Wrap handleToolCall (not raceAbort) so an in-flight call keeps its ALS
    // scope open until the underlying work finishes, even after client cancel.
    // Inventory sessions and `chrome_reload_extension` `check_only: true` probes
    // run outside any call scope so `profileActivity.noteSent` ignores sends.
    const skipProfileActivity =
      inventorySession || (isReloadExtensionTool(initialRealTool) && isCheckOnly(rawArgs));
    const trackedCall = skipProfileActivity
      ? profileActivity.exit(() => handleToolCall(name, args, signal, callMeta, reporter))
      : profileActivity.trackCall(() => handleToolCall(name, args, signal, callMeta, reporter));
    const resultPromise = isCancelledBeforeStart(initialRealTool, signal)
      ? trackedCall
      : raceAbort(trackedCall, signal);
    return resultPromise
      .finally(() => {
        reporter.stop();
        endInFlightMcpCall();
      })
      .then((result) => {
        const folded = foldToolResult(result);
        try {
          actionLog.record({
            startedAt,
            finishedAt: Date.now(),
            session: {
              key: sessionKey,
              pane: sessionStamp.pane,
              session: sessionStamp.session,
            },
            profile: callMeta.profile,
            tool: callMeta.realTool,
            tabId: callMeta.tabId,
            rawArgs: callMeta.rawArgs,
            fnMeta: callMeta.fnMeta,
            result: folded,
          });
        } catch {
          // Never delay or alter the tool result.
        }
        return folded;
      });
  };

  const close = () => {
    if (closed) return;
    closed = true;
    markSessionClosed(sessionKey);
    bridgeJournals.deleteSession(sessionKey);
  };

  return { listTools, handleToolCall: handleToolCallWithCancel, close };
}
