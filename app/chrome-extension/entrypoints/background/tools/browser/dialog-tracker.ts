/**
 * Which tabs have a JS dialog (alert/confirm/prompt/beforeunload) open.
 *
 * A dialog blocks the page's main thread: script injection and CDP input into
 * that tab hang until someone answers it. Input tools ask this module first so
 * they can refuse at once instead of timing out, and the settle step uses it
 * to report a dialog that an action opened.
 *
 * Two sources:
 * - CDP Page.javascriptDialogOpening/Closed, on any debugger session of ours
 *   that has the Page domain enabled (a global chrome.debugger.onEvent
 *   listener sees them all). This is a CONFIRMED dialog.
 * - A probe for a tab that stopped answering script injection: attach, enable
 *   Page (Chrome reports a dialog that is already showing to a client that
 *   enables the domain) and wait briefly for the event. When no event comes,
 *   the tab is only SUSPECTED: reported, but input is not refused on a guess.
 */

import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { isAgentOwnedTab, isAgentOwnedTabSync } from '../../agent-tab-registry';

export interface TrackedDialog {
  type: string;
  message: string;
  /** true when CDP reported it; false when the page merely stopped answering. */
  confirmed: boolean;
  at: number;
}

export const BEFOREUNLOAD_BINDING = '__mokutabBeforeUnload';

/**
 * Injected into agent-owned tabs via Page.addScriptToEvaluateOnNewDocument (and
 * into already-loaded documents on arm) so beforeunload never triggers Chrome's
 * native "Leave site?" prompt or surfaces a minimized agents window.
 *
 * Page beforeunload handlers are still probed with a synthetic event so we can
 * tell the agent when unsaved input (e.g. a dirty Slack composer) was dropped.
 */
export const BEFOREUNLOAD_GUARD_SCRIPT = `(() => {
  const FLAG = '__mokutabBeforeUnloadGuard';
  const CHECK_FN = '__mokutabCheckAndClearBeforeUnload';
  const BINDING = '${BEFOREUNLOAD_BINDING}';
  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true, configurable: true });
  } catch {
    window[FLAG] = true;
  }

  const listeners = [];
  const origAdd = window.addEventListener.bind(window);
  const origRemove = window.removeEventListener.bind(window);

  function normalizeCapture(options) {
    if (typeof options === 'boolean') return options;
    return Boolean(options && options.capture);
  }

  function runProbe() {
    let wouldPrompt = false;
    let rvSet = false;
    const probe = {
      type: 'beforeunload',
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      stopImmediatePropagation() {},
      get returnValue() {
        return rvSet ? '' : undefined;
      },
      set returnValue(v) {
        if (v !== undefined && v !== null && v !== false) {
          rvSet = true;
        }
      },
    };

    const onbu = window.onbeforeunload;
    try {
      window.onbeforeunload = null;
    } catch {}
    if (typeof onbu === 'function') {
      try {
        const ret = onbu.call(window, probe);
        if (probe.defaultPrevented || rvSet || (ret !== undefined && ret !== null)) {
          wouldPrompt = true;
        }
      } catch {}
    }

    const snapshot = listeners.slice();
    for (let i = 0; i < snapshot.length; i++) {
      const entry = snapshot[i];
      if (entry.once) {
        const idx = listeners.indexOf(entry);
        if (idx !== -1) listeners.splice(idx, 1);
      }
      try {
        if (typeof entry.listener === 'function') {
          entry.listener.call(window, probe);
        } else if (entry.listener && typeof entry.listener.handleEvent === 'function') {
          entry.listener.handleEvent(probe);
        }
      } catch {}
      if (probe.defaultPrevented || rvSet) {
        wouldPrompt = true;
      }
    }

    return wouldPrompt;
  }

  function notifyIfPrompt(wouldPrompt) {
    if (!wouldPrompt) return;
    try {
      const fn = window[BINDING];
      if (typeof fn === 'function') fn('1');
    } catch {}
  }

  origAdd(
    'beforeunload',
    (event) => {
      try {
        event.stopImmediatePropagation();
      } catch {}
      const wouldPrompt = runProbe();
      notifyIfPrompt(wouldPrompt);
    },
    true,
  );

  try {
    Object.defineProperty(window, 'addEventListener', {
      configurable: true,
      writable: true,
      value: function (type, listener, options) {
        if (type === 'beforeunload' && listener) {
          const capture = normalizeCapture(options);
          const once = Boolean(options && typeof options === 'object' && options.once);
          const exists = listeners.some(
            (e) => e.listener === listener && e.capture === capture,
          );
          if (!exists) {
            listeners.push({ listener, capture, once });
          }
          if (options && typeof options === 'object' && options.signal) {
            const sig = options.signal;
            const remove = () => {
              const idx = listeners.findIndex(
                (e) => e.listener === listener && e.capture === capture,
              );
              if (idx !== -1) listeners.splice(idx, 1);
            };
            if (sig.aborted) {
              remove();
            } else if (typeof sig.addEventListener === 'function') {
              sig.addEventListener('abort', remove, { once: true });
            }
          }
          return;
        }
        return origAdd(type, listener, options);
      },
    });
    Object.defineProperty(window, 'removeEventListener', {
      configurable: true,
      writable: true,
      value: function (type, listener, options) {
        if (type === 'beforeunload' && listener) {
          const capture = normalizeCapture(options);
          const idx = listeners.findIndex(
            (e) => e.listener === listener && e.capture === capture,
          );
          if (idx !== -1) listeners.splice(idx, 1);
          return;
        }
        return origRemove(type, listener, options);
      },
    });
  } catch {}

  try {
    Object.defineProperty(window, CHECK_FN, {
      configurable: true,
      value: function () {
        const wouldPrompt = runProbe();
        listeners.length = 0;
        return wouldPrompt;
      },
    });
  } catch {}
})();`;

