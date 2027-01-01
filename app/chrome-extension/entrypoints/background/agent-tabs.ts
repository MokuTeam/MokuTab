/**
 * Tabs for parallel agents (chrome_lease_tab / chrome_release_tab).
 *
 * The bridge asks for a tab per lease; the extension opens it without ever
 * focusing anything, so agents working in parallel do not fight over the
 * user's active tab. By default every agent tab lives in one shared "agents"
 * window per profile; own_window gives a tab a window of its own, which keeps
 * it the visible tab of that window: chrome_computer mouse and keyboard input
 * needs that, screenshots do not.
 */

import {
  matchesKeepPattern,
  normalizeKeepPatterns,
  type TabKeepReason,
} from '@mokuhub/mokutab-shared';
import { STORAGE_KEYS } from '@/common/constants';
import { readTabKeepPatterns } from '@/common/tab-hygiene';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import {
  AGENT_WINDOW_KEY,
  AGENT_WINDOW_PLACEHOLDER_URL,
  hydrateAgentTabRegistry,
  isAgentOwnedTab,
  isAgentPlaceholderUrl,
  isMarkedAgentsWindow,
  isReleasedAgentTab,
  listAgentTabIds,
  onBrowserStartupReset,
  registerAgentTab,
  releaseAgentTabOwnership,
  setAgentWindowId,
  unregisterAgentTab,
} from './agent-tab-registry';
import { isClosedTab } from './closed-tabs';
import { heldByPersonErrorPayload, isHeldTab, takenByPersonErrorPayload } from './held-tabs';
import {
  clearBeforeUnloadAccepted,
  clearTakenMark,
  consumeBeforeUnloadAccepted,
  disarmBeforeUnloadGuard,
  handAgentTabToPersonForNow,
  isTakenByPerson,
  keepTakenTabForPerson,
  ensureDialogWatch,
  prepareAgentTabForUnload,
  setBridgeHandsTabsBack,
} from './tools/browser/dialog-tracker';

const DEFAULT_URL = 'about:blank';

export interface AgentTabOpenArgs {
  url?: unknown;
  own_window?: unknown;
  focused?: unknown;
}

export interface AgentTab {
  tabId: number;
  windowId: number;
  focused?: boolean;
}

// Survives extension reloads via chrome.storage.local (validated by marker tab);
// cleared on browser startup (chrome.runtime.onStartup) so stale IDs are never trusted.
let agentWindowId: number | null = null;

onBrowserStartupReset(() => {
  agentWindowId = null;
});

async function clearStoredAgentWindow(): Promise<void> {
  agentWindowId = null;
  setAgentWindowId(null);
  try {
    await chrome.storage?.local?.remove?.(AGENT_WINDOW_KEY);
  } catch {
    /* storage.local unavailable */
  }
}

async function findExistingMarkedAgentsWindow(): Promise<number | null> {
  try {
    const getAll = chrome.windows?.getAll;
    if (typeof getAll !== 'function') return null;
    const windows = await getAll({ populate: true, windowTypes: ['normal'] });
    const found = windows.find((win) => isMarkedAgentsWindow(win));
    if (found && typeof found.id === 'number') {
      await rememberAgentWindow(found.id);
      return found.id;
    }
  } catch {
    /* windows.getAll unavailable */
  }
  return null;
}

async function rememberedAgentWindow(): Promise<number | null> {
  if (agentWindowId !== null) {
    try {
      const win = await chrome.windows.get(agentWindowId);
      if (!win?.type || win.type === 'normal') {
        setAgentWindowId(agentWindowId);
        return agentWindowId;
      }
    } catch {
      // The user closed it (or it closed with its last tab).
    }
    await clearStoredAgentWindow();
  }

  let storedId: number | null = null;
  try {
    const stored = await chrome.storage?.local?.get?.(AGENT_WINDOW_KEY);
    const value = stored?.[AGENT_WINDOW_KEY];
    storedId = typeof value === 'number' ? value : null;
  } catch {
    storedId = null;
  }

  if (storedId !== null) {
    try {
      const win = await chrome.windows.get(storedId, { populate: true });
      if (isMarkedAgentsWindow(win)) {
        agentWindowId = storedId;
        setAgentWindowId(storedId);
        return storedId;
      }
    } catch {
      // Gone or from a previous browser run.
    }
    await clearStoredAgentWindow();
  }

  return findExistingMarkedAgentsWindow();
}

async function rememberAgentWindow(id: number): Promise<void> {
  agentWindowId = id;
  setAgentWindowId(id);
  try {
    await chrome.storage?.local?.set?.({ [AGENT_WINDOW_KEY]: id });
  } catch {
    // Memory alone is enough until the next reload.
  }
}

