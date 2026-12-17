/**
 * Registry of agent-owned tabs (leased tabs, shared agents-window tabs, and
 * function windows) so extension subsystems can distinguish them from the
 * human owner's own tabs without circular imports.
 *
 * A tab stops being agent-owned when it closes, when the bridge hands it to a
 * person (chrome_release_tab with keep_tab, an adopted or kept lease that ends
 * with the tab open: releaseAgentTabOwnership), and, for as long as the hold
 * lasts, while a person holds it in the viewer. A released tab stays released
 * even inside the agents window, until it closes.
 *
 * Persisted in chrome.storage.local so ownership survives a service-worker
 * restart. Tab ids are unique only within one browser run, so the persisted
 * ids are trusted in full only while chrome.storage.session still carries this
 * extension instance's marker (it is cleared on a browser restart and on an
 * extension reload, update or disable). Without the marker only the ids of
 * tabs that live in the validated agents window are kept. On
 * chrome.runtime.onStartup everything is dropped, including a storage read that
 * started before the startup clear and finishes after it.
 */

import { isHeldTab } from './held-tabs';

export const AGENT_WINDOW_KEY = 'agentWindowId';
export const AGENT_TAB_IDS_KEY = 'agentTabIds';
/** Tabs handed to a person while still open: never agent-owned again, agents window or not. */
export const RELEASED_TAB_IDS_KEY = 'agentReleasedTabIds';
/** chrome.storage.session key set once per extension instance (see the file comment). */
export const REGISTRY_INSTANCE_KEY = 'agentTabRegistryInstance';
/**
 * Marker URL for the shared agents window's placeholder tab.
 * Uses a data: URL rather than about:blank#<hash> (which triggers a Chromium
 * browser-process SIGTRAP CHECK in NavigationRequest::BeginNavigationImpl on
 * chrome.tabs.update) and rather than a chrome-extension:// URL (which Chrome
 * closes on chrome.runtime.reload).
 */
export const AGENT_WINDOW_PLACEHOLDER_URL =
  'data:text/html;charset=utf-8,%3Ctitle%3EMokuTab%20Agents%3C%2Ftitle%3E';

export function isAgentPlaceholderUrl(url: unknown): boolean {
  return typeof url === 'string' && url.startsWith(AGENT_WINDOW_PLACEHOLDER_URL);
}

/**
 * True when `win` is a live normal Chrome window carrying our shared agents
 * window placeholder tab. Prevents adopting a recycled window ID from a
 * previous browser run.
 */
export function isMarkedAgentsWindow(win: chrome.windows.Window | null | undefined): boolean {
  if (!win || typeof win.id !== 'number') return false;
  if (win.type !== 'normal') return false;
  if (!Array.isArray(win.tabs)) return false;
  return win.tabs.some(
    (tab) => isAgentPlaceholderUrl(tab?.url) || isAgentPlaceholderUrl(tab?.pendingUrl),
  );
}

const agentTabIds = new Set<number>();
const releasedTabIds = new Set<number>();
/**
 * Ids unregistered or released by this instance. A hydrate that read storage
 * before such a change must not bring the id back. Tab ids are never reused
 * within a browser run, so the set only needs clearing on startup.
 */
const forgottenTabIds = new Set<number>();
let cachedAgentWindowId: number | null = null;
let hydrated = false;
let hydrating: Promise<void> | null = null;
/** Bumped by the startup clear: a hydrate from an older generation is dropped. */
let startupGeneration = 0;
let listenersRegistered = false;
const startupResetCallbacks: Array<() => void> = [];

export function onBrowserStartupReset(cb: () => void): void {
  startupResetCallbacks.push(cb);
}

function isTabId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id >= 0;
}

function tabIdsOf(value: unknown): number[] {
  return Array.isArray(value) ? value.filter(isTabId) : [];
}

function persistAgentTabIds(): void {
  void writeAgentTabIds();
}

/** Write both id lists to chrome.storage.local; resolves whether they were written (never rejects). */
async function writeAgentTabIds(): Promise<boolean> {
  try {
    await chrome.storage?.local?.set?.({
      [AGENT_TAB_IDS_KEY]: [...agentTabIds],
      [RELEASED_TAB_IDS_KEY]: [...releasedTabIds],
    });
    return true;
  } catch {
    return false;
  }
}

const droppedTabListeners: Array<(tabIds: number[]) => void> = [];
let undeliveredDroppedTabIds: number[] = [];

/**
 * Called with the stored agent tab ids a hydrate did not trust (after an
 * extension reload, update or re-enable, only tabs in the agents window stay
 * agent tabs): a page in one of them may still carry a live guard from before.
 * A listener added later gets the ids dropped before it.
 */
export function onUntrustedAgentTabsDropped(listener: (tabIds: number[]) => void): void {
  droppedTabListeners.push(listener);
  if (undeliveredDroppedTabIds.length === 0) return;
  const tabIds = undeliveredDroppedTabIds;
  undeliveredDroppedTabIds = [];
  try {
    listener(tabIds);
  } catch {
    /* ignore */
  }
}

