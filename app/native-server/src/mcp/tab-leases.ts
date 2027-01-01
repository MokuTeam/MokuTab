/**
 * Tab leases: one tab per agent when several agents share an MCP session.
 *
 * Subagents of one client session reuse the same MCP session, so the session
 * pin (profile + tab) is shared by all of them and cannot tell them apart. The
 * only per-caller identity that survives is what the caller passes, so an agent
 * leases a tab (chrome_lease_tab), gets a token back and passes it on every
 * call. The bridge turns the token into the profile and tabId, and while a
 * session holds a lease it refuses that session's tab-targeting calls that
 * name no tab at all: under parallel agents "the active tab" is always
 * somebody else's.
 *
 * The table is one per bridge, not one per session: several client sessions
 * share the browser too, so a tab leased in one is off limits to the others
 * (a call naming it without its lease is refused, and the extension leaves it
 * out when a call names no tab). The token is the capability: whoever passes
 * it uses the tab.
 *
 * Tabs opened without a lease (chrome_navigate new tab/window or page-opened
 * new_tabs) are tracked separately in TrackedTabTable for idle/session cleanup
 * without triggering strict targeting.
 */

import { randomBytes } from 'crypto';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  CORE_TOOL_NAMES,
  DEFAULT_IDLE_CLOSE_MINUTES,
  MAX_IDLE_CLOSE_MINUTES,
  MIN_IDLE_CLOSE_MINUTES,
  normalizeIdleCloseMinutes,
} from '@mokuhub/mokutab-shared';
import { installedToolSchemas } from './catalogue';
import { readEnv } from '../env';
import { firstText, readContextBlock } from './tool-result';

export const LEASE_TAB_TOOL = CORE_TOOL_NAMES.BROWSER.LEASE_TAB;
export const RELEASE_TAB_TOOL = CORE_TOOL_NAMES.BROWSER.RELEASE_TAB;
export const SESSION_TABS_TOOL = CORE_TOOL_NAMES.BROWSER.SESSION_TABS;
export const LEASE_ARG = 'lease';
export {
  DEFAULT_IDLE_CLOSE_MINUTES,
  MAX_IDLE_CLOSE_MINUTES,
  MIN_IDLE_CLOSE_MINUTES,
  normalizeIdleCloseMinutes,
};
/** Grace period after an MCP session closes before closing its un-adopted tabs. */
export const SESSION_CLOSE_GRACE_MS = 2 * 60 * 1000;
export const STRICT_TABS_ENV = 'MOKUTAB_STRICT_TABS';

const DEFAULT_IDLE_MS = DEFAULT_IDLE_CLOSE_MINUTES * 60 * 1000;

const LEASE_PROPERTY = {
  type: 'string',
  // Served on every tab tool: the long form lives in chrome_lease_tab.
  description: 'Lease from chrome_lease_tab: targets its tab and profile. Use instead of tabId.',
};

/** Tools that never target a tab, or that manage targeting themselves. */
const STRICT_EXEMPT = new Set<string>([
  CORE_TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS,
  LEASE_TAB_TOOL,
  RELEASE_TAB_TOOL,
  CORE_TOOL_NAMES.BRIDGE.LIST_PROFILES,
  CORE_TOOL_NAMES.BRIDGE.SWITCH_PROFILE,
  CORE_TOOL_NAMES.BRIDGE.BRIDGE_INFO,
  CORE_TOOL_NAMES.BRIDGE.RELOAD_EXTENSION,
]);

export interface SessionStamp {
  pane: string | null;
  session: string | null;
  mcp_session_started: number;
}

export interface TabLease {
  lease: string;
  profile: string;
  tabId: number;
  windowId: number | null;
  /** The MCP session that took the lease. */
  owner: string;
  created_at: number;
  last_used: number;
  /**
   * Leased from an existing tab (adopt_tab_id) rather than opened by the
   * lease: it may be a tab the user works in, so the bridge never closes it
   * on expiry and release keeps it unless keep_tab:false is explicit.
   */
  adopted?: boolean;
  /** An adopted tab that was already tracked as agent-opened. */
  adoptedTracked?: boolean;
  /** Timestamp when the owning session's close grace expires, if closed. */
  grace_until?: number;
  pane?: string | null;
  session?: string | null;
  mcp_session_started?: number;
  /** True once the owning MCP session closed (stays true across sweep retries until reclaimed). */
  session_closed?: boolean;
}

