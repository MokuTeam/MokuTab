/**
 * chrome_session_tabs: a name for this MCP session's tabs (a Chrome tab group
 * titled with it) and one call that closes all of them.
 *
 * Which tabs are the session's follows the lease and tab hygiene rules: the
 * leases it holds and the tabs its calls opened (tracked). Another session's
 * tabs and the user's own are never touched; an adopted tab (a lease on an
 * existing tab) is released but stays open.
 */

import { forgetDriverTab, holdRetiringTab } from './tab-admission';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CORE_TOOL_NAMES, NativeMessageType } from '@mokuhub/mokutab-shared';
import type { LeaseTable, TabLease, TrackedTab, TrackedTabTable } from './tab-leases';

export const MAX_SESSION_NAME_CHARS = 40;

type Outcome = 'closed' | 'forget' | 'retry';

/** What closing a leased tab came to: closed, deliberately left open, or failed. */
export type LeaseCloseOutcome =
  | { status: 'closed' }
  | { status: 'kept'; reason: string; release?: boolean }
  | { status: 'error'; error: string };

export interface SessionTabsDeps {
  owner: string;
  leases: LeaseTable;
  tracked: TrackedTabTable;
  /** A request to one profile's extension. */
  send: (profile: string, payload: any, type: string, timeoutMs?: number) => Promise<any>;
  /** Close a leased tab unless the user took it over (pinned, on the keep list, in use). */
  closeLeaseTab: (lease: TabLease) => Promise<LeaseCloseOutcome>;
  /** Close a tracked tab by the tab hygiene rules (never a tab the user visited or is on). */
  closeTrackedTab: (profile: string, tabId: number, lastUsed: number) => Promise<Outcome>;
  /** Re-arm the idle sweep after entries were removed. */
  rescan: () => void;
  /**
   * Hand a tab that stays open back to the person (the extension disarms its
   * beforeunload guard). Skips a tab another lease holds.
   */
  releaseTab: (profile: string, tabId: number) => Promise<unknown>;
}

function result(body: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError };
}

function refusal(message: string): CallToolResult {
  return result({ error: { code: 'ToolError', message } }, true);
}

export class SessionTabs {
  private title: string | null = null;

  constructor(private deps: SessionTabsDeps) {}

  /** The session's name, or null while it has none. */
  get name(): string | null {
    return this.title;
  }

  /** No agent holds the tab any more but it stays open: give it back to the person. */
  private async releaseToPerson(profile: string, tabId: number): Promise<void> {
    try {
      await this.deps.releaseTab(profile, tabId);
    } catch {
      // An older extension declines: it never armed a guard.
    }
  }

  /** Group tabs of this session under its name; a session without a name does nothing. */
  async group(profile: string, tabIds: number[]): Promise<boolean> {
    if (!this.title || tabIds.length === 0) return false;
    try {
      const reply = await this.deps.send(
        profile,
        { tabIds, title: this.title },
        NativeMessageType.AGENT_TAB_GROUP,
        15_000,
      );
      const skipped = reply?.data?.skipped;
      return reply?.status === 'success' && !(Array.isArray(skipped) && skipped.length > 0);
    } catch {
      // An older extension, or one that lost the permission: the tabs stay ungrouped.
      return false;
    }
  }

  private byProfile(
    only: string | null = null,
  ): Map<string, Array<{ tabId: number; lease?: TabLease; tracked?: TrackedTab }>> {
    const out = new Map<string, Array<{ tabId: number; lease?: TabLease; tracked?: TrackedTab }>>();
    const add = (
      profile: string,
      entry: { tabId: number; lease?: TabLease; tracked?: TrackedTab },
    ) => {
      const list = out.get(profile) ?? [];
      list.push(entry);
      out.set(profile, list);
    };
    for (const lease of this.deps.leases.ownedLeases(this.deps.owner)) {
      if (only === null || lease.profile === only)
        add(lease.profile, { tabId: lease.tabId, lease });
    }
    for (const tracked of this.deps.tracked.ownedTabs(this.deps.owner)) {
      if (only === null || tracked.profile === only) {
        add(tracked.profile, { tabId: tracked.tabId, tracked });
      }
    }
    return out;
  }

  /**
   * `profile` is the profile the call was routed to: when it names one, `list`
   * and `close` work on this session's tabs in that profile only. `name` is
   * session-wide (one title for every profile), so it ignores it.
   */
  async handle(
    args: Record<string, unknown>,
    profile: string | null = null,
  ): Promise<CallToolResult> {
    switch (args?.action) {
      case 'name':
        return this.rename(args.name);
      case 'list':
        return this.list(profile);
      case 'close':
        return this.closeAll(profile);
      default:
        return refusal("action must be 'name', 'list' or 'close'.");
    }
  }

