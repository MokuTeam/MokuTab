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
import { sanitizeText } from '@/utils/output-sanitizer';
import {
  hydrateAgentTabRegistry,
  isAgentOwnedTab,
  isAgentOwnedTabSync,
  getCachedAgentWindowId,
  isReleasedAgentTab,
  onUntrustedAgentTabsDropped,
  releaseAgentTabOwnership,
} from '../../agent-tab-registry';
import { isHeldTab, onHoldStart } from '../../held-tabs';

export interface TrackedDialog {
  type: string;
  /** Redacted like any page text: it goes into tool results. */
  message: string;
  /** true when CDP reported it; false when the page merely stopped answering. */
  confirmed: boolean;
  at: number;
}

/**
 * Injected into agent-owned tabs via Page.addScriptToEvaluateOnNewDocument so
 * beforeunload never triggers Chrome's native "Leave site?" prompt or surfaces
 * a minimized agents window.
 *
 * A capture listener stops every real beforeunload event, and the page's own
 * window.addEventListener('beforeunload', ...) listeners are kept aside instead
 * of being registered. __mokutabCheckAndClearBeforeUnload probes them and
 * window.onbeforeunload with a synthetic event (called before an explicit
 * navigate or close) so the agent can be told that unsaved input was dropped;
 * it changes nothing in the page. It returns null once the guard is disarmed.
 *
 * __mokutabDisarmBeforeUnloadGuard undoes all of it when the tab stops being
 * agent-owned: the capture listener goes, window.addEventListener and
 * removeEventListener are the page's again, and the listeners kept aside are
 * registered for real, in order and with their original options, so the page's
 * prompts work as if the guard had never been there.
 */
export const BEFOREUNLOAD_GUARD_SCRIPT = `(() => {
  const FLAG = '__mokutabBeforeUnloadGuard';
  const CHECK_FN = '__mokutabCheckAndClearBeforeUnload';
  const DISARM_FN = '__mokutabDisarmBeforeUnloadGuard';
  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true, configurable: true });
  } catch {
    window[FLAG] = true;
  }

  let disarmed = false;
  const listeners = [];
  const nativeAdd = window.addEventListener;
  const nativeRemove = window.removeEventListener;
  // Normally inherited from EventTarget.prototype; kept to put back exactly.
  const ownAdd = Object.getOwnPropertyDescriptor(window, 'addEventListener');
  const ownRemove = Object.getOwnPropertyDescriptor(window, 'removeEventListener');

  function restoreOwn(name, wrapper, own) {
    // A page that wrapped our wrapper keeps its own: ours pass through now.
    if (window[name] !== wrapper) return;
    if (own) Object.defineProperty(window, name, own);
    else delete window[name];
  }

  function captureOf(options) {
    if (typeof options === 'boolean') return options;
    return Boolean(options && options.capture);
  }

  function findEntry(listener, capture) {
    for (let i = 0; i < listeners.length; i++) {
      if (listeners[i].listener === listener && listeners[i].capture === capture) return i;
    }
    return -1;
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

  const guardListener = function (event) {
    if (disarmed) return;
    try {
      event.stopImmediatePropagation();
    } catch {}
  };
  nativeAdd.call(window, 'beforeunload', guardListener, true);

  const wrappedAdd = function (type, listener, options) {
    const target = this == null ? window : this;
    if (!disarmed && type === 'beforeunload' && listener && target === window) {
      const capture = captureOf(options);
      const signal = options && typeof options === 'object' ? options.signal : undefined;
      if (signal && signal.aborted) return;
      if (findEntry(listener, capture) !== -1) return;
      const entry = { listener, capture, options };
      listeners.push(entry);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener(
          'abort',
          () => {
            const idx = listeners.indexOf(entry);
            if (idx !== -1) listeners.splice(idx, 1);
          },
          { once: true },
        );
      }
      return;
    }
    return nativeAdd.call(target, type, listener, options);
  };

  const wrappedRemove = function (type, listener, options) {
    const target = this == null ? window : this;
    if (!disarmed && type === 'beforeunload' && listener && target === window) {
      const idx = findEntry(listener, captureOf(options));
      if (idx !== -1) {
        listeners.splice(idx, 1);
        return;
      }
    }
    return nativeRemove.call(target, type, listener, options);
  };

  try {
    Object.defineProperty(window, 'addEventListener', {
      configurable: true,
      writable: true,
      value: wrappedAdd,
    });
    Object.defineProperty(window, 'removeEventListener', {
      configurable: true,
      writable: true,
      value: wrappedRemove,
    });
  } catch {}

  try {
    Object.defineProperty(window, CHECK_FN, {
      configurable: true,
      value: function () {
        return disarmed ? null : runProbe();
      },
    });
    Object.defineProperty(window, DISARM_FN, {
      configurable: true,
      value: function () {
        if (disarmed) return false;
        disarmed = true;
        try {
          nativeRemove.call(window, 'beforeunload', guardListener, true);
        } catch {}
        try {
          restoreOwn('addEventListener', wrappedAdd, ownAdd);
          restoreOwn('removeEventListener', wrappedRemove, ownRemove);
        } catch {}
        const pending = listeners.splice(0, listeners.length);
        for (let i = 0; i < pending.length; i++) {
          try {
            nativeAdd.call(window, 'beforeunload', pending[i].listener, pending[i].options);
          } catch {}
        }
        return true;
      },
    });
  } catch {}

  // A document that goes into the back/forward cache drops its guard: whoever
  // goes back to it may be a person, and no disarm reaches a cached document.
  try {
    nativeAdd.call(
      window,
      'pagehide',
      function (event) {
        if (event && event.persisted) {
          try {
            window[DISARM_FN]();
          } catch {}
        }
      },
      true,
    );
  } catch {}
})();`;