export interface TrackedTab {
  profile: string;
  tabId: number;
  owner: string;
  created_at: number;
  last_used: number;
  grace_until?: number;
  pane?: string | null;
  session?: string | null;
  mcp_session_started?: number;
  /** True once the owning MCP session closed (stays true across sweep retries until reclaimed). */
  session_closed?: boolean;
}

export type IdleMsResolver = (profile: string) => number | null;

/** Input properties of every installed tool (core and modules, on or off), built once. */
let schemaProperties: Map<string, Record<string, unknown>> | null = null;

function propertiesOf(name: string): Record<string, unknown> {
  if (!schemaProperties) {
    schemaProperties = new Map();
    for (const tool of installedToolSchemas()) {
      const props = ((tool.inputSchema as any)?.properties ?? {}) as Record<string, unknown>;
      schemaProperties.set(tool.name, props);
    }
  }
  return schemaProperties.get(name) ?? {};
}

/** The tool's schema has a tabId, so it targets a tab. */
export function toolTargetsTab(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(propertiesOf(name), 'tabId');
}

function toolHasBackground(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(propertiesOf(name), 'background');
}

/** Add an optional `lease` to every tool that takes a tabId. */
export function withLeaseToolSchemas(tools: Tool[]): Tool[] {
  return tools.map((tool) => {
    if (tool.name === LEASE_TAB_TOOL || tool.name === RELEASE_TAB_TOOL) return tool;
    const inputSchema = (tool.inputSchema || {}) as Record<string, any>;
    const properties = inputSchema.properties || {};
    if (!properties.tabId || properties[LEASE_ARG]) return tool;
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        type: 'object' as const,
        properties: { ...properties, [LEASE_ARG]: LEASE_PROPERTY },
      },
    };
  });
}

/** The token is the capability to use the tab, from any session: 64 random bits. */
export function newLeaseId(): string {
  return `L${randomBytes(8).toString('hex')}`;
}

/**
 * When `idleMs` is null (Off), active entries have no deadline, while closed
 * sessions still expire at `graceUntil` so dead sessions are forgotten without
 * closing any tabs.
 */
function entryDeadline(
  lastUsed: number,
  graceUntil: number | undefined,
  idleMs: number | null,
): number | null {
  const idleAt = idleMs === null ? null : lastUsed + idleMs;
  if (idleAt !== null && graceUntil !== undefined) return Math.min(idleAt, graceUntil);
  return idleAt ?? graceUntil ?? null;
}

/** The leases of one bridge, each owned by the MCP session that took it. */
export class LeaseTable {
  private leases = new Map<string, TabLease>();

  add(lease: TabLease): void {
    this.leases.set(lease.lease, lease);
  }

  get(id: string): TabLease | undefined {
    return this.leases.get(id);
  }

  /** The lease that holds `tabId` in `profile`, whoever owns it. */
  findByTab(profile: string, tabId: number): TabLease | undefined {
    for (const lease of this.leases.values()) {
      if (lease.profile === profile && lease.tabId === tabId) return lease;
    }
    return undefined;
  }

  delete(id: string): boolean {
    return this.leases.delete(id);
  }

  get size(): number {
    return this.leases.size;
  }

  agentLeases(): TabLease[] {
    return [...this.leases.values()].filter((lease) => !lease.adopted || lease.adoptedTracked);
  }

  /** How many leases `owner` holds: what switches that session to strict targeting. */
  ownedBy(owner: string): number {
    let count = 0;
    for (const lease of this.leases.values()) if (lease.owner === owner) count++;
    return count;
  }

  /** Forget every lease (tests). */
  clear(): void {
    this.leases.clear();
  }

  /** Mark every lease owned by `owner` as waiting out session-close grace. */
  markSessionClosed(owner: string, graceUntil: number): boolean {
    let matched = false;
    for (const lease of this.leases.values()) {
      if (lease.owner !== owner) continue;
      lease.grace_until =
        lease.grace_until !== undefined ? Math.min(lease.grace_until, graceUntil) : graceUntil;
      lease.session_closed = true;
      matched = true;
    }
    return matched;
  }