async function openMinimizedAgentsWindow(): Promise<number> {
  const win = await chrome.windows.create({
    url: AGENT_WINDOW_PLACEHOLDER_URL,
    // No `focused: false` here: a visible Chrome then ignores `minimized` and the
    // window flashes up in front of the person.
    state: 'minimized',
  });
  if (!win || typeof win.id !== 'number') {
    throw new Error('Chrome did not return the new agents window.');
  }
  // On macOS, chrome.windows.create({ state: 'minimized' }) can return a normal
  // window; explicitly minimize it if Chrome did not honour the initial state.
  if (win.state !== 'minimized' && typeof chrome.windows?.update === 'function') {
    await chrome.windows.update(win.id, { state: 'minimized' }).catch(() => undefined);
  }
  await rememberAgentWindow(win.id);
  const placeholderTab = win.tabs?.[0];
  if (typeof placeholderTab?.id === 'number') {
    registerAgentTab(placeholderTab.id);
  }
  return win.id;
}

/** Opens on the shared agents window in flight: it is never closed under them. */
let agentWindowUsers = 0;
/** One lookup-or-create at a time, so parallel first opens share one window. */
let agentsWindowPending: Promise<number> | null = null;
let agentsWindowClosing: Promise<void> | null = null;
/** A tab left the agents window while a check was reading it: check again. */
let agentsWindowRecheck = false;
/** Chrome refuses to edit tabs while a person drags one: look again shortly. */
const AGENTS_WINDOW_RETRY_MS = 1000;
const AGENTS_WINDOW_RETRIES = 30;
let agentsWindowRetryTimer: ReturnType<typeof setTimeout> | null = null;
let agentsWindowRetriesLeft = AGENTS_WINDOW_RETRIES;

function retryAgentsWindowCloseLater(): void {
  if (agentsWindowRetryTimer !== null || agentsWindowRetriesLeft <= 0) return;
  agentsWindowRetriesLeft -= 1;
  agentsWindowRetryTimer = setTimeout(() => {
    agentsWindowRetryTimer = null;
    void closeAgentsWindowIfEmpty();
  }, AGENTS_WINDOW_RETRY_MS);
}

/** Bound on each windows API wait around the agents window, so a stuck call blocks nothing. */
const AGENTS_WINDOW_CALL_TIMEOUT_MS = 5_000;

function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ensureAgentsWindow(): Promise<number> {
  if (!agentsWindowPending) {
    agentsWindowPending = (async () => {
      if (agentsWindowClosing) {
        await settleWithin(agentsWindowClosing, AGENTS_WINDOW_CALL_TIMEOUT_MS, undefined);
      }
      return (await rememberedAgentWindow()) ?? (await openMinimizedAgentsWindow());
    })().finally(() => {
      agentsWindowPending = null;
    });
  }
  return agentsWindowPending;
}

/**
 * Close the shared agents window once only its placeholder is left, so it
 * never outlives its last agent tab (and closing every visible window still
 * quits Chrome). Never while an open is using it. A removal that lands while a
 * check is reading the window makes that check run again. Never throws.
 */
async function closeAgentsWindowIfEmpty(): Promise<void> {
  if (agentsWindowClosing) {
    agentsWindowRecheck = true;
    return;
  }
  if (agentsWindowPending || agentWindowUsers > 0) return;
  const windowId = agentWindowId;
  if (windowId === null) return;
  let done!: () => void;
  agentsWindowClosing = new Promise<void>((resolve) => {
    done = resolve;
  });
  try {
    let settled = false;
    do {
      agentsWindowRecheck = false;
      settled = await closeAgentsWindowOnce(windowId);
    } while (!settled && agentsWindowRecheck);
  } catch {
    /* windows API unavailable */
  } finally {
    agentsWindowRecheck = false;
    agentsWindowClosing = null;
    done();
  }
}

/** For a turn: its tab is in no list meanwhile, so the window could look empty. */
export function keepAgentsWindow(): () => void {
  agentWindowUsers += 1;
  return () => {
    agentWindowUsers -= 1;
    if (agentWindowUsers === 0) void closeAgentsWindowIfEmpty();
  };
}

/**
 * One look at the agents window. True when nothing is left to check (closed,
 * gone, in use again); false when it still held other tabs or its tabs could
 * not be read, which never closes it.
 */
async function closeAgentsWindowOnce(windowId: number): Promise<boolean> {
  if (agentWindowUsers > 0 || agentWindowId !== windowId) return true;
  let win: chrome.windows.Window | undefined;
  try {
    win = await settleWithin(
      chrome.windows.get(windowId, { populate: true }),
      AGENTS_WINDOW_CALL_TIMEOUT_MS,
      undefined,
    );
  } catch {
    return true; // Already gone.
  }
  // An open that started meanwhile waits on agentsWindowClosing and uses the window.
  if (agentWindowUsers > 0 || agentWindowId !== windowId) return true;
  if (!win || !Array.isArray(win.tabs)) return false;
  const placeholderIds: number[] = [];
  for (const tab of win.tabs) {
    if (!isAgentPlaceholderUrl(tab?.url) && !isAgentPlaceholderUrl(tab?.pendingUrl)) return false;
    if (typeof tab?.id === 'number') placeholderIds.push(tab.id);
  }
  // No placeholder to close (a window read mid-change): never close the window itself.
  if (placeholderIds.length === 0) return false;
  await clearStoredAgentWindow();
  // Close the placeholder, not the window: Chrome closes a window with its last
  // tab, and a tab that arrived after the read is not taken along.
  const removed = await chrome.tabs.remove(placeholderIds).then(
    () => true,
    () => false,
  );
  if (removed) {
    agentsWindowRetriesLeft = AGENTS_WINDOW_RETRIES;
    for (const id of placeholderIds) unregisterAgentTab(id);
    return true;
  }
  // Refused, most likely because a person is dragging a tab out of it. Keep the
  // window as the agents window and look again once the drag is over.
  const still = await settleWithin(
    chrome.windows.get(windowId).then(
      () => true,
      () => false,
    ),
    AGENTS_WINDOW_CALL_TIMEOUT_MS,
    true,
  );
  if (still && agentWindowId === null) {
    await rememberAgentWindow(windowId);
    retryAgentsWindowCloseLater();
  }
  return true;
}

