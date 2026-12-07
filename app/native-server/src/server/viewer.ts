/**
 * Viewer API (phase 1): agent identity headers, bearer token lifecycle, and
 * the GET /view/tabs snapshot across every connected Chrome profile.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CORE_TOOL_NAMES, NativeMessageType } from '@mokuhub/mokutab-shared';
import { dataDir, type DataDirOptions } from '../data-dir';
import {
  bridgeLeases,
  bridgeTrackedTabs,
  withLeasedTabs,
  type LeaseTable,
  type TrackedTabTable,
} from '../mcp/tab-leases';
import { profileRegistry, type ProfileRegistry } from './profile-registry';

export const AGENT_PANE_HEADER = 'x-mokutab-agent-pane';
export const AGENT_SESSION_HEADER = 'x-mokutab-agent-session';
export const AGENT_PANE_HEADER_CANONICAL = 'X-MokuTab-Agent-Pane';
export const AGENT_SESSION_HEADER_CANONICAL = 'X-MokuTab-Agent-Session';
export const AGENT_PANE_ENV = 'MOKUTAB_AGENT_PANE';
export const AGENT_SESSION_ENV = 'MOKUTAB_AGENT_SESSION';
export const MAX_AGENT_ID_LENGTH = 200;
export const VIEW_TOKEN_FILENAME = 'view-token';
export const VIEWER_API_VERSION = 1;

export interface AgentIdentity {
  pane: string | null;
  session: string | null;
}

export interface ViewerTabHolder {
  kind: 'agent' | 'person';
  since: string;
}

export interface ViewerTab {
  pane: string | null;
  session: string | null;
  mcp_session_started: string;
  profile: string;
  tab_id: number;
  window_id: number | null;
  url: string | null;
  title: string | null;
  kind: 'lease' | 'opened';
  since: string;
  holder: ViewerTabHolder;
}

export interface ViewerTabsResponse {
  version: 1;
  tabs: ViewerTab[];
}

/**
 * Validate an opaque agent identity string: trim whitespace, and reject
 * non-strings, empty strings, values over 200 characters, or non-printable ASCII.
 */
export function sanitizeAgentId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_AGENT_ID_LENGTH) return null;
  if (!/^[\x20-\x7e]+$/.test(trimmed)) return null;
  return trimmed;
}

/** Read X-MokuTab-Agent-Pane and X-MokuTab-Agent-Session from an HTTP request. */
export function requestedAgentIdentity(request: {
  headers?: Record<string, unknown>;
}): AgentIdentity {
  return {
    pane: sanitizeAgentId(request.headers?.[AGENT_PANE_HEADER]),
    session: sanitizeAgentId(request.headers?.[AGENT_SESSION_HEADER]),
  };
}

/** Upstream headers built from MOKUTAB_AGENT_PANE and MOKUTAB_AGENT_SESSION, if set. */
export function agentIdentityHeaders(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const pane = sanitizeAgentId(env[AGENT_PANE_ENV]);
  const session = sanitizeAgentId(env[AGENT_SESSION_ENV]);
  if (pane === null && session === null) return undefined;
  const headers: Record<string, string> = {};
  if (pane !== null) headers[AGENT_PANE_HEADER_CANONICAL] = pane;
  if (session !== null) headers[AGENT_SESSION_HEADER_CANONICAL] = session;
  return headers;
}

/** Path to the viewer bearer token file inside the bridge data directory. */
export function viewTokenPath(options?: DataDirOptions): string {
  return path.join(dataDir(options), VIEW_TOKEN_FILENAME);
}

/**
 * Generate a fresh 32-byte hex bearer token and write it atomically with
 * mode 0600 to `<dataDir()>/view-token`. Never logs or returns the token in errors.
 */
export function writeViewToken(options?: DataDirOptions): string {
  const token = randomBytes(32).toString('hex');
  const target = viewTokenPath(options);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${VIEW_TOKEN_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, token, { encoding: 'utf8', mode: 0o600 });
    // Enforce 0600 before rename so umask cannot widen permissions on creation.
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
  return token;
}