/** Test seam: how many forgotten ids the registry still keeps. */
export function __forgottenTabCountForTest(): number {
  return forgottenTabIds.size;
}

/** Test seam: report ids as a hydrate that did not trust them would. */
export function __notifyUntrustedTabsDroppedForTest(tabIds: number[]): void {
  notifyUntrustedTabsDropped(tabIds);
}

function notifyUntrustedTabsDropped(tabIds: number[]): void {
  if (tabIds.length === 0) return;
  if (droppedTabListeners.length === 0) {
    undeliveredDroppedTabIds.push(...tabIds);
    return;
  }
  for (const listener of droppedTabListeners) {
    try {
      listener(tabIds);
    } catch {
      /* ignore */
    }
  }
}

export function clearPersistedAgentState(): void {
  startupGeneration += 1;
  agentTabIds.clear();
  releasedTabIds.clear();
  forgottenTabIds.clear();
  cachedAgentWindowId = null;
  hydrated = true;
  for (const cb of startupResetCallbacks) {
    try {
      cb();
    } catch {
      /* ignore */
    }
  }
  try {
    void chrome.storage?.local
      ?.remove?.([AGENT_WINDOW_KEY, AGENT_TAB_IDS_KEY, RELEASED_TAB_IDS_KEY])
      ?.catch?.(() => undefined);
  } catch {
    /* storage.local unavailable */
  }
  // Everything persisted from now on belongs to this browser run.
  writeInstanceMarker();
}

export function setAgentWindowId(windowId: number | null): void {
  cachedAgentWindowId = windowId;
}

export function getCachedAgentWindowId(): number | null {
  return cachedAgentWindowId;
}

export function registerAgentTab(tabId: number): void {
  if (!isTabId(tabId)) return;
  // A tab handed to a person stays theirs until it closes.
  if (agentTabIds.has(tabId) || releasedTabIds.has(tabId)) return;
  forgottenTabIds.delete(tabId);
  agentTabIds.add(tabId);
  persistAgentTabIds();
}

export function unregisterAgentTab(tabId: number): void {
  if (!isTabId(tabId)) return;
  if (!hydrated) forgottenTabIds.add(tabId);
  if (!agentTabIds.delete(tabId)) return;
  persistAgentTabIds();
}

/**
 * The tab now belongs to a person: unregister it and keep it out of the
 * agents-window rule until it closes. The caller disarms the in-page guard.
 */
export function releaseAgentTabOwnership(tabId: number): void {
  if (!isTabId(tabId)) return;
  if (!hydrated) forgottenTabIds.add(tabId);
  agentTabIds.delete(tabId);
  releasedTabIds.add(tabId);
  persistAgentTabIds();
  // A tab that closed before or while it was handed over leaves the list.
  try {
    void chrome.tabs?.get?.(tabId)?.catch?.(() => forgetClosedTab(tabId));
  } catch {
    /* tabs API unavailable */
  }
}

/** The tabs registered as agent-owned right now (a copy). */
export function listAgentTabIds(): number[] {
  return [...agentTabIds];
}

/** True when the tab was handed to a person and is still open. */
export function isReleasedAgentTab(tabId: number): boolean {
  return releasedTabIds.has(tabId);
}

function forgetClosedTab(tabId: number): void {
  if (!isTabId(tabId)) return;
  if (!hydrated) forgottenTabIds.add(tabId);
  const wasAgent = agentTabIds.delete(tabId);
  const wasReleased = releasedTabIds.delete(tabId);
  if (wasAgent || wasReleased) persistAgentTabIds();
}

async function readInstanceMarker(): Promise<boolean> {
  try {
    const stored = await chrome.storage?.session?.get?.(REGISTRY_INSTANCE_KEY);
    return stored?.[REGISTRY_INSTANCE_KEY] === true;
  } catch {
    return false;
  }
}

function writeInstanceMarker(): void {
  try {
    void chrome.storage?.session
      ?.set?.({ [REGISTRY_INSTANCE_KEY]: true })
      ?.catch?.(() => undefined);
  } catch {
    /* storage.session unavailable */
  }
}

/**
 * Hydrate the in-memory sets from chrome.storage.local after a service-worker
 * restart or extension reload. Safe to call repeatedly; concurrent callers
 * share one read. A read the startup clear overtook is discarded.
 */