/** The agents window id last stored, unchecked: one storage read, no window lookup. */
async function storedAgentWindowId(): Promise<number | null> {
  try {
    const stored = await chrome.storage?.local?.get?.(AGENT_WINDOW_KEY);
    const value = stored?.[AGENT_WINDOW_KEY];
    return typeof value === 'number' ? value : null;
  } catch {
    return null;
  }
}

/** The window the person used last: a link from another app goes there. */
let personWindowId: number | null = null;
const SHOWN_WINDOW_KEY = 'shownAgentsWindowId';
let shownAgentsWindowId: number | null | undefined;
/** Longer than macOS takes to fold a window. */
const SHOWN_CHECK_MS = 1_500;
let foldingUntil = 0;

function rememberShownWindow(id: number | null): void {
  if (shownAgentsWindowId === id) return;
  shownAgentsWindowId = id;
  void chrome.storage?.session?.set?.({ [SHOWN_WINDOW_KEY]: id })?.catch(() => undefined);
}

async function noteAgentsWindowState(): Promise<void> {
  const id = agentWindowId;
  if (id === null) return;
  const win = await chrome.windows.get(id).catch(() => undefined);
  // Focusing the link's new window can still report the old one as unfolded.
  if (!win || id !== agentWindowId || Date.now() < foldingUntil) return;
  rememberShownWindow(win.state === 'minimized' ? null : id);
}

function noteFocusedWindow(windowId: number): void {
  if (windowId >= 0 && windowId !== agentWindowId) personWindowId = windowId;
  // Chrome reports no change of a window's state, so look at each change of the
  // focus. Look again later: a window that is being minimized still says normal.
  void noteAgentsWindowState();
  setTimeout(() => void noteAgentsWindowState(), SHOWN_CHECK_MS);
}

// An action can report while we check the window or after the person closes the link.
// Keep these few ids for the worker's lifetime: Chrome never reuses them in a browser session.
const personLinkTabIds = new Set<number>();

export function isPersonTabOrPendingLink(tabId: number): boolean {
  return personLinkTabIds.has(tabId) || isReleasedAgentTab(tabId);
}

/**
 * Chrome on macOS opens a link from another app in the agents window when it
 * has no window on the screen, or when the app opens the link in the background.
 * It unfolds the window for that. Give the tab to the person and fold the window
 * again. A tab that an agent's page opens has no pendingUrl yet. A tool can
 * create an active tab with a pendingUrl, but it has no opener.
 */
async function giveLinkToPerson(tabId: number, windowId: number): Promise<void> {
  // Chrome has unfolded the window by now: what counts is the state before that.
  let shown = shownAgentsWindowId;
  if (windowId === agentWindowId && shown !== agentWindowId) {
    foldingUntil = Date.now() + SHOWN_CHECK_MS;
  }
  // A worker woken by this event may not know its agents window yet.
  const agents = agentWindowId ?? (await storedAgentWindowId());
  if (agents === null || windowId !== agents) {
    personLinkTabIds.delete(tabId);
    return;
  }
  if (shown === undefined) {
    const stored = await chrome.storage?.session?.get?.(SHOWN_WINDOW_KEY)?.catch(() => undefined);
    shown = stored?.[SHOWN_WINDOW_KEY];
  }
  if ((await rememberedAgentWindow()) !== agents) {
    personLinkTabIds.delete(tabId);
    return;
  }
  await hydrateAgentTabRegistry();
  releaseAgentTabOwnership(tabId);
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
  const focused = windows.some((win) => win.id === agents && win.focused);
  const agentTabs = new Set(listAgentTabIds());
  const persons = windows.filter(
    ({ id, incognito, tabs }) =>
      // A window opened for an agent holds nothing else.
      id !== agents &&
      !incognito &&
      !(tabs?.length && tabs.every((t) => t.id !== undefined && agentTabs.has(t.id))),
  );
  const target =
    persons.find(({ id }) => id === personWindowId) ??
    persons.find(({ state }) => state !== 'minimized') ??
    persons[0];
  if (shown !== agents) foldingUntil = Date.now() + SHOWN_CHECK_MS;
  if (target?.id !== undefined) {
    await chrome.tabs.move(tabId, { windowId: target.id, index: -1 });
    await chrome.tabs.update(tabId, { active: true });
    if (focused) await chrome.windows.update(target.id, { focused: true });
  } else {
    await chrome.windows.create({ tabId, focused });
  }
  if (shown === agents) return;
  rememberShownWindow(null);
  // Without an agent's tab the window closed as the link left it.
  await chrome.windows.update(agents, { state: 'minimized' }).catch(() => undefined);
}