const dialogs = new Map<number, TrackedDialog>();
const beforeUnloadAccepted = new Map<number, number>();
/**
 * The guard's new-document script in this extension's debugger session on a
 * tab. Present only while the dialog watch holds that session; `identifier`
 * stays null until Page.addScriptToEvaluateOnNewDocument answers.
 */
interface GuardScript {
  identifier: string | null;
  cancelled: boolean;
}
const guardScripts = new Map<number, GuardScript>();

/**
 * Agent tabs a person took without the viewer (Cancel on Chrome's debugging
 * bar, a drag out of the agents window). The agent never closes them and a
 * navigate there is refused (taken_by_person); their prompts are the person's:
 * never auto-accepted, and no guard is armed in them. A drag back into the
 * agents window ends the mark.
 */
const takenByPerson = new Set<number>();
const TAKEN_TAB_IDS_KEY = 'agentTakenTabIds';

function persistTakenTabs(): void {
  try {
    void chrome.storage?.session
      ?.set?.({ [TAKEN_TAB_IDS_KEY]: [...takenByPerson] })
      ?.catch?.(() => undefined);
  } catch {
    /* storage.session unavailable in tests */
  }
}

/**
 * Taken tabs outlive a service-worker restart (chrome.storage.session; after an
 * extension reload the registry no longer trusts the tab, see
 * onUntrustedAgentTabsDropped, and a browser restart starts over).
 */
const takenTabsLoaded: Promise<void> = (async () => {
  try {
    const stored = await chrome.storage?.session?.get?.(TAKEN_TAB_IDS_KEY);
    const ids = stored?.[TAKEN_TAB_IDS_KEY];
    if (Array.isArray(ids)) {
      for (const id of ids) if (typeof id === 'number') takenByPerson.add(id);
    }
  } catch {
    /* storage.session unavailable */
  }
})();

