/**
 * Registry of agent-owned tabs (leased tabs, shared agents-window tabs, and
 * function windows) so extension subsystems can distinguish them from the
 * human owner's own tabs without circular imports.
 *
 * Persisted in chrome.storage.session so ownership survives service-worker
 * restarts, and never includes tabs currently held by a person via the viewer.
 */

import { isHeldTab } from './held-tabs';

const AGENT_WINDOW_KEY = 'agentWindowId';
const AGENT_TAB_IDS_KEY = 'agentTabIds';

const agentTabIds = new Set<number>();
let cachedAgentWindowId: number | null = null;
let hydrated = false;
let hydrating: Promise<void> | null = null;
let listenersRegistered = false;

function persistAgentTabIds(): void {
  try {
    void chrome.storage?.session?.set?.({ [AGENT_TAB_IDS_KEY]: [...agentTabIds] });
  } catch {
    /* storage.session unavailable in tests */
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
 * Hydrate the in-memory set from chrome.storage.session after a service-worker
 * restart. Safe to call repeatedly; concurrent callers share one read.
 */
export async function hydrateAgentTabRegistry(): Promise<void> {
  if (hydrated) return;
  if (!hydrating) {
    hydrating = (async () => {
      try {
        const stored = await chrome.storage?.session?.get?.([AGENT_TAB_IDS_KEY, AGENT_WINDOW_KEY]);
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
            cachedAgentWindowId = stored[AGENT_WINDOW_KEY];
          }
        }
      } catch {
        /* storage.session unavailable */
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
 * Async ownership check: hydrates from session storage if needed and also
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