function watchAgentsWindowTabs(): void {
  try {
    chrome.windows.onFocusChanged.addListener(noteFocusedWindow);
  } catch {
    /* windows API unavailable in tests */
  }
  try {
    chrome.tabs.onCreated.addListener(({ id, active, openerTabId, pendingUrl, windowId }) => {
      if (typeof id !== 'number' || !active || typeof openerTabId !== 'number') return;
      if (!/^(https?|file):/.test(pendingUrl ?? '')) return;
      if (agentWindowId !== null && windowId !== agentWindowId) return;
      personLinkTabIds.add(id);
      giveLinkToPerson(id, windowId).catch((error) =>
        console.warn('Could not move a link out of the agents window:', error),
      );
    });
  } catch {
    /* tabs API unavailable in tests */
  }
  try {
    chrome.tabs.onRemoved.addListener((_tabId, info) => {
      if (!info?.isWindowClosing && info?.windowId === agentWindowId) {
        void closeAgentsWindowIfEmpty();
      }
    });
  } catch {
    /* tabs API unavailable in tests */
  }
  try {
    // Only a person moves a tab out of the agents window: its page gets its own
    // prompts back. It stays registered, so the agent's next navigate or close
    // arms the guard again.
    chrome.tabs.onDetached.addListener((tabId, info) => {
      void (async () => {
        // A worker woken by this event may not know its agents window yet.
        const windowId = agentWindowId ?? (await storedAgentWindowId());
        if (windowId === null || info?.oldWindowId !== windowId) return;
        // A link that goes to the person's window was never an agent's tab.
        if (!isReleasedAgentTab(tabId)) void handAgentTabToPersonForNow(tabId);
        if (agentWindowId === null) await rememberedAgentWindow();
        void closeAgentsWindowIfEmpty();
      })();
    });
    // A drag ends with the tab attached to its new window: Chrome lets the
    // extension edit tabs again, so a placeholder it refused to close can go.
    chrome.tabs.onAttached.addListener((tabId, info) => {
      void (async () => {
        // A worker woken by this event may not know its agents window yet.
        if (agentWindowId === null) {
          if ((await storedAgentWindowId()) === null) return;
          await rememberedAgentWindow();
        }
        // A taken tab put back into the agents window is the agent's again.
        if (agentWindowId !== null && info?.newWindowId === agentWindowId) {
          await clearTakenMark(tabId);
        }
        void closeAgentsWindowIfEmpty();
      })();
    });
  } catch {
    /* tabs API unavailable in tests */
  }
}

/** Test seam: drop in-memory window id to simulate an extension reload. */
export function __resetAgentWindowForTest(): void {
  agentWindowId = null;
  setAgentWindowId(null);
  agentWindowUsers = 0;
  agentsWindowPending = null;
  agentsWindowClosing = null;
  agentsWindowRecheck = false;
  if (agentsWindowRetryTimer !== null) clearTimeout(agentsWindowRetryTimer);
  agentsWindowRetryTimer = null;
  agentsWindowRetriesLeft = AGENTS_WINDOW_RETRIES;
  bridgeRunSync = Promise.resolve();
  personLinkTabIds.clear();
  personWindowId = null;
  shownAgentsWindowId = undefined;
  foldingUntil = 0;
}

watchAgentsWindowTabs();
// Eagerly re-adopt an existing minimized agents window on extension reload,
// and close it when it holds nothing but its placeholder.
void rememberedAgentWindow()
  .then((id) => (id === null ? undefined : closeAgentsWindowIfEmpty()))
  .catch(() => undefined);

async function openWindow(url: string, focused = false): Promise<AgentTab> {
  const win = await chrome.windows.create({ url, focused });
  const tab = win?.tabs?.[0];
  if (!win || typeof win.id !== 'number' || typeof tab?.id !== 'number') {
    throw new Error('Chrome did not return the new window and its tab.');
  }
  if (focused && win.focused === false) {
    await chrome.windows.update(win.id, { focused: true });
  }
  if (focused && tab.active !== true) {
    await chrome.tabs.update(tab.id, { active: true });
  }
  return { tabId: tab.id, windowId: win.id, ...(focused ? { focused: true } : {}) };
}

export async function openAgentTab(args: AgentTabOpenArgs): Promise<AgentTab> {
  const url = typeof args?.url === 'string' && args.url.trim() !== '' ? args.url : DEFAULT_URL;
  const focused = args?.focused === true;
  if (focused && args?.own_window === false) {
    throw new Error('focused requires own_window (cannot focus a shared agents window).');
  }
  if (args?.own_window === true || focused) {
    const created = await openWindow(url, focused);
    registerAgentTab(created.tabId);
    void ensureDialogWatch(created.tabId);
    return created;
  }

  agentWindowUsers += 1;
  let created = false;
  try {
    const windowId = await ensureAgentsWindow();
    const tab = await chrome.tabs.create({ windowId, url, active: false });
    if (typeof tab.id !== 'number') throw new Error('Chrome did not return the new tab.');
    created = true;
    registerAgentTab(tab.id);
    void ensureDialogWatch(tab.id);
    return { tabId: tab.id, windowId };
  } finally {
    agentWindowUsers -= 1;
    // A failed open may leave a fresh window with only its placeholder.
    if (!created && agentWindowUsers === 0) void closeAgentsWindowIfEmpty();
  }
}