const dialogs = new Map<number, TrackedDialog>();
const beforeUnloadAccepted = new Map<number, number>();
const beforeUnloadGuarded = new Set<number>();
let listenersRegistered = false;

const PING_TIMEOUT_MS = 400;
const PROBE_EVENT_WAIT_MS = 400;
const UNLOAD_PREP_TIMEOUT_MS = 500;
const PROBE_OWNER = 'dialog-probe';

export function recordBeforeUnloadAccepted(tabId: number): void {
  beforeUnloadAccepted.set(tabId, Date.now());
}

export function clearBeforeUnloadAccepted(tabId: number): void {
  beforeUnloadAccepted.delete(tabId);
}

/**
 * Return true once if a beforeunload dialog on this agent tab was suppressed or
 * auto-accepted since the last clear/consume.
 */
export function consumeBeforeUnloadAccepted(tabId: number): boolean {
  return beforeUnloadAccepted.delete(tabId);
}

/** chrome.debugger.onEvent handler: CDP dialog events from any of our sessions. */
export function handleDebuggerEvent(
  source: chrome.debugger.Debuggee,
  method: string,
  params?: any,
): void {
  const tabId = source.tabId;
  if (typeof tabId !== 'number') return;
  if (method === 'Page.javascriptDialogOpening') {
    const type = String(params?.type ?? 'alert');
    const message = String(params?.message ?? '');
    if (type === 'beforeunload' && isAgentOwnedTabSync(tabId)) {
      recordBeforeUnloadAccepted(tabId);
      cdpSessionManager
        .sendCommand(tabId, 'Page.handleJavaScriptDialog', { accept: true })
        .catch(() => undefined);
      return;
    }
    dialogs.set(tabId, {
      type,
      message,
      confirmed: true,
      at: Date.now(),
    });
  } else if (method === 'Page.javascriptDialogClosed') {
    dialogs.delete(tabId);
  } else if (method === 'Runtime.bindingCalled' && params?.name === BEFOREUNLOAD_BINDING) {
    if (isAgentOwnedTabSync(tabId)) {
      recordBeforeUnloadAccepted(tabId);
    }
  }
}

function registerListeners(): void {
  if (listenersRegistered) return;
  listenersRegistered = true;
  try {
    chrome.debugger.onEvent.addListener(handleDebuggerEvent);
  } catch (e) {
    console.warn('[dialog-tracker] could not register debugger.onEvent listener:', e);
  }
  try {
    chrome.tabs.onRemoved.addListener((tabId) => {
      dialogs.delete(tabId);
      beforeUnloadGuarded.delete(tabId);
    });
  } catch {
    /* tabs API unavailable in tests */
  }
  try {
    // A new document in the main frame means the old page, and its dialog, are gone.
    chrome.webNavigation.onCommitted.addListener((details) => {
      if (details.frameId === 0) dialogs.delete(details.tabId);
    });
  } catch {
    /* webNavigation unavailable in tests */
  }
}

registerListeners();

// ---------------------------------------------------------------------------
// Dialog watch: a debugger session with the Page domain enabled BEFORE acting
// ---------------------------------------------------------------------------

/**
 * Chrome lets a CDP client answer a dialog only when that client had the Page
 * domain enabled when the dialog opened; a client that attaches afterwards is
 * told "No dialog is showing". So every acting tool arms a watch first, and the
 * watch outlives the action while a dialog is open.
 */
const WATCH_OWNER = 'dialog-watch';
const WATCH_IDLE_MS = 60_000;
const WATCH_ENABLE_TIMEOUT_MS = 1500;
const watchTimers = new Map<number, ReturnType<typeof setTimeout>>();
const watching = new Set<number>();