/**
 * Whether the bridge on this connection hands tabs back (its answer to the
 * settings push carried a run id). An older bridge never sends
 * AGENT_TAB_RELEASE, so a tab it lets go of would keep its guard: with such a
 * bridge no guard is armed and no prompt is accepted, as before agent tabs had
 * a guard.
 */
let bridgeHandsTabsBack = false;

export function setBridgeHandsTabsBack(value: boolean): void {
  bridgeHandsTabsBack = value;
}

/** Whether a person took this agent tab without the viewer. */
export async function isTakenByPerson(tabId: number): Promise<boolean> {
  await takenTabsLoaded;
  return takenByPerson.has(tabId);
}

/**
 * Whether the tab is an agent's to work in: owned by one and not taken by a
 * person. A taken tab stays in the registry, so isAgentOwnedTab alone still
 * says yes for it.
 */
export async function isAgentTab(tabId: number): Promise<boolean> {
  return !(await isTakenByPerson(tabId)) && (await isAgentOwnedTab(tabId));
}
let listenersRegistered = false;

const PING_TIMEOUT_MS = 400;
const PROBE_EVENT_WAIT_MS = 400;
const UNLOAD_PREP_TIMEOUT_MS = 500;
const DISARM_TIMEOUT_MS = 2000;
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

/** Callers waiting on work that a dialog on the tab would block. */
const dialogListeners = new Map<number, Set<(dialog: TrackedDialog) => void>>();

/** Call `listener` when Chrome reports a dialog opening on the tab. Returns the unsubscribe. */
export function onDialogOpened(
  tabId: number,
  listener: (dialog: TrackedDialog) => void,
): () => void {
  const listeners = dialogListeners.get(tabId) ?? new Set();
  listeners.add(listener);
  dialogListeners.set(tabId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && dialogListeners.get(tabId) === listeners) {
      dialogListeners.delete(tabId);
    }
  };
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
    const message = sanitizeText(String(params?.message ?? '')).text;
    if (
      type === 'beforeunload' &&
      bridgeHandsTabsBack &&
      isAgentOwnedTabSync(tabId) &&
      !takenByPerson.has(tabId)
    ) {
      recordBeforeUnloadAccepted(tabId);
      cdpSessionManager
        .sendCommand(tabId, 'Page.handleJavaScriptDialog', { accept: true })
        .catch(() => undefined);
      return;
    }
    const dialog: TrackedDialog = { type, message, confirmed: true, at: Date.now() };
    dialogs.set(tabId, dialog);
    for (const listener of [...(dialogListeners.get(tabId) ?? [])]) listener(dialog);
  } else if (method === 'Page.javascriptDialogClosed') {
    dialogs.delete(tabId);
    if (watchedForDialog.has(tabId)) scheduleWatchRelease(tabId, WATCH_AFTER_ANSWER_MS);
  }
}