/** Make the tab the active one of the agents window while that shows for an instant. */
async function showAgentTabOnce(tabId: number): Promise<void> {
  const windowId = await rememberedAgentWindow();
  if (windowId === null) return;
  const win = await chrome.windows.get(windowId, { populate: true });
  const tab = win.tabs?.find(({ id }) => id === tabId);
  if (tab?.width !== 0) return;
  const front = win.tabs?.find(({ active }) => active)?.id;
  const minimized = win.state === 'minimized';
  await chrome.tabs.update(tabId, { active: true });
  try {
    if (minimized) {
      // Whatever becomes of this call, the window is minimized again.
      const shown = chrome.windows.update(windowId, { state: 'normal', focused: false });
      await settleWithin<unknown>(shown, AGENTS_WINDOW_CALL_TIMEOUT_MS, undefined);
    }
  } finally {
    if (minimized) await chrome.windows.update(windowId, { state: 'minimized' });
    if (front !== undefined && front !== tabId) await chrome.tabs.update(front, { active: true });
  }
}

/** One at a time: each needs its own tab to be the active one. */
let layingOut: Promise<void> = Promise.resolve();

/**
 * Give an agent's hidden tab a size. On Windows Chrome does not lay out a window
 * that was created minimized: its tabs are 0 pixels wide, and a capture of them
 * gets no answer. Once such a tab was in front in a window on the screen, it can
 * be captured for good, and tabs that open in that window later can be too. So
 * the agents window shows for an instant. The app in front stays in front; inside
 * Chrome the focus goes to the agents window and back. Nothing happens to a tab
 * that has a size or is outside the agents window. Never throws, and a call that
 * Chrome never answers does not hold the next one forever.
 */
export function layOutAgentTab(tabId: number): Promise<void> {
  layingOut = layingOut
    .then(() => settleWithin(showAgentTabOnce(tabId), 2 * AGENTS_WINDOW_CALL_TIMEOUT_MS, undefined))
    .catch((error) => console.warn('Could not lay out the agent tab:', error));
  return layingOut;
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
  /** The navigation went through over a beforeunload prompt (unsaved input dropped). */
  beforeunload_accepted?: true;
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
  existence_only?: unknown;
}): Promise<AgentTabInfo> {
  const tabId = args?.tabId;
  if (typeof tabId !== 'number') throw new Error('tabId must be a number.');
  if (args.existence_only === true) {
    // A failed get alone can also mean Chrome is unavailable. A successful
    // inventory confirms absence without treating an API error as a closed tab.
    // The tab of a person's turn is in no list, but it is there.
    const exists =
      isClosedTab(tabId) ||
      !!(await getTabOrNull(tabId)) ||
      (await chrome.tabs.query({})).some((tab) => tab.id === tabId);
    return { tabId, exists };
  }
  const wait = waitMs(args?.wait_complete_ms, 0);
  if (wait === 0) return describeTabWithFocus(tabId, await getTabOrNull(tabId));
  const waited = await waitTabComplete(tabId, wait);
  return waited.exists
    ? describeTabWithFocus(tabId, await getTabOrNull(tabId), waited.timed_out)
    : waited;
}

/**
 * Bring this function tab's own window to the front and make this tab active
 * inside it if something else took focus. When `expectedWindowId` is given,
 * refuse if the tab is no longer in that window instead of focusing another.
 * Never activates, moves or focuses any other tab or window.
 */
