/**
 * Tabs for parallel agents (chrome_lease_tab / chrome_release_tab).
 *
 * The bridge asks for a tab per lease; the extension opens it without ever
 * focusing anything, so agents working in parallel do not fight over the
 * user's active tab. By default every agent tab lives in one shared "agents"
 * window per profile; own_window gives a tab a window of its own, which keeps
 * it the visible tab of that window (screenshots, chrome_computer). A capture
 * that needs a visible tab moves a hidden agents-window tab out on its own
 * (promoteToOwnWindow), so own_window is an optimisation, not a requirement.
 */

import {
  matchesKeepPattern,
  normalizeKeepPatterns,
  type TabKeepReason,
} from '@mokuhub/mokutab-shared';
import { STORAGE_KEYS } from '@/common/constants';
import { readTabKeepPatterns } from '@/common/tab-hygiene';
import { heldByPersonErrorPayload, isHeldTab } from './held-tabs';

const AGENT_WINDOW_KEY = 'agentWindowId';
const DEFAULT_URL = 'about:blank';

export interface AgentTabOpenArgs {
  url?: unknown;
  own_window?: unknown;
}

export interface AgentTab {
  tabId: number;
  windowId: number;
}

// Survives a service-worker restart via storage.session; verified before use.
let agentWindowId: number | null = null;

async function rememberedAgentWindow(): Promise<number | null> {
  let id = agentWindowId;
  if (id === null) {
    try {
      const stored = await chrome.storage.session.get(AGENT_WINDOW_KEY);
      const value = stored[AGENT_WINDOW_KEY];
      id = typeof value === 'number' ? value : null;
    } catch {
      id = null;
    }
  }
  if (id === null) return null;
  try {
    await chrome.windows.get(id);
    agentWindowId = id;
    return id;
  } catch {
    // The user closed it (or it closed with its last tab).
    agentWindowId = null;
    return null;
  }
}

async function rememberAgentWindow(id: number): Promise<void> {
  agentWindowId = id;
  try {
    await chrome.storage.session.set({ [AGENT_WINDOW_KEY]: id });
  } catch {
    // Memory alone is enough until the next service-worker restart.
  }
}

async function openWindow(url: string): Promise<AgentTab> {
  const win = await chrome.windows.create({ url, focused: false });
  const tab = win?.tabs?.[0];
  if (!win || typeof win.id !== 'number' || typeof tab?.id !== 'number') {
    throw new Error('Chrome did not return the new window and its tab.');
  }
  return { tabId: tab.id, windowId: win.id };
}

export async function openAgentTab(args: AgentTabOpenArgs): Promise<AgentTab> {
  const url = typeof args?.url === 'string' && args.url.trim() !== '' ? args.url : DEFAULT_URL;
  if (args?.own_window === true) return openWindow(url);

  const windowId = await rememberedAgentWindow();
  if (windowId !== null) {
    const tab = await chrome.tabs.create({ windowId, url, active: false });
    if (typeof tab.id !== 'number') throw new Error('Chrome did not return the new tab.');
    return { tabId: tab.id, windowId };
  }
  const created = await openWindow(url);
  await rememberAgentWindow(created.windowId);
  return created;
}

/**
 * Move a tab out of the shared agents window into an unfocused window of its
 * own, where it is the visible tab (captureVisibleTab only shoots that one).
 * Returns the new window id, or null when the tab is not in the agents window:
 * a tab anywhere else is the user's (or adopted from the user) and stays put.
 */
export async function promoteToOwnWindow(tabId: number): Promise<number | null> {
  const windowId = await rememberedAgentWindow();
  if (windowId === null) return null;
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
  if (tab.windowId !== windowId) return null;
  const win = await chrome.windows.create({ tabId, focused: false });
  if (!win || typeof win.id !== 'number') {
    throw new Error('Chrome did not return the window the tab was moved to.');
  }
  return win.id;
}