/** chrome.tabs.onRemoved handler: forget dialog state and cancel idle watch timer. */
export function handleTabRemoved(tabId: number): void {
  dialogs.delete(tabId);
  if (takenByPerson.delete(tabId)) persistTakenTabs();
  forgetGuardScript(tabId);
  cancelWatchTimer(tabId);
  watching.delete(tabId);
  watchedForDialog.delete(tabId);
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
    chrome.tabs.onRemoved.addListener(handleTabRemoved);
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
/** Long enough for a second dialog of the same script (confirm, then confirm again). */
const WATCH_AFTER_ANSWER_MS = 1_000;
/** A person's tabs whose watch exists only until the dialog on them is answered. */
const watchedForDialog = new Set<number>();
const watchTimers = new Map<number, ReturnType<typeof setTimeout>>();
const watching = new Set<number>();
/** How many calls work on an agent's tab now: its watch does not run out under them. */
const agentTabCalls = new Map<number, number>();

function cancelWatchTimer(tabId: number): void {
  const prev = watchTimers.get(tabId);
  if (prev) {
    clearTimeout(prev);
    watchTimers.delete(tabId);
  }
}

function scheduleWatchRelease(tabId: number, idleMs = WATCH_IDLE_MS): void {
  cancelWatchTimer(tabId);
  watchTimers.set(
    tabId,
    setTimeout(() => {
      watchTimers.delete(tabId);
      // Keep the session while a dialog is open: dropping it loses the only
      // client that can answer the dialog.
      const inUse = agentTabCalls.has(tabId) && !watchedForDialog.has(tabId);
      if (inUse || dialogs.get(tabId)?.confirmed) {
        scheduleWatchRelease(tabId);
        return;
      }
      watchedForDialog.delete(tabId);
      if (!watching.delete(tabId)) return;
      // Another owner (the viewer) can keep the debugger session alive, and
      // the guard script with it: take the script out before letting go.
      void removeGuardScript(tabId)
        .catch(() => undefined)
        .then(() => cdpSessionManager.detach(tabId, WATCH_OWNER))
        .catch(() => undefined);
    }, idleMs),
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

/** The session's script is gone with it (detach, closed tab): nothing to remove. */
function forgetGuardScript(tabId: number): void {
  const script = guardScripts.get(tabId);
  if (!script) return;
  script.cancelled = true;
  guardScripts.delete(tabId);
}

async function removeScriptById(tabId: number, identifier: string): Promise<void> {
  // Only through a session we still hold: sendCommand would otherwise attach
  // the debugger just to remove a script that died with the old session.
  if (!cdpSessionManager.isAttached(tabId)) return;
  await Promise.race([
    cdpSessionManager
      .sendCommand(
        tabId,
        'Page.removeScriptToEvaluateOnNewDocument',
        { identifier },
        { timeoutMs: WATCH_ENABLE_TIMEOUT_MS },
      )
      .catch(() => undefined),
    delay(WATCH_ENABLE_TIMEOUT_MS),
  ]);
}

/**
 * Take the guard's new-document script out of the tab's debugger session, so
 * no later document in the tab gets the guard. A script still being added is
 * removed as soon as Chrome answers with its identifier. Never throws.
 */
async function removeGuardScript(tabId: number): Promise<void> {
  const script = guardScripts.get(tabId);
  if (!script) return;
  script.cancelled = true;
  guardScripts.delete(tabId);
  if (script.identifier) await removeScriptById(tabId, script.identifier);
}

async function armBeforeUnloadGuardOnAttachedTab(tabId: number): Promise<void> {
  // A person may have taken the tab while the caller was checking ownership.
  if (!bridgeHandsTabsBack || guardScripts.has(tabId) || takenByPerson.has(tabId)) return;
  const script: GuardScript = { identifier: null, cancelled: false };
  guardScripts.set(tabId, script);
  const added = cdpSessionManager
    .sendCommand<{
      identifier?: unknown;
    }>(
      tabId,
      'Page.addScriptToEvaluateOnNewDocument',
      { source: BEFOREUNLOAD_GUARD_SCRIPT },
      { timeoutMs: WATCH_ENABLE_TIMEOUT_MS },
    )
    .then(
      (reply) => {
        const identifier = typeof reply?.identifier === 'string' ? reply.identifier : null;
        if (script.cancelled) {
          // Disarmed while the add was in flight: undo it.
          if (identifier) return removeScriptById(tabId, identifier);
          return undefined;
        }
        script.identifier = identifier;
        return undefined;
      },
      () => {
        if (guardScripts.get(tabId) === script) guardScripts.delete(tabId);
      },
    );
  await Promise.race([added, delay(WATCH_ENABLE_TIMEOUT_MS)]);
  // A hold, a release or a take that landed while the script was being added.
  if (!script.cancelled && (takenByPerson.has(tabId) || !(await isAgentOwnedTab(tabId)))) {
    await removeGuardScript(tabId);
  }
}

/** Arm the dialog watch on a tab (idempotent). Never throws. */
export async function ensureDialogWatch(tabId: number): Promise<void> {
  watchedForDialog.delete(tabId);
  // The old idle timer can expire while Page.enable is in flight.
  cancelWatchTimer(tabId);
  try {
    await attachWatch(tabId);
    // Enable while the page still answers; do not hang on a page that does not.
    await Promise.race([
      cdpSessionManager
        .sendCommand(tabId, 'Page.enable', undefined, { timeoutMs: WATCH_ENABLE_TIMEOUT_MS })
        .catch(() => undefined),
      delay(WATCH_ENABLE_TIMEOUT_MS),
    ]);
    if (await isAgentTab(tabId)) await armBeforeUnloadGuardOnAttachedTab(tabId);
  } catch {
    // Watch unavailable: dialogs are still reported by
    // pingTab/probeDialog, just not answerable by us.
  }
  // A hand-back and a dialog answer meanwhile may have set a shorter timer.
  if (watching.has(tabId) && !watchTimers.has(tabId)) scheduleWatchRelease(tabId);
}

/**
 * Keep the session on a person's tab until the dialog a call saw is answered,
 * and not longer. A watch that a click or fill tool armed keeps its own time.
 */
async function watchUntilAnswered(tabId: number): Promise<void> {
  const armedByTool = watching.has(tabId) && !watchedForDialog.has(tabId);
  await ensureDialogWatch(tabId);
  if (armedByTool) return;
  watchedForDialog.add(tabId);
  // Answered while the watch was being armed: no close event comes any more.
  if (!dialogs.get(tabId)?.confirmed) scheduleWatchRelease(tabId, WATCH_AFTER_ANSWER_MS);
}

/** Session owner that watches a tab for the length of one call. */
const CALL_WATCH_OWNER = 'dialog-call';

function countAgentTabCall(tabId: number, change: 1 | -1): void {
  const calls = (agentTabCalls.get(tabId) ?? 0) + change;
  if (calls > 0) agentTabCalls.set(tabId, calls);
  else agentTabCalls.delete(tabId);
}

/**
 * Watch a tab for dialogs while one call works on it. Returns the function
 * that ends the watch. An agent's tab keeps the watch for its whole idle time
 * after the call, so a dialog that a job opens between two polls is still
 * reported and can be answered. On a person's tab the debugger goes with the
 * call: it stays only while a dialog that the call saw is open, because no
 * other client could answer that one. Whose tab it is counts at the end of the
 * call: a person can take it meanwhile. Never throws.
 */
export async function watchDuringCall(tabId: number): Promise<() => Promise<void>> {
  const agentTab = await isAgentTab(tabId);
  if (agentTab) await ensureDialogWatch(tabId);
  try {
    await cdpSessionManager.attach(tabId, CALL_WATCH_OWNER);
  } catch {
    // Watch unavailable: no dialog events here.
    return async () => undefined;
  }
  if (!agentTab) {
    await Promise.race([
      cdpSessionManager
        .sendCommand(tabId, 'Page.enable', undefined, { timeoutMs: WATCH_ENABLE_TIMEOUT_MS })
        .catch(() => undefined),
      delay(WATCH_ENABLE_TIMEOUT_MS),
    ]);
  }
  if (agentTab) countAgentTabCall(tabId, 1);
  return async () => {
    if (agentTab) countAgentTabCall(tabId, -1);
    const stillAgentTab = agentTab && (await isAgentTab(tabId));
    if (dialogs.get(tabId)?.confirmed) {
      // Takes its own hold on the session before this one lets go. Not awaited:
      // the blocked page would only delay the reply.
      void (stillAgentTab ? ensureDialogWatch(tabId) : watchUntilAnswered(tabId));
    } else if (stillAgentTab && watching.has(tabId)) {
      scheduleWatchRelease(tabId);
    }
    await cdpSessionManager.detach(tabId, CALL_WATCH_OWNER).catch(() => undefined);
  };
}

/**
 * In-page helper (plain synchronous JS, no outer closures): returns true when a
 * beforeunload handler on the current document would have prompted.
 *
 * With an armed guard it only probes: the guard swallows the real event. With
 * no guard (or a disarmed one) it probes window.onbeforeunload and clears it so
 * the coming navigation does not prompt, keeping the handler aside so a later
 * disarm can put it back if the page stays. Listeners added with
 * addEventListener cannot be seen without the guard; their prompt is accepted
 * through the CDP dialog watch instead.
 */
export function checkAndClearBeforeUnloadInPage(): boolean {
  const win = window as unknown as Record<string, unknown>;
  const checkFn = win.__mokutabCheckAndClearBeforeUnload;
  if (typeof checkFn === 'function') {
    try {
      const armed = (checkFn as () => unknown)();
      if (armed === true || armed === false) return armed;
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
  if (typeof onbu !== 'function') return false;
  try {
    Object.defineProperty(window, '__mokutabStashedOnBeforeUnload', {
      value: onbu,
      configurable: true,
      writable: true,
    });
  } catch {
    /* ignore */
  }
  try {
    window.onbeforeunload = null;
  } catch {
    /* ignore */
  }
  try {
    const ret = onbu.call(window, probe as unknown as BeforeUnloadEvent);
    if (probe.defaultPrevented || rvSet || (ret !== undefined && ret !== null)) {
      wouldPrompt = true;
    }
  } catch {
    /* ignore */
  }
  return wouldPrompt;
}

/**
 * In-page helper (plain synchronous JS, no outer closures): undo everything
 * this extension did to beforeunload in the current document, so the page's
 * own prompts work again. Returns true when something was restored.
 */
export function disarmBeforeUnloadGuardInPage(): boolean {
  const win = window as unknown as Record<string, unknown>;
  let restored = false;
  const disarm = win.__mokutabDisarmBeforeUnloadGuard;
  if (typeof disarm === 'function') {
    try {
      restored = (disarm as () => unknown)() === true;
    } catch {
      /* ignore */
    }
  }
  const stashed = win.__mokutabStashedOnBeforeUnload;
  if (typeof stashed === 'function') {
    try {
      delete win.__mokutabStashedOnBeforeUnload;
    } catch {
      /* ignore */
    }
    // A handler the page set since then wins.
    if (window.onbeforeunload === null) {
      try {
        window.onbeforeunload = stashed as (
          this: WindowEventHandlers,
          ev: BeforeUnloadEvent,
        ) => unknown;
        restored = true;
      } catch {
        /* ignore */
      }
    }
  }
  return restored;
}

/**
 * The tab stops being agent-owned (released to a person, or held in the
 * viewer): take the guard's new-document script out of the debugger session
 * and disarm the guard in the live document of every frame through
 * chrome.scripting, which needs no debugger. With `releaseWatch` the dialog
 * watch lets go of the tab too. Resolves the number of frames where something
 * was restored. Never throws.
 */
export async function disarmBeforeUnloadGuard(
  tabId: number,
  options: { releaseWatch?: boolean } = {},
): Promise<number> {
  if (typeof tabId !== 'number') return 0;
  clearBeforeUnloadAccepted(tabId);
  await removeGuardScript(tabId).catch(() => undefined);
  if (options.releaseWatch && dialogs.get(tabId)?.confirmed === true) {
    // Only this session can answer the open dialog. It goes right after that.
    if (watching.has(tabId)) watchedForDialog.add(tabId);
  } else if (options.releaseWatch) {
    cancelWatchTimer(tabId);
    if (watching.delete(tabId)) {
      await cdpSessionManager.detach(tabId, WATCH_OWNER).catch(() => undefined);
    } else if (!cdpSessionManager.isAttached(tabId) && (await debuggerAttachedTo(tabId))) {
      // A worker that restarted lost its handle on the session and on the guard
      // script in it: ending the session removes the script. Only this
      // extension's own session can be detached from here.
      try {
        await cdpSessionManager.detachUntracked(tabId);
      } catch {
        /* not attached by this extension, or already gone */
      }
    }
  }
  try {
    const exec = chrome.scripting?.executeScript;
    if (typeof exec !== 'function') return 0;
    const results = await Promise.race([
      exec({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        func: disarmBeforeUnloadGuardInPage,
      }).catch(() => []),
      delay(DISARM_TIMEOUT_MS).then(() => []),
    ]);
    return Array.isArray(results) ? results.filter((r) => r?.result === true).length : 0;
  } catch {
    return 0;
  }
}

// A person taking a tab in the viewer gets the page's own prompts for as long
// as the hold lasts. The registry entry stays, so the agent's next navigate or
// close after the hold arms the guard again.
onHoldStart((tabId) => {
  void disarmBeforeUnloadGuard(tabId);
});

/**
 * A person took an agent tab without the viewer: its page gets its own prompts
 * back and a "Leave site?" dialog there is theirs to answer. The agent never
 * closes it or navigates it; the agent's close or release hands it to the
 * person for good. Resolves the number of frames where something was restored.
 */
export async function handAgentTabToPersonForNow(tabId: number): Promise<number> {
  await takenTabsLoaded;
  takenByPerson.add(tabId);
  persistTakenTabs();
  return disarmBeforeUnloadGuard(tabId, { releaseWatch: true });
}

/**
 * Cancel on the debugging bar stops every session of this extension. Agent
 * tabs a person can see are handed over; tabs in the agents window keep their
 * guard while it is minimized (nobody types there). Never throws.
 */
async function takeFromAgentOnCancel(tabId: number): Promise<void> {
  try {
    // A worker woken by this event has not read its registry yet.
    await hydrateAgentTabRegistry();
    if (!isAgentOwnedTabSync(tabId)) return;
    const tab = await chrome.tabs.get(tabId);
    const agentsWindow = getCachedAgentWindowId();
    if (agentsWindow !== null && tab?.windowId === agentsWindow) {
      let minimized = false;
      try {
        minimized = (await chrome.windows.get(agentsWindow))?.state === 'minimized';
      } catch {
        /* unreadable: the person may see it */
      }
      if (minimized) return;
    }
    await handAgentTabToPersonForNow(tabId);
  } catch {
    /* tab gone */
  }
}

/**
 * A close of the agent's reached a tab a person took: the tab stays open and is
 * the person's from now on (unregistered, its guard disarmed). True when the
 * tab was taken, so the caller must not close it.
 */
export async function keepTakenTabForPerson(tabId: number): Promise<boolean> {
  if (!(await isTakenByPerson(tabId))) return false;
  releaseAgentTabOwnership(tabId);
  await disarmBeforeUnloadGuard(tabId, { releaseWatch: true });
  return true;
}

/** A taken tab a person put back into the agents window is the agent's again. */
export async function clearTakenMark(tabId: number): Promise<void> {
  await takenTabsLoaded;
  if (takenByPerson.delete(tabId)) persistTakenTabs();
}

// A negative result rules out a leftover guard. A positive result includes
// other clients: detach only addresses our extension, and the page cleanup
// only disarms our guard. Neither operation needs to acquire a session.
async function debuggerAttachedTo(tabId: number): Promise<boolean> {
  try {
    const targets = await chrome.debugger.getTargets();
    return targets.some((target) => target.tabId === tabId && target.attached);
  } catch {
    return true;
  }
}

// An extension reload or update keeps only the agents window's tabs as agent
// tabs: a page in any other tab it had may still carry a live guard.
onUntrustedAgentTabsDropped((tabIds) => {
  for (const tabId of tabIds) void disarmBeforeUnloadGuard(tabId);
});

/**
 * Disarm the guard in a frame that just committed, when the tab is a person's
 * (held, taken, or released by the agents) and a debugger session that may
 * still hold a guard script is attached. A no-op where there is no guard.
 * Never throws.
 */
async function disarmCommittedFrameOfPersonTab(tabId: number, frameId: number): Promise<void> {
  try {
    await takenTabsLoaded;
    if (!isHeldTab(tabId) && !takenByPerson.has(tabId)) {
      await hydrateAgentTabRegistry();
      if (!isReleasedAgentTab(tabId)) return;
    }
    // Only a debugger session can have left a guard script behind.
    if (!(await debuggerAttachedTo(tabId))) return;
    const exec = chrome.scripting?.executeScript;
    if (typeof exec !== 'function') return;
    await Promise.race([
      exec({
        target: { tabId, frameIds: [frameId] },
        world: 'MAIN',
        func: disarmBeforeUnloadGuardInPage,
      }).catch(() => []),
      delay(DISARM_TIMEOUT_MS),
    ]);
  } catch {
    /* scripting unavailable */
  }
}

// A guard script whose identifier this worker no longer knows (it restarted,
// or an add timed out after Chrome applied it) would arm every new document of
// a tab a person has: each new document of such a tab is disarmed.
try {
  chrome.webNavigation.onCommitted.addListener((details) => {
    if (typeof details?.tabId !== 'number' || details.tabId < 0) return;
    void disarmCommittedFrameOfPersonTab(
      details.tabId,
      typeof details.frameId === 'number' ? details.frameId : 0,
    );
  });
} catch {
  /* webNavigation unavailable in tests */
}

/**
 * Prepare an agent-owned tab before an explicit navigation or close: probes and
 * clears any beforeunload handlers in all frames (never touches owner tabs) and
 * records whether unsaved input would have triggered a prompt. Never throws.
 */
export async function prepareAgentTabForUnload(tabId: number): Promise<boolean> {
  // A bridge that hands no tabs back may leave this tab to a person: its page
  // keeps its own handlers.
  if (!bridgeHandsTabsBack) return false;
  if (!(await isAgentOwnedTab(tabId))) return false;
  await takenTabsLoaded;
  // A tab a person took keeps its prompts: a navigate there is refused and a
  // close looks again right before closing and keeps the tab open.
  if (takenByPerson.has(tabId)) return false;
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
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (typeof source.tabId === 'number') {
      cancelWatchTimer(source.tabId);
      watching.delete(source.tabId);
      watchedForDialog.delete(source.tabId);
      forgetGuardScript(source.tabId);
      // The person pressed Cancel on Chrome's debugging bar (it stops every
      // session of this extension): the pages a person can see get their own
      // prompts back.
      if (reason === 'canceled_by_user') void takeFromAgentOnCancel(source.tabId);
    }
  });
} catch {
  /* debugger API unavailable in tests */
}

/** Test seam. */
export async function __resetBeforeUnloadStateForTest(): Promise<void> {
  beforeUnloadAccepted.clear();
  takenByPerson.clear();
  for (const script of guardScripts.values()) script.cancelled = true;
  guardScripts.clear();
  for (const timer of watchTimers.values()) clearTimeout(timer);
  watchTimers.clear();
  const ids = [...watching];
  watching.clear();
  watchedForDialog.clear();
  agentTabCalls.clear();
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

/**
 * Forget a dialog that a person answered by hand. Chrome reports that only to an
 * attached session, so when the session is gone the page is asked: one that
 * answers has no dialog open. Call it before refusing a call over a dialog.
 */
export async function recheckDialog(tabId: number): Promise<void> {
  if (dialogs.get(tabId)?.confirmed && !cdpSessionManager.isAttached(tabId)) await pingTab(tabId);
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
    const ping = {
      target: { tabId, frameIds: [0] },
      func: pingInPage,
      // A page that is still loading answers too; the default waits for document_idle.
      injectImmediately: true,
    };
    chrome.scripting.executeScript(ping).then(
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