export async function focusAgentTab(
  tabId: number,
  expectedWindowId?: unknown,
): Promise<chrome.tabs.Tab | null> {
  const tab = await getTabOrNull(tabId);
  if (!tab) return null;
  if (typeof expectedWindowId === 'number' && tab.windowId !== expectedWindowId) {
    throw new Error('the function tab is no longer in its window');
  }
  const targetWindowId = typeof expectedWindowId === 'number' ? expectedWindowId : tab.windowId;
  if (typeof targetWindowId === 'number') {
    let win: chrome.windows.Window;
    try {
      win = await chrome.windows.get(targetWindowId);
    } catch (err) {
      if ((await getTabOrNull(tabId)) === null) return null;
      throw new Error(
        `could not inspect function window: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!win?.focused) {
      await chrome.windows.update(targetWindowId, { focused: true });
    }
  }
  if (!tab.active) {
    await chrome.tabs.update(tabId, { active: true });
  }
  return tab;
}

/**
 * Load a URL in a tab and wait for the new page to finish loading. The tab
 * must exist: unlike chrome_navigate there is no fallback to another tab.
 */
export async function navigateAgentTab(args: {
  tabId?: unknown;
  url?: unknown;
  timeout_ms?: unknown;
  focus?: unknown;
  windowId?: unknown;
}): Promise<AgentTabInfo> {
  const tabId = args?.tabId;
  const url = args?.url;
  if (typeof tabId !== 'number') throw new Error('tabId must be a number.');
  if (isHeldTab(tabId)) {
    throw new Error(JSON.stringify(heldByPersonErrorPayload()));
  }
  // A tab a person took is theirs: the agent opens a new one instead.
  if (await isTakenByPerson(tabId)) {
    throw new Error(JSON.stringify(takenByPersonErrorPayload()));
  }
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new Error('url must be an http(s) URL.');
  }
  const current =
    args?.focus === true ? await focusAgentTab(tabId, args?.windowId) : await getTabOrNull(tabId);
  if (!current) return describeTab(tabId, null);
  // A change of the hash alone loads nothing, so there is no load to wait for.
  const withoutHash = (u: string) => u.replace(/#.*$/, '');
  if (current.url && withoutHash(current.url) === withoutHash(url) && current.url !== url) {
    await chrome.tabs.update(tabId, { url });
    return describeTab(tabId, await getTabOrNull(tabId));
  }
  clearBeforeUnloadAccepted(tabId);
  // A tab a person has (an adopted one) gets no debugger and keeps its prompts.
  if (await isAgentOwnedTab(tabId)) {
    await ensureDialogWatch(tabId);
    await prepareAgentTabForUnload(tabId);
  }
  let info: AgentTabInfo;
  try {
    info = await waitTabComplete(tabId, waitMs(args?.timeout_ms, 60_000), () =>
      chrome.tabs.update(tabId, { url }),
    );
  } catch (error) {
    // The navigation did not start: nothing was dropped.
    clearBeforeUnloadAccepted(tabId);
    throw error;
  }
  const accepted = consumeBeforeUnloadAccepted(tabId);
  return accepted ? { ...info, beforeunload_accepted: true } : info;
}

const PASTE_POLL_MS = 50;

export interface AgentTabPasteArgs {
  tabId?: unknown;
  selector?: unknown;
  timeout_ms?: unknown;
  focus?: unknown;
  windowId?: unknown;
}

/**
 * In-page helper (serialized into ISOLATED world; must stay plain synchronous
 * JS with no outer closures): scrolls selector into view, focuses it, verifies
 * it took focus, and stores only length + hash of its pre-paste value under a
 * per-call token.
 */
export function focusPasteTargetInPage(
  selector: string,
  token: string,
): { ok: boolean; error?: string } {
  let el: Element | null = null;
  try {
    el = document.querySelector(selector);
  } catch {
    return { ok: false, error: 'invalid CSS selector: ' + selector };
  }
  if (!el) {
    return { ok: false, error: 'no element matched selector "' + selector + '"' };
  }
  const anyEl = el as HTMLElement & { value?: unknown; disabled?: boolean };
  if (anyEl.disabled === true) {
    return {
      ok: false,
      error: 'element matching "' + selector + '" is disabled and cannot take focus',
    };
  }
  if (typeof anyEl.scrollIntoView === 'function') {
    anyEl.scrollIntoView({ block: 'center', inline: 'center' });
  }
  if (typeof anyEl.focus === 'function') {
    anyEl.focus();
  }
  const active = document.activeElement;
  const shadowActive = (anyEl as { shadowRoot?: ShadowRoot | null }).shadowRoot?.activeElement;
  if (active !== el && !shadowActive) {
    return {
      ok: false,
      error: 'element matching "' + selector + '" could not take focus',
    };
  }
  const before =
    typeof anyEl.value === 'string'
      ? anyEl.value
      : anyEl.isContentEditable
        ? String(anyEl.textContent ?? '')
        : '';
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < before.length; i += 1) {
    const c = before.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  const fp = before.length + ':' + h1.toString(16) + ':' + h2.toString(16);
  const root = globalThis as Record<string, unknown>;
  let store = root.__mokutabPasteBefore as Record<string, string> | undefined;
  if (!store || typeof store !== 'object') {
    store = Object.create(null) as Record<string, string>;
    root.__mokutabPasteBefore = store;
  }
  store[token] = fp;
  return { ok: true };
}

/**
 * In-page helper (plain synchronous JS): compares a length + hash fingerprint
 * of the target's current value against the stored pre-paste fingerprint and
 * returns only existence, change flag and character length (never the value).
 */
export function checkPasteValueInPage(
  selector: string,
  token: string,
): { exists: boolean; changed: boolean; length: number } {
  const el = document.querySelector(selector);
  if (!el) {
    return { exists: false, changed: false, length: 0 };
  }
  const anyEl = el as HTMLElement & { value?: unknown };
  const now =
    typeof anyEl.value === 'string'
      ? anyEl.value
      : anyEl.isContentEditable
        ? String(anyEl.textContent ?? '')
        : '';
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < now.length; i += 1) {
    const c = now.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  const fp = now.length + ':' + h1.toString(16) + ':' + h2.toString(16);
  const root = globalThis as Record<string, unknown>;
  const store = root.__mokutabPasteBefore as Record<string, string> | undefined;
  const before = store && typeof store[token] === 'string' ? store[token] : '';
  const changed = fp !== before;
  if (changed && store) {
    delete store[token];
    if (Object.keys(store).length === 0) {
      delete root.__mokutabPasteBefore;
    }
  }
  return { exists: true, changed, length: now.length };
}

/** In-page helper (plain synchronous JS): removes an unused pre-paste fingerprint. */
export function clearPasteSnapshotInPage(token: string): void {
  const root = globalThis as Record<string, unknown>;
  const store = root.__mokutabPasteBefore as Record<string, string> | undefined;
  if (store && Object.prototype.hasOwnProperty.call(store, token)) {
    delete store[token];
    if (Object.keys(store).length === 0) {
      delete root.__mokutabPasteBefore;
    }
  }
}

/**
 * Focus the element matching `selector` in the function tab, send a CDP paste
 * command, wait for the value to change, and return only the new length.
 */
export async function pasteAgentTab(args: AgentTabPasteArgs): Promise<{ length: number }> {
  const tabId = args?.tabId;
  const selector = typeof args?.selector === 'string' ? args.selector.trim() : '';
  if (typeof tabId !== 'number') throw new Error('tabId must be a number.');
  if (isHeldTab(tabId)) {
    throw new Error(JSON.stringify(heldByPersonErrorPayload()));
  }
  if (!selector) throw new Error('selector must be a non-empty CSS selector.');
  const timeoutMs = waitMs(args?.timeout_ms, 10_000);

  const tab =
    args?.focus === true ? await focusAgentTab(tabId, args?.windowId) : await getTabOrNull(tabId);
  if (!tab) throw new Error('the function window was closed');

  const token =
    typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;

  const [focusInj] =
    (await chrome.scripting.executeScript({
      target: { tabId },
      func: focusPasteTargetInPage as any,
      args: [selector, token],
      world: 'ISOLATED',
    } as any)) ?? [];
  const focusRes = (focusInj as { result?: { ok?: boolean; error?: string } } | undefined)?.result;
  if (!focusRes?.ok) {
    throw new Error(focusRes?.error || `element matching "${selector}" could not take focus`);
  }

  let cleaned = false;
  try {
    await cdpSessionManager.withSession(tabId, 'agent-paste', async () => {
      await cdpSessionManager.sendCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'v',
        code: 'KeyV',
        windowsVirtualKeyCode: 86,
        modifiers: 2,
        commands: ['paste'],
      });
      await cdpSessionManager.sendCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'v',
        code: 'KeyV',
        windowsVirtualKeyCode: 86,
        modifiers: 2,
      });
    });

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const [checkInj] =
        (await chrome.scripting.executeScript({
          target: { tabId },
          func: checkPasteValueInPage as any,
          args: [selector, token],
          world: 'ISOLATED',
        } as any)) ?? [];
      const check = (
        checkInj as
          | { result?: { exists?: boolean; changed?: boolean; length?: number } }
          | undefined
      )?.result;
      if (!check || !check.exists) {
        throw new Error(`element matching "${selector}" disappeared while waiting for paste`);
      }
      if (check.changed) {
        cleaned = true;
        return { length: typeof check.length === 'number' ? check.length : 0 };
      }
      if (Date.now() >= deadline) {
        throw new Error(`paste into "${selector}" did not change its value within ${timeoutMs} ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, PASTE_POLL_MS));
    }
  } finally {
    if (!cleaned) {
      await chrome.scripting
        .executeScript({
          target: { tabId },
          func: clearPasteSnapshotInPage as any,
          args: [token],
          world: 'ISOLATED',
        } as any)
        .catch(() => undefined);
    }
  }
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
): Promise<{
  closed: boolean;
  gone: boolean;
  skipped?: 'active_focused' | 'kept' | 'held';
  beforeunload_accepted?: true;
}> {
  if (typeof tabId !== 'number') throw new Error('tabId must be a number.');
  if (isHeldTab(tabId)) {
    if (options?.skipIfFocused === true || options?.skipIfKept === true) {
      return { closed: false, gone: false, skipped: 'held' };
    }
    throw new Error(JSON.stringify(heldByPersonErrorPayload()));
  }
  // A tab a person took (Cancel on the debugging bar, a drag out of the agents
  // window) is theirs to close: no close of the agent's, explicit or not, ends
  // it. Its lease ends with the tab open.
  if (await isTakenByPerson(tabId)) {
    if (!(await getTabOrNull(tabId))) return { closed: false, gone: true };
    await handTabToPerson(tabId);
    return { closed: false, gone: false, skipped: 'kept' };
  }
  if (options?.skipIfFocused === true || options?.skipIfKept === true) {
    const tab = await getTabOrNull(tabId);
    if (!tab) return { closed: false, gone: true };
    if (options.skipIfKept === true && (await keepReason(tab))) {
      // The lease ends with the tab open: from now on it is the person's.
      await handTabToPerson(tabId);
      return { closed: false, gone: false, skipped: 'kept' };
    }
    if (options.skipIfFocused === true && tab.active && (await isWindowFocused(tab.windowId))) {
      return { closed: false, gone: false, skipped: 'active_focused' };
    }
  }
  clearBeforeUnloadAccepted(tabId);
  // Only an agent's own tab gets the watch and the guard: an adopted tab of the
  // person's keeps its prompt and never sees the debugger infobar.
  if (await isAgentOwnedTab(tabId)) {
    await ensureDialogWatch(tabId);
    await prepareAgentTabForUnload(tabId);
  }
  // A person may have taken it while the close was being prepared.
  if (await keepTakenTabForPerson(tabId)) return { closed: false, gone: false, skipped: 'kept' };
  let closed: boolean;
  try {
    await chrome.tabs.remove(tabId);
    closed = true;
  } catch {
    // Already gone: releasing a lease on a closed tab is fine.
    closed = false;
  }
  const gone = (await getTabOrNull(tabId)) === null;
  const beforeUnloadAccepted = consumeBeforeUnloadAccepted(tabId);
  if (gone) {
    unregisterAgentTab(tabId);
    // Not only on tabs.onRemoved: Chrome does not always deliver tab events
    // to the worker (seen on the first start after the extension's files changed).
    if (closed) void closeAgentsWindowIfEmpty();
  }
  return {
    closed,
    gone,
    ...(beforeUnloadAccepted && closed && gone ? { beforeunload_accepted: true as const } : {}),
  };
}