function scheduleWatchRelease(tabId: number): void {
  const prev = watchTimers.get(tabId);
  if (prev) clearTimeout(prev);
  watchTimers.set(
    tabId,
    setTimeout(() => {
      watchTimers.delete(tabId);
      // Keep the session while a dialog is open: dropping it loses the only
      // client that can answer the dialog.
      if (dialogs.get(tabId)?.confirmed) {
        scheduleWatchRelease(tabId);
        return;
      }
      if (!watching.delete(tabId)) return;
      beforeUnloadGuarded.delete(tabId);
      cdpSessionManager.detach(tabId, WATCH_OWNER).catch(() => undefined);
    }, WATCH_IDLE_MS),
  );
}

/** In-flight watch attaches, shared by concurrent callers so each tab holds one watch ref. */
const pendingWatch = new Map<number, Promise<void>>();

async function attachWatch(tabId: number): Promise<void> {
  if (watching.has(tabId)) return;
  let pending = pendingWatch.get(tabId);
  if (!pending) {
    pending = cdpSessionManager
      .attach(tabId, WATCH_OWNER)
      .then(() => {
        watching.add(tabId);
      })
      .finally(() => pendingWatch.delete(tabId));
    pendingWatch.set(tabId, pending);
  }
  await pending;
}

async function armBeforeUnloadGuardOnAttachedTab(tabId: number): Promise<void> {
  if (beforeUnloadGuarded.has(tabId)) return;
  beforeUnloadGuarded.add(tabId);
  try {
    await Promise.race([
      (async () => {
        await cdpSessionManager.sendCommand(
          tabId,
          'Page.addScriptToEvaluateOnNewDocument',
          { source: BEFOREUNLOAD_GUARD_SCRIPT },
          { timeoutMs: WATCH_ENABLE_TIMEOUT_MS },
        );
        await cdpSessionManager
          .sendCommand(tabId, 'Runtime.enable', undefined, { timeoutMs: WATCH_ENABLE_TIMEOUT_MS })
          .catch(() => undefined);
        await cdpSessionManager
          .sendCommand(
            tabId,
            'Runtime.addBinding',
            { name: BEFOREUNLOAD_BINDING },
            { timeoutMs: WATCH_ENABLE_TIMEOUT_MS },
          )
          .catch(() => undefined);
        await cdpSessionManager
          .sendCommand(
            tabId,
            'Runtime.evaluate',
            { expression: BEFOREUNLOAD_GUARD_SCRIPT },
            { timeoutMs: WATCH_ENABLE_TIMEOUT_MS },
          )
          .catch(() => undefined);
      })(),
      delay(WATCH_ENABLE_TIMEOUT_MS),
    ]);
  } catch {
    beforeUnloadGuarded.delete(tabId);
  }
}

/** Arm the dialog watch on a tab (idempotent). Never throws. */
export async function ensureDialogWatch(tabId: number): Promise<void> {
  try {
    await attachWatch(tabId);
    // Enable while the page still answers; do not hang on a page that does not.
    await Promise.race([
      cdpSessionManager
        .sendCommand(tabId, 'Page.enable', undefined, { timeoutMs: WATCH_ENABLE_TIMEOUT_MS })
        .catch(() => undefined),
      delay(WATCH_ENABLE_TIMEOUT_MS),
    ]);
    if (await isAgentOwnedTab(tabId)) {
      await armBeforeUnloadGuardOnAttachedTab(tabId);
    }
  } catch {
    // Another debugger (DevTools) owns the tab: dialogs are still reported by
    // pingTab/probeDialog, just not answerable by us.
  }
  scheduleWatchRelease(tabId);
}

/**
 * In-page helper (plain synchronous JS, no outer closures): probes and clears
 * any beforeunload handler on the current document and returns true if one
 * would have prompted the user.
 */
export function checkAndClearBeforeUnloadInPage(): boolean {
  const win = window as unknown as Record<string, unknown>;
  const checkFn = win.__mokutabCheckAndClearBeforeUnload;
  if (typeof checkFn === 'function') {
    try {
      return Boolean((checkFn as () => unknown)());
    } catch {
      return false;
    }
  }
  let wouldPrompt = false;
  let rvSet = false;
  const probe = {
    type: 'beforeunload',
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {},
    get returnValue() {
      return rvSet ? '' : undefined;
    },
    set returnValue(v: unknown) {
      if (v !== undefined && v !== null && v !== false) {
        rvSet = true;
      }
    },
  };
  const onbu = window.onbeforeunload;
  try {
    window.onbeforeunload = null;
  } catch {
    /* ignore */
  }
  if (typeof onbu === 'function') {
    try {
      const ret = onbu.call(window, probe as unknown as BeforeUnloadEvent);
      if (probe.defaultPrevented || rvSet || (ret !== undefined && ret !== null)) {
        wouldPrompt = true;
      }
    } catch {
      /* ignore */
    }
  }
  return wouldPrompt;
}