  /** Refresh a lease owned by `owner` when targeted by tabId directly. */
  touchByOwner(profile: string, tabId: number, owner: string, now: number): boolean {
    const lease = this.findByTab(profile, tabId);
    if (!lease || lease.owner !== owner) return false;
    lease.last_used = now;
    if (lease.grace_until !== undefined) delete lease.grace_until;
    if (lease.session_closed) delete lease.session_closed;
    return true;
  }

  /** Leases belonging to MCP sessions that are still open. */
  activeLeases(): TabLease[] {
    return [...this.leases.values()].filter(
      (l) => l.grace_until === undefined && !l.session_closed,
    );
  }

  /** Reset `last_used` for every lease in `profile` (e.g. when idle setting changes). */
  touchProfile(profile: string, now: number): void {
    for (const lease of this.leases.values()) {
      if (lease.profile === profile) lease.last_used = now;
    }
  }

  /** Drop every lease in `profile` without closing tabs (e.g. Chrome restarted). */
  dropProfile(profile: string): boolean {
    let removed = false;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.profile === profile) {
        this.leases.delete(id);
        removed = true;
      }
    }
    return removed;
  }

  /** Remove and return every lease past its profile's idle time or session-close grace. */
  takeExpired(now: number, idleMsFor: IdleMsResolver = () => DEFAULT_IDLE_MS): TabLease[] {
    const expired: TabLease[] = [];
    for (const lease of this.leases.values()) {
      const due = entryDeadline(lease.last_used, lease.grace_until, idleMsFor(lease.profile));
      if (due !== null && now >= due) expired.push(lease);
    }
    for (const lease of expired) this.leases.delete(lease.lease);
    return expired;
  }

  /** Earliest timestamp when any lease becomes due for expiry, or null when none. */
  nextDeadline(idleMsFor: IdleMsResolver = () => DEFAULT_IDLE_MS): number | null {
    let earliest: number | null = null;
    for (const lease of this.leases.values()) {
      const due = entryDeadline(lease.last_used, lease.grace_until, idleMsFor(lease.profile));
      if (due !== null && (earliest === null || due < earliest)) earliest = due;
    }
    return earliest;
  }

  /**
   * Every lease as `owner` may see it: its own with the token, another
   * session's without (the tab to stay away from, not a tab to use).
   */
  summary(now: number, owner: string) {
    return [...this.leases.values()].map((l) => ({
      ...(l.owner === owner ? { lease: l.lease } : { other_session: true }),
      profile: l.profile,
      tabId: l.tabId,
      windowId: l.windowId,
      idle_ms: now - l.last_used,
      ...(l.adopted ? { adopted: true } : {}),
    }));
  }

  /** Every leased tab in `profile`, whoever owns the lease. */
  tabIdsIn(profile: string): Set<number> {
    const ids = new Set<number>();
    for (const lease of this.leases.values()) if (lease.profile === profile) ids.add(lease.tabId);
    return ids;
  }

  /** The leases `owner` holds. */
  ownedLeases(owner: string): TabLease[] {
    return [...this.leases.values()].filter((l) => l.owner === owner);
  }

  /** The lease tokens of `owner`. */
  ids(owner: string): string[] {
    return [...this.leases.values()].filter((l) => l.owner === owner).map((l) => l.lease);
  }
}

/** Tabs opened by an MCP session without a lease (navigate new tab/window or page new_tabs). */
export class TrackedTabTable {
  private entries = new Map<string, TrackedTab>();

  private key(profile: string, tabId: number): string {
    return `${profile}:${tabId}`;
  }