  private async rename(raw: unknown): Promise<CallToolResult> {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (name.length < 1 || name.length > MAX_SESSION_NAME_CHARS) {
      return refusal(`name must be 1 to ${MAX_SESSION_NAME_CHARS} characters.`);
    }
    const renamed = this.title !== null && this.title !== name;
    this.title = name;
    const grouped: Array<{ profile: string; tab_ids: number[] }> = [];
    const failed: Array<{ profile: string; tab_ids: number[] }> = [];
    for (const [profile, entries] of this.byProfile()) {
      // An adopted tab may be the user's: it is never moved into a group.
      const tabIds = entries.filter((e) => !e.lease?.adopted).map((e) => e.tabId);
      if (tabIds.length === 0) continue;
      ((await this.group(profile, tabIds)) ? grouped : failed).push({ profile, tab_ids: tabIds });
    }
    return result({
      name,
      ...(renamed ? { renamed: true } : {}),
      grouped,
      ...(failed.length > 0
        ? {
            not_grouped: failed,
            note: 'The extension could not group these tabs (reload it to get the tabGroups permission).',
          }
        : {}),
    });
  }

  private async list(only: string | null): Promise<CallToolResult> {
    const profiles: Record<string, unknown[]> = {};
    for (const [profile, entries] of this.byProfile(only)) {
      const info = await this.tabInfo(profile);
      profiles[profile] = entries.map(({ tabId, lease }) => ({
        tabId,
        url: info.get(tabId)?.url ?? null,
        title: info.get(tabId)?.title ?? null,
        ...(lease ? { lease: lease.lease } : {}),
        ...(lease?.adopted ? { adopted: true } : {}),
        group_title: lease?.adopted ? null : this.title,
      }));
    }
    return result({ name: this.title, profiles });
  }

  /** url and title of every open tab of a profile, by tab id; empty when unreadable. */
  private async tabInfo(profile: string): Promise<Map<number, { url?: string; title?: string }>> {
    const info = new Map<number, { url?: string; title?: string }>();
    try {
      const reply = await this.deps.send(
        profile,
        { name: CORE_TOOL_NAMES.BROWSER.GET_WINDOWS_AND_TABS, args: {} },
        NativeMessageType.CALL_TOOL,
        20_000,
      );
      const text = reply?.data?.content?.[0]?.text;
      const windows = typeof text === 'string' ? JSON.parse(text)?.windows : null;
      for (const win of Array.isArray(windows) ? windows : []) {
        for (const tab of Array.isArray(win?.tabs) ? win.tabs : []) {
          if (typeof tab?.tabId === 'number')
            info.set(tab.tabId, { url: tab.url, title: tab.title });
        }
      }
    } catch {
      // url and title stay null.
    }
    return info;
  }

  private async closeAll(only: string | null): Promise<CallToolResult> {
    const leases = this.deps.leases
      .ownedLeases(this.deps.owner)
      .filter((lease) => only === null || lease.profile === only);
    const tracked = this.deps.tracked
      .ownedTabs(this.deps.owner)
      .filter((tab) => only === null || tab.profile === only);
    const closed: Array<{ profile: string; tabId: number; reason: string }> = [];
    const kept: Array<{ profile: string; tabId: number; reason: string }> = [];
    const tasks: Array<Promise<void>> = [];

    for (const lease of leases) {
      const releaseSlot =
        !lease.adopted || lease.adoptedTracked ? holdRetiringTab(lease) : undefined;
      this.deps.leases.delete(lease.lease);
      const { profile, tabId } = lease;
      if (lease.adopted) {
        kept.push({ profile, tabId, reason: 'adopted tab: lease released, tab left open' });
        tasks.push(this.releaseToPerson(profile, tabId).finally(releaseSlot));
        continue;
      }
      tasks.push(
        this.deps
          .closeLeaseTab(lease)
          .then((outcome) => {
            if (outcome.status === 'closed') {
              forgetDriverTab(profile, tabId);
              closed.push({ profile, tabId, reason: 'leased by this session' });
              return;
            }
            // A tab the user took over (pinned or listed) is no longer the
            // session's: the lease stays released, or a profile with idle close
            // off would hold it, and refuse calls without a lease, for good.
            // Any other tab is still the session's: the lease goes back, so the
            // sweep retries.
            if (outcome.status === 'kept' && outcome.release) forgetDriverTab(profile, tabId);
            else this.deps.leases.add(lease);
            kept.push({
              profile,
              tabId,
              reason:
                outcome.status === 'kept' ? outcome.reason : `could not close: ${outcome.error}`,
            });
          })
          .finally(releaseSlot),
      );
    }
    for (const tab of tracked) {
      const releaseSlot = holdRetiringTab(tab);
      this.deps.tracked.untrack(tab.profile, tab.tabId);
      const { profile, tabId } = tab;
      tasks.push(
        this.deps
          .closeTrackedTab(profile, tabId, tab.last_used)
          .then(async (outcome) => {
            if (outcome === 'closed') {
              forgetDriverTab(profile, tabId);
              closed.push({ profile, tabId, reason: 'opened by this session' });
            } else if (outcome === 'forget') {
              await this.releaseToPerson(profile, tabId);
              kept.push({
                profile,
                tabId,
                reason:
                  'left open: already closed, visited by the user, pinned or on the keep list',
              });
            } else {
              // Back in the table with fresh use, as the idle sweep does on a retry.
              this.deps.tracked.restore(tab, Date.now());
              kept.push({
                profile,
                tabId,
                reason: 'in use (active in a focused window) or unreachable',
              });
            }
          })
          .finally(releaseSlot),
      );
    }
    await Promise.all(tasks);
    this.deps.rescan();
    return result({ closed, kept });
  }
}