/**
 * Prepare an agent-owned tab before an explicit navigation or close: probes and
 * clears any beforeunload handlers in all frames (never touches owner tabs) and
 * records whether unsaved input would have triggered a prompt. Never throws.
 */
export async function prepareAgentTabForUnload(tabId: number): Promise<boolean> {
  if (!(await isAgentOwnedTab(tabId))) return false;
  try {
    const exec = chrome.scripting?.executeScript;
    if (typeof exec !== 'function') return false;
    const results = await Promise.race([
      exec({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        func: checkAndClearBeforeUnloadInPage,
      }).catch(() => []),
      delay(UNLOAD_PREP_TIMEOUT_MS).then(() => []),
    ]);
    const prompted = Array.isArray(results) && results.some((r) => r?.result === true);
    if (prompted) {
      recordBeforeUnloadAccepted(tabId);
    }
    return prompted;
  } catch {
    return false;
  }
}

/** True when this extension holds a Page-enabled session on the tab (so a dialog can be answered). */
export function isDialogWatched(tabId: number): boolean {
  return watching.has(tabId);
}

try {
  chrome.debugger.onDetach.addListener((source) => {
    if (typeof source.tabId === 'number') {
      watching.delete(source.tabId);
      beforeUnloadGuarded.delete(source.tabId);
    }
  });
} catch {
  /* debugger API unavailable in tests */
}

/** Test seam. */
export async function __resetBeforeUnloadStateForTest(): Promise<void> {
  beforeUnloadAccepted.clear();
  beforeUnloadGuarded.clear();
  for (const timer of watchTimers.values()) clearTimeout(timer);
  watchTimers.clear();
  const ids = [...watching];
  watching.clear();
  for (const id of ids) {
    await cdpSessionManager.detach(id, WATCH_OWNER).catch(() => undefined);
  }
}

/** The dialog tracked for a tab, confirmed or suspected. */
export function getDialog(tabId: number): TrackedDialog | null {
  return dialogs.get(tabId) ?? null;
}

/** Forget a tab's dialog: it was answered, or the tab proved responsive. */
export function clearDialog(tabId: number): void {
  dialogs.delete(tabId);
}

/** Record a dialog seen some other way (tests, or a caller that saw the event). */
export function noteDialog(tabId: number, dialog: Omit<TrackedDialog, 'at'>): void {
  dialogs.set(tabId, { ...dialog, at: Date.now() });
}

function pingInPage(): number {
  return 1;
}

/**
 * Does the tab's main frame still run injected script? A tab blocked by a JS
 * dialog does not answer; a tab that answers has no dialog open.
 * Resolves 'ok', 'blocked' (no answer in time) or 'unavailable' (injection
 * refused, e.g. chrome:// pages or a frame torn down by navigation).
 */
export function pingTab(
  tabId: number,
  timeoutMs = PING_TIMEOUT_MS,
): Promise<'ok' | 'blocked' | 'unavailable'> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve('blocked');
    }, timeoutMs);
    chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: pingInPage }).then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        dialogs.delete(tabId);
        resolve('ok');
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve('unavailable');
      },
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Find out whether a tab that stopped answering has a dialog open. Enables the
 * Page domain on a short-lived debugger session and waits for Chrome to
 * report the pending dialog. Returns the tracked dialog (confirmed, or a
 * suspected one when the page is blocked but no event arrived).
 */
export async function probeDialog(tabId: number): Promise<TrackedDialog | null> {
  const known = dialogs.get(tabId);
  if (known?.confirmed) return known;
  try {
    await cdpSessionManager.withSession(tabId, PROBE_OWNER, async () => {
      // Never await Page.enable here: the probe runs exactly when the page does
      // not answer, and the renderer half of Page.enable waits on the page. Fire
      // it and watch for the dialog event for a short window instead, so the
      // session is always released.
      cdpSessionManager
        .sendCommand(tabId, 'Page.enable', undefined, { timeoutMs: PROBE_EVENT_WAIT_MS })
        .catch(() => undefined);
      const until = Date.now() + PROBE_EVENT_WAIT_MS;
      while (Date.now() < until && !dialogs.get(tabId)?.confirmed) {
        await delay(50);
      }
    });
  } catch {
    // Another debugger client owns the tab, or it closed: fall through to the guess.
  }
  const found = dialogs.get(tabId);
  if (found?.confirmed) return found;
  // Not stored: a heavy page that is merely slow must not be reported as a
  // dialog (an agent would try to answer it). Callers get the guess to word an
  // error, nothing more.
  return {
    type: 'unknown',
    message:
      'The page stopped answering scripts; a JS dialog (alert/confirm/prompt) is probably open, or the page is busy.',
    confirmed: false,
    at: Date.now(),
  };
}
