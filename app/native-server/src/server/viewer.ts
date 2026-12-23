/**
 * Viewer API (phase 1): bearer token lifecycle, /file token guard, path and
 * filter validation, and the GET /view/tabs snapshot with per-profile
 * single-flight coalescing and 2 s caching.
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
import { viewerStreamManager } from './viewer-stream';

export const VIEW_TOKEN_FILENAME = 'view-token';
export const VIEWER_API_VERSION = 1;
export const PROFILE_TABS_CACHE_TTL_MS = 2_000;
export const PROFILE_TABS_TIMEOUT_MS = 3_000;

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

export interface WriteViewTokenOptions extends DataDirOptions {
  platform?: NodeJS.Platform;
  renameSync?: typeof fs.renameSync;
}

/** Path to the viewer bearer token file inside the bridge data directory. */
export function viewTokenPath(options?: DataDirOptions): string {
  return path.join(dataDir(options), VIEW_TOKEN_FILENAME);
}

function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  const realpath = fs.realpathSync.native ?? fs.realpathSync;
  let canonical: string;
  try {
    canonical = realpath(resolved);
  } catch {
    const parent = path.dirname(resolved);
    try {
      canonical = path.join(realpath(parent), path.basename(resolved));
    } catch {
      canonical = resolved;
    }
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Whether `filePath` resolves to the viewer token file or one of its atomic
 * temporary files in the same directory.
 */
export function isViewTokenFile(filePath: string, options?: DataDirOptions): boolean {
  const tokenPath = viewTokenPath(options);
  const candidate = canonicalPath(filePath);
  const tokenTarget = canonicalPath(tokenPath);
  if (candidate === tokenTarget) return true;
  if (path.dirname(candidate) === path.dirname(tokenTarget)) {
    const base = path.basename(candidate);
    const normalizedBase = process.platform === 'win32' ? base.toLowerCase() : base;
    if (normalizedBase === VIEW_TOKEN_FILENAME || /^\.view-token\..+\.tmp$/.test(normalizedBase)) {
      return true;
    }
  }
  try {
    const candStat = fs.statSync(path.resolve(filePath), { bigint: true });
    const tokenStat = fs.statSync(tokenPath, { bigint: true });
    if (
      candStat.dev === tokenStat.dev &&
      candStat.ino === tokenStat.ino &&
      candStat.ino !== BigInt(0)
    ) {
      return true;
    }
  } catch {
    // Missing file or unstatable path: fall back to the path checks above.
  }
  return false;
}

/**
 * Generate a fresh 32-byte hex bearer token and write it atomically with
 * mode 0600 to `<dataDir()>/view-token`. Removes any stale token file on
 * failure. Never logs or returns the token in errors.
 */
export function writeViewToken(options?: WriteViewTokenOptions): string {
  const token = randomBytes(32).toString('hex');
  const target = viewTokenPath(options);
  const dir = path.dirname(target);
  const tmp = path.join(
    dir,
    `.${VIEW_TOKEN_FILENAME}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const platform = options?.platform ?? process.platform;
  const rename = options?.renameSync ?? fs.renameSync;

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, token, { encoding: 'utf8', mode: 0o600 });
    // Enforce 0600 before rename so umask cannot widen permissions on creation.
    fs.chmodSync(tmp, 0o600);
    try {
      rename(tmp, target);
    } catch (err: any) {
      if (platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY')) {
        rename(tmp, target);
      } else {
        throw err;
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    try {
      fs.rmSync(target, { force: true });
    } catch {
      // Best-effort removal of stale token file.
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

function matchesViewSegment(rawPath: string): boolean {
  const normalized = rawPath.replace(/^\/+/, '/');
  return normalized === '/view' || normalized.startsWith('/view/');
}

/**
 * Whether a request URL or resolved route targets the `/view` surface,
 * checking both raw and percent-decoded path segments.
 */
export function isViewPath(url: string | undefined): boolean {
  if (!url) return false;
  const rawPath = url.split('?')[0];
  if (matchesViewSegment(rawPath)) return true;
  try {
    return matchesViewSegment(decodeURIComponent(rawPath));
  } catch {
    return false;
  }
}

export type ViewTabsFilterResult =
  | { ok: true; pane: string | null; session: string | null }
  | { ok: false };

/** Validate optional `?pane=` and `?session=` query parameters (reject empty or repeated). */
export function parseViewTabsFilter(
  query: Record<string, unknown> | undefined,
): ViewTabsFilterResult {
  if (!query) return { ok: true, pane: null, session: null };
  const readSingle = (key: 'pane' | 'session'): { valid: boolean; value: string | null } => {
    if (!Object.prototype.hasOwnProperty.call(query, key) || query[key] === undefined) {
      return { valid: true, value: null };
    }
    const raw = query[key];
    if (typeof raw !== 'string') return { valid: false, value: null };
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { valid: false, value: null };
    return { valid: true, value: trimmed };
  };
  const pane = readSingle('pane');
  const session = readSingle('session');
  if (!pane.valid || !session.valid) return { ok: false };
  return { ok: true, pane: pane.value, session: session.value };
}

/** Read the exact tab once. Never route a tool, renew the lease or consult the viewer cache. */
export async function previewLeaseTarget(id: string) {
  const lease = bridgeLeases.get(id);
  if (!lease || lease.session_closed || lease.grace_until !== undefined) return null;
  const { profile, tabId, owner, created_at } = lease;
  const serial = profileRegistry.getConnectionSerial(profile);
  if (serial === null) return null;
  try {
    const reply = await profileRegistry.sendRequest(
      profile,
      { tabId, origin_only: true },
      NativeMessageType.AGENT_TAB_INFO,
      PROFILE_TABS_TIMEOUT_MS,
    );
    const data = reply?.data;
    if (
      bridgeLeases.get(id) !== lease ||
      lease.session_closed ||
      lease.grace_until !== undefined ||
      lease.owner !== owner ||
      lease.created_at !== created_at ||
      lease.profile !== profile ||
      lease.tabId !== tabId ||
      profileRegistry.getConnectionSerial(profile) !== serial ||
      reply?.status !== 'success' ||
      data?.exists !== true ||
      data.tabId !== tabId ||
      typeof data.origin !== 'string'
    )
      return null;
    // Older extensions return a URL without confirming there is no pending navigation.
    const url = new URL(data.origin);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== data.origin)
      return null;
    return { profile, tab_id: tabId, origin: url.origin };
  } catch {
    return null;
  }
}

interface LiveTabInfo {
  windowId: number | null;
  url: string | null;
  title: string | null;
}

type ProfileTabsResult =
  | { answered: true; fetchedAt: number; tabs: Map<number, LiveTabInfo> }
  | { answered: false };

interface ProfileCacheSlot {
  inflight?: { serial: number | null; promise: Promise<ProfileTabsResult> };
  cached?: { serial: number | null; at: number; result: ProfileTabsResult };
}

const profileTabsCache = new WeakMap<ProfileRegistry, Map<string, ProfileCacheSlot>>();

/** Clear cached `/view/tabs` profile snapshots (tests). */
export function clearViewerTabsCache(registry: ProfileRegistry = profileRegistry): void {
  profileTabsCache.delete(registry);
}

function cacheFor(registry: ProfileRegistry): Map<string, ProfileCacheSlot> {
  let map = profileTabsCache.get(registry);
  if (!map) {
    map = new Map();
    profileTabsCache.set(registry, map);
  }
  return map;
}

async function fetchProfileTabs(
  profile: string,
  registry: ProfileRegistry,
  timeoutMs: number,
  fetchedAt: number,
): Promise<ProfileTabsResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const requestPromise = registry.sendRequest(
      profile,
      withLeasedTabs({ name: CORE_TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS, args: {} }, profile),
      NativeMessageType.CALL_TOOL,
      timeoutMs,
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('profile tab query timed out')), timeoutMs);
      timer.unref?.();
    });
    const reply = await Promise.race([requestPromise, timeoutPromise]);
    if (reply?.status !== 'success') return { answered: false };
    const text = reply?.data?.content?.[0]?.text;
    if (typeof text !== 'string') return { answered: false };
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.windows)) return { answered: false };

    const map = new Map<number, LiveTabInfo>();
    for (const win of parsed.windows) {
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
    return { answered: true, fetchedAt, tabs: map };
  } catch {
    return { answered: false };
  } finally {
    clearTimeout(timer);
  }
}

async function getProfileTabsCached(
  profile: string,
  registry: ProfileRegistry,
  options: { now: () => number; cacheTtlMs: number; timeoutMs: number },
): Promise<ProfileTabsResult> {
  const map = cacheFor(registry);
  let slot = map.get(profile);
  if (!slot) {
    slot = {};
    map.set(profile, slot);
  }
  const serial = registry.getConnectionSerial(profile);
  const ts = options.now();
  if (
    slot.cached &&
    slot.cached.serial === serial &&
    options.cacheTtlMs > 0 &&
    ts - slot.cached.at < options.cacheTtlMs
  ) {
    return slot.cached.result;
  }
  if (slot.inflight && slot.inflight.serial === serial) {
    return slot.inflight.promise;
  }
  const promise = fetchProfileTabs(profile, registry, options.timeoutMs, ts).then((result) => {
    if (slot!.inflight?.promise === promise) {
      slot!.inflight = undefined;
    }
    slot!.cached = { serial, at: options.now(), result };
    return result;
  });
  slot.inflight = { serial, promise };
  return promise;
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
    now?: () => number;
    cacheTtlMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<ViewerTabsResponse> {
  const leases = deps.leases ?? bridgeLeases;
  const tracked = deps.tracked ?? bridgeTrackedTabs;
  const registry = deps.registry ?? profileRegistry;
  const now = deps.now ?? Date.now;
  const cacheTtlMs = deps.cacheTtlMs ?? PROFILE_TABS_CACHE_TTL_MS;
  const timeoutMs = deps.timeoutMs ?? PROFILE_TABS_TIMEOUT_MS;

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

  const liveByProfile = new Map<string, ProfileTabsResult>();
  await Promise.all(
    profilesToQuery.map(async (profile) => {
      liveByProfile.set(
        profile,
        await getProfileTabsCached(profile, registry, { now, cacheTtlMs, timeoutMs }),
      );
    }),
  );

  const tabs: ViewerTab[] = [];
  for (const entry of filtered) {
    const profileRes = liveByProfile.get(entry.profile);
    let windowId = entry.windowId;
    let url: string | null = null;
    let title: string | null = null;

    if (profileRes?.answered) {
      const live = profileRes.tabs.get(entry.tabId);
      if (live) {
        windowId = live.windowId ?? entry.windowId;
        url = live.url;
        title = live.title;
      } else if (entry.createdAt < profileRes.fetchedAt) {
        // An answering profile that no longer lists a pre-query tab proves the tab closed.
        // Entries created at or after fetchedAt may simply be newer than the cached snapshot.
        continue;
      }
    }

    const sinceIso = new Date(entry.createdAt).toISOString();
    const personHolder = viewerStreamManager.getHolder(entry.profile, entry.tabId);
    tabs.push({
      pane: entry.pane,
      session: entry.session,
      mcp_session_started: new Date(entry.mcpSessionStarted).toISOString(),
      profile: entry.profile,
      tab_id: entry.tabId,
      window_id: windowId,
      url,
      title,
      kind: entry.kind,
      since: sinceIso,
      holder: personHolder ?? {
        kind: 'agent',
        since: sinceIso,
      },
    });
  }

  return {
    version: VIEWER_API_VERSION,
    tabs,
  };
}