/** Unregister the tab and give the page its own beforeunload prompts back. */
async function handTabToPerson(tabId: number): Promise<number> {
  releaseAgentTabOwnership(tabId);
  return disarmBeforeUnloadGuard(tabId, { releaseWatch: true });
}

/**
 * The bridge ended an agent's hold on a tab that stays open (chrome_release_tab
 * with keep_tab, an adopted lease ending, a lease the sweep forgets): the tab
 * is the person's from now on. It is unregistered, kept out of the agents
 * window rule, its new-document guard script is removed and the guard in the
 * live page is disarmed in every frame, so the person's next close or
 * navigation prompts as usual. Idempotent.
 */
export async function releaseAgentTab(args: {
  tabId?: unknown;
}): Promise<{ released: boolean; gone: boolean; disarmed_frames: number }> {
  const tabId = args?.tabId;
  if (typeof tabId !== 'number') throw new Error('tabId must be a number.');
  if ((await getTabOrNull(tabId)) === null) {
    unregisterAgentTab(tabId);
    return { released: false, gone: true, disarmed_frames: 0 };
  }
  const disarmed = await handTabToPerson(tabId);
  return { released: true, gone: false, disarmed_frames: disarmed };
}

/** chrome.storage.session key: the run id of the bridge this browser run last spoke to. */
const BRIDGE_RUN_KEY = 'agentBridgeRunId';