  track(profile: string, tabId: number, owner: string, now: number, stamp?: SessionStamp): void {
    const k = this.key(profile, tabId);
    const existing = this.entries.get(k);
    if (existing) {
      existing.owner = owner;
      existing.last_used = now;
      delete existing.grace_until;
      delete existing.session_closed;
      if (stamp) {
        existing.pane = stamp.pane;
        existing.session = stamp.session;
        existing.mcp_session_started = stamp.mcp_session_started;
        existing.created_at = Math.max(now, stamp.mcp_session_started);
      }
      return;
    }
    this.entries.set(k, {
      profile,
      tabId,
      owner,
      created_at: stamp ? Math.max(now, stamp.mcp_session_started) : now,
      last_used: now,
      ...(stamp
        ? {
            pane: stamp.pane,
            session: stamp.session,
            mcp_session_started: stamp.mcp_session_started,
          }
        : {}),
    });
  }

  /** Re-insert an entry after a skipped or failed auto-close, resetting last_used. */
  restore(entry: TrackedTab, now: number, graceUntil?: number): boolean {
    const k = this.key(entry.profile, entry.tabId);
    if (this.entries.has(k)) return false;
    this.entries.set(k, {
      profile: entry.profile,
      tabId: entry.tabId,
      owner: entry.owner,
      created_at: entry.created_at,
      last_used: now,
      ...(entry.pane !== undefined ? { pane: entry.pane } : {}),
      ...(entry.session !== undefined ? { session: entry.session } : {}),
      ...(entry.mcp_session_started !== undefined
        ? { mcp_session_started: entry.mcp_session_started }
        : {}),
      ...(entry.session_closed ? { session_closed: true } : {}),
      ...(graceUntil !== undefined ? { grace_until: graceUntil } : {}),
    });
    return true;
  }

  touch(
    profile: string,
    tabId: number,
    now: number,
    callerOwner?: string,
    stamp?: SessionStamp,
  ): boolean {
    const entry = this.entries.get(this.key(profile, tabId));
    if (!entry) return false;
    entry.last_used = now;
    if (entry.grace_until !== undefined || entry.session_closed) {
      delete entry.grace_until;
      delete entry.session_closed;
      if (callerOwner) {
        entry.owner = callerOwner;
        if (stamp) {
          entry.pane = stamp.pane;
          entry.session = stamp.session;
          entry.mcp_session_started = stamp.mcp_session_started;
          entry.created_at = Math.max(now, stamp.mcp_session_started);
        } else {
          entry.created_at = now;
        }
      }
    }
    return true;
  }

  /** Refresh every tracked tab owned by `owner` in `profile` (for tabless calls). */
  touchSessionInProfile(profile: string, owner: string, now: number): boolean {
    let touched = false;
    for (const entry of this.entries.values()) {
      if (entry.profile !== profile || entry.owner !== owner) continue;
      entry.last_used = now;
      if (entry.grace_until !== undefined) delete entry.grace_until;
      if (entry.session_closed) delete entry.session_closed;
      touched = true;
    }
    return touched;
  }

  /** Reset `last_used` for every tracked tab in `profile` (e.g. when idle setting changes). */
  touchProfile(profile: string, now: number): void {
    for (const entry of this.entries.values()) {
      if (entry.profile === profile) entry.last_used = now;
    }
  }

  /** Drop every tracked tab in `profile` without closing tabs (e.g. Chrome restarted). */
  dropProfile(profile: string): boolean {
    let removed = false;
    for (const [k, entry] of this.entries.entries()) {
      if (entry.profile === profile) {
        this.entries.delete(k);
        removed = true;
      }
    }
    return removed;
  }

  untrack(profile: string, tabId: number): boolean {
    return this.entries.delete(this.key(profile, tabId));
  }

  get(profile: string, tabId: number): TrackedTab | undefined {
    return this.entries.get(this.key(profile, tabId));
  }

  all(): TrackedTab[] {
    return [...this.entries.values()];
  }