export async function hydrateAgentTabRegistry(): Promise<void> {
  if (hydrated) return;
  if (!hydrating) {
    const generation = startupGeneration;
    const stale = () => generation !== startupGeneration;
    hydrating = (async () => {
      try {
        const [stored, sameInstance] = await Promise.all([
          chrome.storage?.local?.get?.([AGENT_TAB_IDS_KEY, RELEASED_TAB_IDS_KEY, AGENT_WINDOW_KEY]),
          readInstanceMarker(),
        ]);
        if (stale()) return;
        let windowId: number | null = null;
        let windowTabIds = new Set<number>();
        const storedWindow = stored?.[AGENT_WINDOW_KEY];
        if (typeof storedWindow === 'number') {
          try {
            const win = await chrome.windows?.get?.(storedWindow, { populate: true });
            if (isMarkedAgentsWindow(win)) {
              windowId = storedWindow;
              windowTabIds = new Set((win?.tabs ?? []).map((tab) => tab?.id).filter(isTabId));
            }
          } catch {
            /* window gone */
          }
          if (stale()) return;
        }
        // Same instance (service-worker restart): every stored id is from this
        // browser run. Otherwise only tabs proven to sit in our agents window.
        const trusted = (id: number) =>
          !forgottenTabIds.has(id) && (sameInstance || windowTabIds.has(id));
        const storedIds = tabIdsOf(stored?.[AGENT_TAB_IDS_KEY]);
        const storedReleased = tabIdsOf(stored?.[RELEASED_TAB_IDS_KEY]);
        for (const id of storedReleased) {
          if (trusted(id)) releasedTabIds.add(id);
        }
        for (const id of storedIds) {
          if (trusted(id) && !releasedTabIds.has(id)) agentTabIds.add(id);
        }
        if (cachedAgentWindowId === null && windowId !== null) cachedAgentWindowId = windowId;
        let written = true;
        if (
          !sameInstance ||
          storedIds.length !== agentTabIds.size ||
          storedReleased.length !== releasedTabIds.size
        ) {
          // The pruned lists land before the marker that makes them trusted.
          written = await writeAgentTabIds();
          if (stale()) return;
        }
        if (written) writeInstanceMarker();
        notifyUntrustedTabsDropped(
          storedIds.filter(
            (id) => !forgottenTabIds.has(id) && !agentTabIds.has(id) && !releasedTabIds.has(id),
          ),
        );
      } catch {
        /* storage unavailable */
      }
      if (!stale()) {
        hydrated = true;
        // Only a hydrate in flight needs to know what was forgotten meanwhile.
        forgottenTabIds.clear();
      }
    })().finally(() => {
      hydrating = null;
    });
  }
  await hydrating;
}

/**
 * Synchronous ownership check for CDP event handlers (e.g.
 * Page.javascriptDialogOpening). Returns true only for known agent-owned tabs
 * that are not currently held by a person.
 */
export function isAgentOwnedTabSync(tabId: number): boolean {
  if (typeof tabId !== 'number') return false;
  if (isHeldTab(tabId)) return false;
  return agentTabIds.has(tabId);
}

/**
 * Async ownership check: hydrates from local storage if needed and also
 * recognizes any tab living inside the shared agents window, except one that
 * was released to a person.
 */
export async function isAgentOwnedTab(tabId: number): Promise<boolean> {
  if (typeof tabId !== 'number') return false;
  if (isHeldTab(tabId)) return false;
  await hydrateAgentTabRegistry();
  if (isHeldTab(tabId)) return false;
  if (agentTabIds.has(tabId)) return true;
  if (releasedTabIds.has(tabId)) return false;
  const windowId = cachedAgentWindowId;
  if (windowId !== null) {
    const generation = startupGeneration;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (
        tab?.windowId === windowId &&
        generation === startupGeneration &&
        cachedAgentWindowId === windowId &&
        !releasedTabIds.has(tabId) &&
        !isHeldTab(tabId)
      ) {
        registerAgentTab(tabId);
        return true;
      }
    } catch {
      /* tab gone or tabs API unavailable */
    }
  }
  return false;
}

function registerListeners(): void {
  if (listenersRegistered) return;
  listenersRegistered = true;
  try {
    chrome.runtime?.onStartup?.addListener(() => {
      clearPersistedAgentState();
    });
  } catch {
    /* runtime.onStartup unavailable in tests */
  }
  try {
    chrome.tabs.onRemoved.addListener((tabId) => {
      forgetClosedTab(tabId);
    });
  } catch {
    /* tabs API unavailable in tests */
  }
  try {
    chrome.tabs.onCreated.addListener((tab) => {
      if (
        typeof tab.id === 'number' &&
        cachedAgentWindowId !== null &&
        tab.windowId === cachedAgentWindowId
      ) {
        registerAgentTab(tab.id);
      }
    });
  } catch {
    /* tabs API unavailable in tests */
  }
}

registerListeners();
void hydrateAgentTabRegistry();

/** Test seam: forget the in-memory state as an extension reload would. */
export function __resetAgentTabRegistryForTest(): void {
  undeliveredDroppedTabIds = [];
  agentTabIds.clear();
  releasedTabIds.clear();
  forgottenTabIds.clear();
  cachedAgentWindowId = null;
  hydrated = false;
  hydrating = null;
}