/**
 * Run on every bridge connect. `push` sends the profile's tab settings and
 * resolves the bridge's answer, which carries the bridge's run id. A bridge that
 * restarted (a self-update, a crash) lost every lease, so no agent drives the
 * tabs it had: each agent tab outside the agents window that was registered
 * before this connect goes back to the person, as on a release. A reconnect to
 * the same bridge, a first connect in this browser run and an older bridge (no
 * run id) change nothing. Never throws; resolves the tab ids handed back.
 */
export function syncBridgeRun(push: () => Promise<unknown>): Promise<number[]> {
  // One at a time: overlapping connects would both see the old run id.
  const run = bridgeRunSync.then(() => syncBridgeRunOnce(push));
  bridgeRunSync = run.catch(() => undefined);
  return run;
}

let bridgeRunSync: Promise<unknown> = Promise.resolve();

async function syncBridgeRunOnce(push: () => Promise<unknown>): Promise<number[]> {
  try {
    await hydrateAgentTabRegistry();
    const registeredBefore = listAgentTabIds();
    const reply = (await push()) as { bridge_run_id?: unknown } | undefined;
    const runId = typeof reply?.bridge_run_id === 'string' ? reply.bridge_run_id : '';
    // Only a bridge that hands tabs back (it sends a run id) gets the guard.
    setBridgeHandsTabsBack(runId !== '');
    if (!runId) return [];
    const stored = await chrome.storage?.session?.get?.(BRIDGE_RUN_KEY);
    const previous = stored?.[BRIDGE_RUN_KEY];
    const remember = () => chrome.storage?.session?.set?.({ [BRIDGE_RUN_KEY]: runId });
    if (typeof previous !== 'string' || previous === runId) {
      await remember();
      return [];
    }
    const windowId = await rememberedAgentWindow();
    const handedBack = await Promise.all(
      registeredBefore.map(async (tabId) => {
        const tab = await getTabOrNull(tabId);
        if (!tab || (windowId !== null && tab.windowId === windowId)) return null;
        if (isAgentPlaceholderUrl(tab.url) || isAgentPlaceholderUrl(tab.pendingUrl)) return null;
        await handTabToPerson(tabId);
        return tabId;
      }),
    );
    // Remembered only now, so a worker that dies halfway does it again on the next connect.
    await remember();
    const ids = handedBack.filter((id): id is number => id !== null);
    if (ids.length > 0) {
      console.info(`[agent-tabs] the bridge restarted: ${ids.length} agent tab(s) handed back`);
    }
    return ids;
  } catch {
    return [];
  }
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