  has(profile: string, tabId: number): boolean {
    return this.entries.has(this.key(profile, tabId));
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  markSessionClosed(owner: string, graceUntil: number): boolean {
    let matched = false;
    for (const entry of this.entries.values()) {
      if (entry.owner !== owner) continue;
      entry.grace_until =
        entry.grace_until !== undefined ? Math.min(entry.grace_until, graceUntil) : graceUntil;
      entry.session_closed = true;
      matched = true;
    }
    return matched;
  }

  /** Tracked tabs belonging to MCP sessions that are still open. */
  activeTabs(): TrackedTab[] {
    return [...this.entries.values()].filter(
      (e) => e.grace_until === undefined && !e.session_closed,
    );
  }

  takeExpired(now: number, idleMsFor: IdleMsResolver = () => DEFAULT_IDLE_MS): TrackedTab[] {
    const expired: TrackedTab[] = [];
    for (const entry of this.entries.values()) {
      const due = entryDeadline(entry.last_used, entry.grace_until, idleMsFor(entry.profile));
      if (due !== null && now >= due) expired.push(entry);
    }
    for (const entry of expired) this.entries.delete(this.key(entry.profile, entry.tabId));
    return expired;
  }

  nextDeadline(idleMsFor: IdleMsResolver = () => DEFAULT_IDLE_MS): number | null {
    let earliest: number | null = null;
    for (const entry of this.entries.values()) {
      const due = entryDeadline(entry.last_used, entry.grace_until, idleMsFor(entry.profile));
      if (due !== null && (earliest === null || due < earliest)) earliest = due;
    }
    return earliest;
  }

  /** The tabs `owner` opened without a lease. */
  ownedTabs(owner: string): TrackedTab[] {
    return [...this.entries.values()].filter((entry) => entry.owner === owner);
  }

  summary(now: number, owner: string) {
    return [...this.entries.values()]
      .filter((entry) => entry.owner === owner)
      .map((entry) => ({
        profile: entry.profile,
        tabId: entry.tabId,
        idle_ms: now - entry.last_used,
      }));
  }
}

/** The one lease table of this bridge process. */
export const bridgeLeases = new LeaseTable();

/** The one tracked-tab table of this bridge process. */
export const bridgeTrackedTabs = new TrackedTabTable();

/**
 * A tool call carries the tabs leased in its profile (when there are any), so
 * the extension leaves them out when the call names no tab: "the first
 * Workato tab" must never be a tab some agent leased. The extension keeps the
 * list of the latest call, so EVERY tool call to a profile goes through here:
 * one that left it out would read as "no leases".
 */
export function withLeasedTabs<T extends object>(payload: T, profile: string): T {
  if (bridgeLeases.size === 0) return payload;
  const leasedTabs = [...bridgeLeases.tabIdsIn(profile)];
  return leasedTabs.length > 0 ? { ...payload, leasedTabs } : payload;
}

/** An id for one MCP session, to mark the leases it takes. */
export function newSessionKey(): string {
  return `S${randomBytes(6).toString('hex')}`;
}

export type LeaseApplication =
  | { ok: true; args: Record<string, any>; lease: TabLease }
  | { ok: false; error: string };

/**
 * Turn `lease` in a call's args into its tabId (and background:true where the
 * tool has that switch). The profile check is the caller's: it knows the
 * explicit routing argument.
 */
export function applyLease(
  name: string,
  args: Record<string, any>,
  table: LeaseTable,
  now: number,
  owner: string,
  stamp?: SessionStamp,
): LeaseApplication {
  const id = args[LEASE_ARG];
  if (typeof id !== 'string' || id.trim() === '') {
    return { ok: false, error: 'lease must be the string returned by chrome_lease_tab.' };
  }
  const lease = table.get(id.trim());
  if (!lease) {
    return {
      ok: false,
      error:
        `UnknownLease: no lease "${id}" (unknown or expired). Leases of this session: ${JSON.stringify(table.ids(owner))}. ` +
        'Take a new one with chrome_lease_tab.',
    };
  }
  if (typeof args.tabId === 'number' && args.tabId !== lease.tabId) {
    return {
      ok: false,
      error: `lease ${lease.lease} is tab ${lease.tabId}, but the call also passed tabId ${args.tabId}. Pass one of them.`,
    };
  }
  const { [LEASE_ARG]: _lease, ...rest } = args;
  const next: Record<string, any> = { ...rest, tabId: lease.tabId };
  if (toolHasBackground(name) && next.background === undefined) next.background = true;
  lease.last_used = now;
  if (lease.grace_until !== undefined || lease.session_closed) {
    // A reconnected session passed the lease token during grace: claim ownership.
    delete lease.grace_until;
    delete lease.session_closed;
    lease.owner = owner;
    if (stamp) {
      lease.pane = stamp.pane;
      lease.session = stamp.session;
      lease.mcp_session_started = stamp.mcp_session_started;
      lease.created_at = Math.max(now, stamp.mcp_session_started);
    } else {
      lease.created_at = now;
    }
  }
  return { ok: true, args: next, lease };
}

export function strictTabsFromEnv(): boolean {
  return readEnv(STRICT_TABS_ENV) === '1';
}

/**
 * Refusal text when strict targeting applies and the call names no tab, else
 * null. `args` must be the caller's own arguments after the lease is applied
 * but BEFORE the session pin is injected: a pinned tab is shared by every
 * agent of the session, so it cannot satisfy strict mode.
 */
export function strictTabsViolation(
  name: string,
  args: Record<string, any>,
  strict: boolean,
): string | null {
  if (!strict || STRICT_EXEMPT.has(name) || !toolTargetsTab(name)) return null;
  if (typeof args.tabId === 'number') return null;
  return (
    'StrictTabs: pass lease (from chrome_lease_tab) or tabId; parallel agents must not act on ' +
    'the active tab. Nothing was sent.'
  );
}

export function leaseResult(body: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], isError };
}

function isTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Read and strip the structured `opened_tab_ids` side field attached by the
 * extension. Never parses agent-visible text or page-controlled titles/URLs.
 */
export function takeOpenedTabIds(result: CallToolResult | undefined): {
  tabIds: number[];
  cleaned: CallToolResult | undefined;
} {
  if (!result || typeof result !== 'object') return { tabIds: [], cleaned: result };
  const raw = result as CallToolResult & { opened_tab_ids?: unknown; admitted_tab_ids?: unknown };
  const { opened_tab_ids, admitted_tab_ids, ...rest } = raw;
  const ids = new Set<number>();
  for (const field of [raw.isError ? undefined : opened_tab_ids, admitted_tab_ids]) {
    if (!Array.isArray(field)) continue;
    for (const id of field) if (isTabId(id)) ids.add(id);
  }
  const hasField = 'opened_tab_ids' in raw || 'admitted_tab_ids' in raw;
  return { tabIds: [...ids], cleaned: hasField ? rest : result };
}

/**
 * Extract the tab id reported by a tool reply (trailing JSON context block or
 * top-level `tabId` / `tab_id`), or null when the bridge cannot tell which tab ran.
 */
export function extractResultTabId(result: CallToolResult | undefined): number | null {
  if (!result || result.isError) return null;
  const ctx = readContextBlock(result);
  if (ctx) {
    if (isTabId(ctx.tab_id)) return ctx.tab_id;
    if (isTabId(ctx.tabId)) return ctx.tabId;
  }
  const text = firstText(result);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (isTabId(parsed.tabId)) return parsed.tabId;
      if (isTabId(parsed.tab_id)) return parsed.tab_id;
      if (isTabId(parsed.context?.tab_id)) return parsed.context.tab_id;
      if (isTabId(parsed.context?.tabId)) return parsed.context.tabId;
    }
  } catch {
    // Non-JSON text reply with no context block.
  }
  return null;
}

/** Read closed and handed-back IDs from chrome_close_tabs and strip its internal side field. */
export function takeRetiredTabIds(
  result: CallToolResult | undefined,
  includeKept: boolean,
): { tabIds: number[]; cleaned: CallToolResult | undefined } {
  if (!result) return { tabIds: [], cleaned: result };
  const { kept_tab_ids, ...rest } = result;
  const ids = new Set<number>(
    includeKept && Array.isArray(kept_tab_ids) ? kept_tab_ids.filter(isTabId) : [],
  );
  const text = firstText(result);
  if (!result.isError && text) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed?.closedTabIds)) {
        for (const id of parsed.closedTabIds.filter(isTabId)) ids.add(id);
      }
      if (includeKept && Array.isArray(parsed?.keptTabIds)) {
        for (const id of parsed.keptTabIds.filter(isTabId)) ids.add(id);
      }
    } catch {
      // Ignore non-JSON replies.
    }
  }
  return { tabIds: [...ids], cleaned: 'kept_tab_ids' in result ? rest : result };
}
