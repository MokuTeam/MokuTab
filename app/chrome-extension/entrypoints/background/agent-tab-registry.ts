/**
 * Registry of agent-owned tabs (leased tabs, shared agents-window tabs, and
 * function windows) so extension subsystems can distinguish them from the
 * human owner's own tabs without circular imports.
 *
 * Persisted in chrome.storage.local (per profile) so ownership survives
 * extension reloads (chrome.storage.session is cleared on reload), and cleared
 * on chrome.runtime.onStartup so IDs from a previous browser run are never
 * trusted. Never includes tabs currently held by a person via the viewer.
 */

import { isHeldTab } from './held-tabs';

export const AGENT_WINDOW_KEY = 'agentWindowId';
export const AGENT_TAB_IDS_KEY = 'agentTabIds';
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
let cachedAgentWindowId: number | null = null;
let hydrated = false;
let hydrating: Promise<void> | null = null;
let listenersRegistered = false;
const startupResetCallbacks: Array<() => void> = [];

export function onBrowserStartupReset(cb: () => void): void {
  startupResetCallbacks.push(cb);
}

function persistAgentTabIds(): void {
  try {
    void chrome.storage?.local?.set?.({ [AGENT_TAB_IDS_KEY]: [...agentTabIds] });
  } catch {
    /* storage.local unavailable in tests */
  }
}

export function clearPersistedAgentState(): void {
  agentTabIds.clear();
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
    void chrome.storage?.local?.remove?.([AGENT_WINDOW_KEY, AGENT_TAB_IDS_KEY]);
  } catch {
    /* storage.local unavailable */
  }
}

export function setAgentWindowId(windowId: number | null): void {
  cachedAgentWindowId = windowId;
}

export function getCachedAgentWindowId(): number | null {
  return cachedAgentWindowId;
}

export function registerAgentTab(tabId: number): void {
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) return;
  if (agentTabIds.has(tabId)) return;
  agentTabIds.add(tabId);
  persistAgentTabIds();
}

export function unregisterAgentTab(tabId: number): void {
  if (!agentTabIds.delete(tabId)) return;
  persistAgentTabIds();
}

/**
 * Hydrate the in-memory set from chrome.storage.local after a service-worker
 * restart or extension reload. Safe to call repeatedly; concurrent callers
 * share one read.
 */
export async function hydrateAgentTabRegistry(): Promise<void> {
  if (hydrated) return;
  if (!hydrating) {
    hydrating = (async () => {
      try {
        const stored = await chrome.storage?.local?.get?.([AGENT_TAB_IDS_KEY, AGENT_WINDOW_KEY]);
        if (stored) {
          const ids = stored[AGENT_TAB_IDS_KEY];
          if (Array.isArray(ids)) {
            for (const id of ids) {
              if (typeof id === 'number' && Number.isInteger(id) && id >= 0) {
                agentTabIds.add(id);
              }
            }
          }
          if (cachedAgentWindowId === null && typeof stored[AGENT_WINDOW_KEY] === 'number') {
            try {
              const win = await chrome.windows?.get?.(stored[AGENT_WINDOW_KEY], {
                populate: true,
              });
              if (isMarkedAgentsWindow(win)) {
                cachedAgentWindowId = stored[AGENT_WINDOW_KEY];
              }
            } catch {
              /* window gone */
            }
          }
        }
      } catch {
        /* storage.local unavailable */
      }
      hydrated = true;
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
 * recognizes any tab living inside the shared agents window.
 */
export async function isAgentOwnedTab(tabId: number): Promise<boolean> {
  if (typeof tabId !== 'number') return false;
  if (isHeldTab(tabId)) return false;
  await hydrateAgentTabRegistry();
  if (agentTabIds.has(tabId)) return true;
  if (cachedAgentWindowId !== null) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.windowId === cachedAgentWindowId) {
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
      unregisterAgentTab(tabId);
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

/** Test seam. */
export function __resetAgentTabRegistryForTest(): void {
  agentTabIds.clear();
  cachedAgentWindowId = null;
  hydrated = false;
  hydrating = null;
}