export interface AgentTabInfo {
  exists: boolean;
  tabId: number;
  windowId?: number;
  url?: string;
  /** Chrome's tab status: 'loading' or 'complete'. */
  status?: string;
  title?: string;
  /** Whether this tab is active in its window. */
  active?: boolean;
  /** Whether its window currently has OS/browser focus. */
  window_focused?: boolean;
  /** Epoch ms when Chrome last accessed this tab (when available). */
  last_accessed?: number;
  /** The wait ran out before the tab finished loading. */
  timed_out?: boolean;
  /** Whether the user pinned this tab. */
  pinned?: boolean;
  /** Present when tab hygiene must never close this tab. */
  keep?: TabKeepReason;
}

const MAX_TAB_WAIT_MS = 120_000;

async function isWindowFocused(windowId: number | undefined): Promise<boolean> {
  if (typeof windowId !== 'number') return false;
  try {
    const win = await chrome.windows.get(windowId);
    return Boolean(win?.focused);
  } catch {
    return false;
  }
}

function describeTab(tabId: number, tab: chrome.tabs.Tab | null, timedOut = false): AgentTabInfo {
  if (!tab) return { exists: false, tabId };
  return {
    exists: true,
    tabId,
    windowId: tab.windowId,
    url: tab.url || tab.pendingUrl || '',
    status: tab.status,
    title: tab.title,
    ...(timedOut ? { timed_out: true } : {}),
  };
}

async function describeTabWithFocus(
  tabId: number,
  tab: chrome.tabs.Tab | null,
  timedOut = false,
): Promise<AgentTabInfo> {
  const info = describeTab(tabId, tab, timedOut);
  if (!tab) return info;
  const active = Boolean(tab.active);
  // Chrome sets window.focused to false whenever another OS app is in the foreground,
  // so report last_accessed too to let the bridge tell whether the user visited it.
  const lastAccessed = (tab as { lastAccessed?: unknown }).lastAccessed;
  const keep = await keepReason(tab);
  return {
    ...info,
    pinned: Boolean(tab.pinned),
    ...(keep ? { keep } : {}),
    active,
    window_focused: active ? await isWindowFocused(tab.windowId) : false,
    ...(typeof lastAccessed === 'number' ? { last_accessed: lastAccessed } : {}),
  };
}

// The keep list, read once and refreshed when the popup saves it, so a tab poll
// costs no storage round trip.
let keepPatterns: string[] | null = null;
let keepListening = false;

async function currentKeepPatterns(): Promise<string[]> {
  if (!keepListening) {
    keepListening = true;
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && STORAGE_KEYS.TAB_KEEP_PATTERNS in changes) {
          keepPatterns = normalizeKeepPatterns(changes[STORAGE_KEYS.TAB_KEEP_PATTERNS]?.newValue);
        }
      });
    } catch {
      // No change events: read every time instead of caching.
      keepListening = false;
    }
  }
  if (keepListening && keepPatterns !== null) return keepPatterns;
  const read = await readTabKeepPatterns(chrome.storage.local);
  if (keepListening) keepPatterns = read;
  return read;
}

/** Pinned tabs and tabs on the profile's keep list are never closed by tab hygiene. */
async function keepReason(tab: chrome.tabs.Tab): Promise<TabKeepReason | undefined> {
  if (tab.pinned) return 'pinned';
  const patterns = await currentKeepPatterns();
  if (patterns.length === 0) return undefined;
  // During a navigation url is still the page being left: either one keeps the tab.
  return matchesKeepPattern(tab.url, patterns) || matchesKeepPattern(tab.pendingUrl, patterns)
    ? 'url_pattern'
    : undefined;
}

async function getTabOrNull(tabId: number): Promise<chrome.tabs.Tab | null> {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

function waitMs(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(0, n), MAX_TAB_WAIT_MS);
}

/**
 * Resolve when the tab reports status 'complete' (or closes, or the wait runs
 * out). `start` runs after the listeners are attached; when it is given only a
 * load that starts after it counts (a 'loading' or URL change, then
 * 'complete'), so a navigation cannot be satisfied by the page it replaces
 * finishing its own load.
 */