/** Constant-time check of `Authorization: Bearer <token>` against the active token. */
export function isValidBearerToken(authorization: unknown, expected: string | null): boolean {
  if (!expected || typeof authorization !== 'string') return false;
  const match = /^Bearer (\S+)$/i.exec(authorization);
  if (!match) return false;
  const actualBuf = Buffer.from(match[1], 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/** Whether a request URL targets the `/view` surface. */
export function isViewPath(url: string): boolean {
  const pathOnly = url.split('?')[0];
  return pathOnly === '/view' || pathOnly.startsWith('/view/');
}

interface LiveTabInfo {
  windowId: number | null;
  url: string | null;
  title: string | null;
}

async function fetchProfileTabs(
  profile: string,
  registry: ProfileRegistry,
): Promise<Map<number, LiveTabInfo>> {
  const map = new Map<number, LiveTabInfo>();
  try {
    const reply = await registry.sendRequest(
      profile,
      withLeasedTabs({ name: CORE_TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS, args: {} }, profile),
      NativeMessageType.CALL_TOOL,
      10_000,
    );
    const text = reply?.data?.content?.[0]?.text;
    const windows = typeof text === 'string' ? JSON.parse(text)?.windows : null;
    for (const win of Array.isArray(windows) ? windows : []) {
      const windowId = typeof win?.windowId === 'number' ? win.windowId : null;
      for (const tab of Array.isArray(win?.tabs) ? win.tabs : []) {
        if (typeof tab?.tabId !== 'number') continue;
        map.set(tab.tabId, {
          windowId,
          url: typeof tab.url === 'string' ? tab.url : null,
          title: typeof tab.title === 'string' ? tab.title : null,
        });
      }
    }
  } catch {
    // Leave live fields null when a profile fails to answer.
  }
  return map;
}

interface ViewerCandidate {
  kind: 'lease' | 'opened';
  profile: string;
  tabId: number;
  windowId: number | null;
  createdAt: number;
  pane: string | null;
  session: string | null;
  mcpSessionStarted: number;
}

/**
 * Collect every active leased or opened tab held by open MCP sessions across
 * all connected profiles, optionally filtered by exact `pane` and/or `session`.
 */
export async function collectViewerTabs(
  filters: { pane?: string | null; session?: string | null } = {},
  deps: {
    leases?: LeaseTable;
    tracked?: TrackedTabTable;
    registry?: ProfileRegistry;
  } = {},
): Promise<ViewerTabsResponse> {
  const leases = deps.leases ?? bridgeLeases;
  const tracked = deps.tracked ?? bridgeTrackedTabs;
  const registry = deps.registry ?? profileRegistry;

  const candidates: ViewerCandidate[] = [];
  const leasedKeys = new Set<string>();

  for (const lease of leases.activeLeases()) {
    leasedKeys.add(`${lease.profile}:${lease.tabId}`);
    candidates.push({
      kind: 'lease',
      profile: lease.profile,
      tabId: lease.tabId,
      windowId: lease.windowId,
      createdAt: lease.created_at,
      pane: lease.pane ?? null,
      session: lease.session ?? null,
      mcpSessionStarted: lease.mcp_session_started ?? lease.created_at,
    });
  }

  for (const tab of tracked.activeTabs()) {
    if (leasedKeys.has(`${tab.profile}:${tab.tabId}`)) continue;
    candidates.push({
      kind: 'opened',
      profile: tab.profile,
      tabId: tab.tabId,
      windowId: null,
      createdAt: tab.created_at,
      pane: tab.pane ?? null,
      session: tab.session ?? null,
      mcpSessionStarted: tab.mcp_session_started ?? tab.created_at,
    });
  }

  const paneFilter =
    typeof filters.pane === 'string' && filters.pane.length > 0 ? filters.pane : null;
  const sessionFilter =
    typeof filters.session === 'string' && filters.session.length > 0 ? filters.session : null;

  const filtered = candidates.filter((entry) => {
    if (paneFilter !== null && entry.pane !== paneFilter) return false;
    if (sessionFilter !== null && entry.session !== sessionFilter) return false;
    return true;
  });

  const connected = new Set(registry.getConnectedProfiles());
  const profilesToQuery = [...new Set(filtered.map((entry) => entry.profile))].filter((profile) =>
    connected.has(profile),
  );

  const liveByProfile = new Map<string, Map<number, LiveTabInfo>>();
  await Promise.all(
    profilesToQuery.map(async (profile) => {
      liveByProfile.set(profile, await fetchProfileTabs(profile, registry));
    }),
  );

  const tabs: ViewerTab[] = filtered.map((entry) => {
    const live = liveByProfile.get(entry.profile)?.get(entry.tabId);
    const sinceIso = new Date(entry.createdAt).toISOString();
    return {
      pane: entry.pane,
      session: entry.session,
      mcp_session_started: new Date(entry.mcpSessionStarted).toISOString(),
      profile: entry.profile,
      tab_id: entry.tabId,
      window_id: live?.windowId ?? entry.windowId,
      url: live ? live.url : null,
      title: live ? live.title : null,
      kind: entry.kind,
      since: sinceIso,
      holder: {
        kind: 'agent',
        since: sinceIso,
      },
    };
  });

  return {
    version: VIEWER_API_VERSION,
    tabs,
  };
}