function waitTabComplete(
  tabId: number,
  timeoutMs: number,
  start?: () => Promise<unknown>,
): Promise<AgentTabInfo> {
  return new Promise((resolve, reject) => {
    let done = false;
    let started = !start;
    const detach = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
    const finish = (info: AgentTabInfo) => {
      if (done) return;
      done = true;
      detach();
      resolve(info);
    };
    const onUpdated = (
      id: number,
      change: { status?: string; url?: string },
      tab: chrome.tabs.Tab,
    ) => {
      if (id !== tabId) return;
      if (change.status === 'loading' || change.url !== undefined) started = true;
      if (started && change.status === 'complete') finish(describeTab(tabId, tab));
    };
    const onRemoved = (id: number) => {
      if (id === tabId) finish(describeTab(tabId, null));
    };
    const timer = setTimeout(() => {
      void getTabOrNull(tabId).then((tab) => finish(describeTab(tabId, tab, tab !== null)));
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (start) {
      // Promise.resolve().then: a start that throws synchronously still detaches.
      Promise.resolve()
        .then(start)
        .catch((error) => {
          if (done) return;
          done = true;
          detach();
          reject(error);
        });
      return;
    }
    void getTabOrNull(tabId).then((tab) => {
      if (!tab || tab.status === 'complete') finish(describeTab(tabId, tab));
    });
  });
}

/** Where a tab is and whether it finished loading; wait_complete_ms waits for that. */
export async function agentTabInfo(args: {
  tabId?: unknown;
  wait_complete_ms?: unknown;
}): Promise<AgentTabInfo> {
  const tabId = args?.tabId;
  if (typeof tabId !== 'number') throw new Error('tabId must be a number.');
  const wait = waitMs(args?.wait_complete_ms, 0);
  if (wait === 0) return describeTabWithFocus(tabId, await getTabOrNull(tabId));
  const waited = await waitTabComplete(tabId, wait);
  return waited.exists
    ? describeTabWithFocus(tabId, await getTabOrNull(tabId), waited.timed_out)
    : waited;
}

/**
 * Load a URL in a tab and wait for the new page to finish loading. The tab
 * must exist: unlike chrome_navigate there is no fallback to another tab.
 */
export async function navigateAgentTab(args: {
  tabId?: unknown;
  url?: unknown;
  timeout_ms?: unknown;
}): Promise<AgentTabInfo> {
  const tabId = args?.tabId;
  const url = args?.url;
  if (typeof tabId !== 'number') throw new Error('tabId must be a number.');
  if (isHeldTab(tabId)) {
    throw new Error(JSON.stringify(heldByPersonErrorPayload()));
  }
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new Error('url must be an http(s) URL.');
  }
  const current = await getTabOrNull(tabId);
  if (!current) return describeTab(tabId, null);
  // A change of the hash alone loads nothing, so there is no load to wait for.
  const withoutHash = (u: string) => u.replace(/#.*$/, '');
  if (current.url && withoutHash(current.url) === withoutHash(url) && current.url !== url) {
    await chrome.tabs.update(tabId, { url });
    return describeTab(tabId, await getTabOrNull(tabId));
  }
  return waitTabComplete(tabId, waitMs(args?.timeout_ms, 60_000), () =>
    chrome.tabs.update(tabId, { url }),
  );
}

/**
 * Close a tab. `gone` says whether it is really gone afterwards: a page with a
 * leave-page prompt can outlive the call. With `skipIfFocused`, an active tab
 * in the focused window is left open and reported as `skipped: 'active_focused'`.
 * With `skipIfKept`, a pinned tab or one on the keep list is left open and
 * reported as `skipped: 'kept'`: checked here, right before the close, because
 * the user may pin the tab after the bridge asked about it.
 */
export async function closeAgentTab(
  tabId: unknown,
  options?: { skipIfFocused?: boolean; skipIfKept?: boolean },
): Promise<{ closed: boolean; gone: boolean; skipped?: 'active_focused' | 'kept' | 'held' }> {
  if (typeof tabId !== 'number') throw new Error('tabId must be a number.');
  if (isHeldTab(tabId)) {
    if (options?.skipIfFocused === true || options?.skipIfKept === true) {
      return { closed: false, gone: false, skipped: 'held' };
    }
    throw new Error(JSON.stringify(heldByPersonErrorPayload()));
  }
  if (options?.skipIfFocused === true || options?.skipIfKept === true) {
    const tab = await getTabOrNull(tabId);
    if (!tab) return { closed: false, gone: true };
    if (options.skipIfKept === true && (await keepReason(tab))) {
      return { closed: false, gone: false, skipped: 'kept' };
    }
    if (options.skipIfFocused === true && tab.active && (await isWindowFocused(tab.windowId))) {
      return { closed: false, gone: false, skipped: 'active_focused' };
    }
  }
  let closed: boolean;
  try {
    await chrome.tabs.remove(tabId);
    closed = true;
  } catch {
    // Already gone: releasing a lease on a closed tab is fine.
    closed = false;
  }
  return { closed, gone: (await getTabOrNull(tabId)) === null };
}

// ---------------------------------------------------------------------------
// Tab groups (chrome_session_tabs)
// ---------------------------------------------------------------------------

const GROUP_COLORS = [
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
] as const;

/** The same name always gets the same color. */
export function groupColorFor(title: string): (typeof GROUP_COLORS)[number] {
  let hash = 0;
  for (let i = 0; i < title.length; i++) hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}

async function isNormalWindow(windowId: number): Promise<boolean> {
  try {
    return (await chrome.windows.get(windowId)).type === 'normal';
  } catch {
    // Unknown: let the grouping call decide.
    return true;
  }
}

export interface GroupAgentTabsResult {
  grouped: number[];
  skipped: Array<{ tabId: number; reason: string }>;
}

/**
 * Put the given tabs into a tab group titled `title`, one group per window: the
 * window's existing group with that title when there is one. Only the tabs
 * named are touched, so another session's tabs never move. A tab that is
 * already in a group of another title is moved: that is how a renamed session
 * retitles its tabs (Chrome drops the old group once it is empty).
 */
export async function groupAgentTabs(args: {
  tabIds?: unknown;
  title?: unknown;
}): Promise<GroupAgentTabsResult> {
  const title = typeof args?.title === 'string' ? args.title.trim() : '';
  if (title === '') throw new Error('title must be a non-empty string.');
  if (!Array.isArray(args?.tabIds) || args.tabIds.some((id) => typeof id !== 'number')) {
    throw new Error('tabIds must be an array of numbers.');
  }
  const result: GroupAgentTabsResult = { grouped: [], skipped: [] };
  const byWindow = new Map<number, number[]>();
  for (const tabId of args.tabIds as number[]) {
    const tab = await getTabOrNull(tabId);
    if (!tab) {
      result.skipped.push({ tabId, reason: 'tab is gone' });
      continue;
    }
    // A pinned tab would be unpinned by grouping it, and only normal windows hold groups.
    if (tab.pinned) {
      result.skipped.push({ tabId, reason: 'tab is pinned' });
      continue;
    }
    if (!(await isNormalWindow(tab.windowId))) {
      result.skipped.push({ tabId, reason: 'tab is not in a normal window' });
      continue;
    }
    const list = byWindow.get(tab.windowId) ?? [];
    list.push(tabId);
    byWindow.set(tab.windowId, list);
  }
  for (const [windowId, tabIds] of byWindow) {
    try {
      // query() treats title as a pattern: keep exact matches only.
      const existing = (await chrome.tabGroups.query({ windowId, title })).filter(
        (group) => group.title === title,
      );
      const groupId = existing[0]?.id;
      if (typeof groupId === 'number') {
        await chrome.tabs.group({ tabIds, groupId });
      } else {
        const created = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
        await chrome.tabGroups.update(created, { title, color: groupColorFor(title) });
      }
      result.grouped.push(...tabIds);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      for (const tabId of tabIds) result.skipped.push({ tabId, reason });
    }
  }
  return result;
}
