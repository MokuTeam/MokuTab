/**
 * Owner tab sets (chrome_owner_tabs): named tabs prepared for the human owner.
 *
 * They belong to no MCP session: the bridge never tracks, leases or closes
 * them, so tab hygiene and session close leave them alone. Only close(set), or
 * the user, closes them. The registry lives in chrome.storage.local of this
 * profile, so sets survive bridge restarts, agent restarts and extension
 * reloads, but every set is forgotten when the browser starts (tab ids start
 * over, so nothing is re-attached). A tab that no longer exists drops out of
 * its set, and an empty set disappears.
 *
 * Each tab in a set shows a banner (set name and note, plain text, in a shadow
 * root, with a Done button) and optionally an outline on elements matching a
 * CSS selector. Both are injected with chrome.scripting in the isolated world,
 * so a page's CSP does not matter, and again after the tab reloads.
 */

import { groupAgentTabs } from './agent-tabs';
import { heldByPersonErrorPayload, isHeldTab } from './held-tabs';

export const OWNER_TABS_KEY = 'ownerTabSets';
/** The one window that owner sets share unless they are opened with new_window. */
export const OWNER_REVIEW_WINDOW_KEY = 'ownerReviewWindow';
export const MAX_SET_NAME_CHARS = 40;
export const MAX_TABS_PER_CALL = 20;
export const MAX_NOTE_CHARS = 500;
export const MAX_HIGHLIGHT_ELEMENTS = 20;
/** Sent by the injected banner when the owner presses Done. */
export const OWNER_TAB_DONE_MESSAGE = 'mokutab_owner_tab_done';

const LOAD_WAIT_MS = 8_000;

export interface OwnerTabEntry {
  url: string;
  note?: string;
  highlight?: string;
  done?: boolean;
}

export interface OwnerSet {
  windowId: number | null;
  /** Opened with new_window: the set keeps a window of its own and gather leaves it there. */
  ownWindow?: boolean;
  tabs: Record<string, OwnerTabEntry>;
}

type Registry = Record<string, OwnerSet>;

export interface OwnerTabInput {
  url?: unknown;
  note?: unknown;
  highlight?: unknown;
}

// ---------------------------------------------------------------------------
// Registry: every read-modify-write runs one at a time
// ---------------------------------------------------------------------------

let queue: Promise<unknown> = Promise.resolve();

function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * A registry without a prototype: a set is named by whatever the agent passes,
 * and `__proto__`, `constructor` or `toString` must be ordinary names, not
 * Object.prototype members (writing a set's fields there would put `windowId`
 * on every object of the worker).
 */
function newRegistry(): Registry {
  return Object.create(null) as Registry;
}

/** The set stored under `name`, or undefined: own keys only. */
function getSet(registry: Registry, name: string): OwnerSet | undefined {
  return Object.hasOwn(registry, name) ? registry[name] : undefined;
}

async function readRegistry(): Promise<Registry> {
  const registry = newRegistry();
  try {
    const stored = await chrome.storage.local.get(OWNER_TABS_KEY);
    const value = stored?.[OWNER_TABS_KEY];
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) registry[key] = (value as Registry)[key];
    }
  } catch {
    // An unreadable registry is an empty one.
  }
  return registry;
}

async function writeRegistry(registry: Registry): Promise<void> {
  await chrome.storage.local.set({ [OWNER_TABS_KEY]: registry });
}

function findSetOfTab(registry: Registry, tabId: number): string | null {
  for (const [name, set] of Object.entries(registry)) {
    if (String(tabId) in set.tabs) return name;
  }
  return null;
}

async function tabOrNull(tabId: number): Promise<chrome.tabs.Tab | null> {
  try {
    return (await chrome.tabs.get(tabId)) ?? null;
  } catch {
    return null;
  }
}

/** Drop tabs that no longer exist, and sets left without tabs. Returns whether anything changed. */
async function prune(registry: Registry): Promise<boolean> {
  let changed = false;
  for (const [name, set] of Object.entries(registry)) {
    for (const key of Object.keys(set.tabs)) {
      if ((await tabOrNull(Number(key))) === null) {
        delete set.tabs[key];
        changed = true;
      }
    }
    if (Object.keys(set.tabs).length === 0) {
      delete registry[name];
      changed = true;
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Banner and highlight
// ---------------------------------------------------------------------------

export interface BannerArgs {
  set: string;
  note: string;
  highlight: string;
  maxElements: number;
  doneLabel: string;
  hideLabel: string;
  showLabel: string;
  doneMessage: string;
}

/**
 * Runs in the page (isolated world). Plain JavaScript on purpose: the function
 * is serialized by chrome.scripting, so no async/await, no closures, no imports.
 * Styles go through the CSSOM (element.style), which a page CSP does not block.
 * Text goes in with textContent, never as HTML.
 */
export function bannerInPage(args: BannerArgs): boolean {
  const HOST_ID = '__mokutab_owner_banner';
  const MARK = 'data-mokutab-owner-hl';

  function clearHighlights() {
    const marked = document.querySelectorAll('[' + MARK + ']');
    for (let i = 0; i < marked.length; i++) {
      const el = marked[i] as HTMLElement;
      el.style.removeProperty('outline');
      el.style.removeProperty('outline-offset');
      el.removeAttribute(MARK);
    }
  }
  function css(el: HTMLElement, props: Record<string, string>) {
    for (const key in props) el.style.setProperty(key, props[key], 'important');
  }

  const old = document.getElementById(HOST_ID);
  if (old) old.remove();
  clearHighlights();

  if (args.highlight) {
    try {
      const found = document.querySelectorAll(args.highlight);
      for (let j = 0; j < found.length && j < args.maxElements; j++) {
        const target = found[j] as HTMLElement;
        css(target, { outline: '3px solid #f59e0b', 'outline-offset': '2px' });
        target.setAttribute(MARK, '1');
      }
    } catch (e) {
      // An invalid selector highlights nothing; the banner still shows.
    }
  }

  const host = document.createElement('div');
  host.id = HOST_ID;
  css(host, {
    position: 'fixed',
    top: '0',
    left: '0',
    right: '0',
    'z-index': '2147483647',
    margin: '0',
    padding: '0',
    border: '0',
    'pointer-events': 'none',
  });
  const root = host.attachShadow({ mode: 'closed' });

  const bar = document.createElement('div');
  css(bar, {
    display: 'flex',
    'align-items': 'center',
    gap: '8px',
    padding: '4px 10px',
    background: '#1f2937',
    color: '#f9fafb',
    font: '13px/1.4 system-ui, sans-serif',
    'box-shadow': '0 1px 4px rgba(0,0,0,0.35)',
    'pointer-events': 'auto',
    'box-sizing': 'border-box',
  });

  const title = document.createElement('strong');
  title.textContent = args.set;
  const text = document.createElement('span');
  text.textContent = args.note;
  css(text, { flex: '1', 'min-width': '0', overflow: 'hidden', 'text-overflow': 'ellipsis' });

  function button(label: string): HTMLButtonElement {
    const b = document.createElement('button');
    b.textContent = label;
    b.type = 'button';
    css(b, {
      all: 'unset',
      cursor: 'pointer',
      padding: '2px 8px',
      border: '1px solid #9ca3af',
      'border-radius': '4px',
      font: '12px system-ui, sans-serif',
      color: '#f9fafb',
    });
    return b;
  }
  const hide = button(args.hideLabel);
  const done = button(args.doneLabel);

  let collapsed = false;
  hide.addEventListener('click', function () {
    collapsed = !collapsed;
    text.style.setProperty('display', collapsed ? 'none' : 'block', 'important');
    title.style.setProperty('display', collapsed ? 'none' : 'inline', 'important');
    hide.textContent = collapsed ? args.showLabel : args.hideLabel;
    css(host, { right: collapsed ? 'auto' : '0' });
  });
  done.addEventListener('click', function () {
    host.remove();
    clearHighlights();
    try {
      chrome.runtime.sendMessage({ type: args.doneMessage });
    } catch (e) {
      // The extension was reloaded: the banner is gone either way.
    }
  });

  bar.appendChild(title);
  bar.appendChild(text);
  bar.appendChild(hide);
  bar.appendChild(done);
  root.appendChild(bar);
  document.documentElement.appendChild(host);
  return true;
}

function label(key: string, fallback: string): string {
  try {
    return chrome.i18n?.getMessage?.(key) || fallback;
  } catch {
    return fallback;
  }
}

/** Show (or refresh) a tab's banner and highlight. False where injection is impossible. */
async function showBanner(tabId: number, name: string, entry: OwnerTabEntry): Promise<boolean> {
  try {
    const [injected] = await chrome.scripting.executeScript({
      target: { tabId },
      func: bannerInPage,
      args: [
        {
          set: name,
          note: entry.note ?? '',
          highlight: entry.highlight ?? '',
          maxElements: MAX_HIGHLIGHT_ELEMENTS,
          doneLabel: label('ownerTabDone', 'Done'),
          hideLabel: label('ownerTabHide', 'Hide'),
          showLabel: label('ownerTabShow', 'Show'),
          doneMessage: OWNER_TAB_DONE_MESSAGE,
        },
      ],
    });
    return injected?.result === true;
  } catch {
    // chrome://, the Web Store, a closed tab: the tab stays, without a banner.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------

function setName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length < 1 || name.length > MAX_SET_NAME_CHARS) {
    throw new Error(`set must be 1 to ${MAX_SET_NAME_CHARS} characters.`);
  }
  return name;
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string.`);
  return value.slice(0, MAX_NOTE_CHARS);
}

function tabInputs(value: unknown): Array<{ url: string; note?: string; highlight?: string }> {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error('tabs must be a non-empty array.');
  if (value.length > MAX_TABS_PER_CALL) {
    throw new Error(`At most ${MAX_TABS_PER_CALL} tabs per call (got ${value.length}).`);
  }
  return value.map((item: OwnerTabInput, index) => {
    const url = typeof item?.url === 'string' ? item.url.trim() : '';
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.protocol === 'javascript:' || parsed.protocol === 'data:') {
      throw new Error(`tabs[${index}].url must be a full URL (not javascript: or data:).`);
    }
    return {
      url,
      note: optionalText(item.note, `tabs[${index}].note`),
      highlight: optionalText(item.highlight, `tabs[${index}].highlight`),
    };
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export interface OpenedOwnerTab {
  tab_id: number;
  url: string;
  banner: boolean;
}

function waitForLoad(tabId: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, LOAD_WAIT_MS);
    function finish() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }
    function onUpdated(id: number, change: { status?: string }) {
      if (id === tabId && change.status === 'complete') finish();
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    void tabOrNull(tabId).then((tab) => {
      if (!tab || tab.status === 'complete') finish();
    });
  });
}

// ---------------------------------------------------------------------------
// The review window: every owner set shares it, so the owner gets one window
// with a tab group per set instead of a window per set.
// ---------------------------------------------------------------------------

/** The review window's id while it is still open as a normal window, else null. */
async function liveReviewWindow(): Promise<number | null> {
  try {
    const stored = await chrome.storage.local.get(OWNER_REVIEW_WINDOW_KEY);
    const windowId = stored?.[OWNER_REVIEW_WINDOW_KEY];
    if (typeof windowId !== 'number') return null;
    const window = await chrome.windows.get(windowId);
    return window?.type === undefined || window.type === 'normal' ? windowId : null;
  } catch {
    return null; // The window is gone.
  }
}

async function rememberReviewWindow(windowId: number): Promise<void> {
  await chrome.storage.local.set({ [OWNER_REVIEW_WINDOW_KEY]: windowId });
}

async function forgetReviewWindow(): Promise<void> {
  await chrome.storage.local.set({ [OWNER_REVIEW_WINDOW_KEY]: null });
}

async function liveWindowOrNull(windowId: number | null): Promise<number | null> {
  if (windowId === null) return null;
  try {
    await chrome.windows.get(windowId);
    return windowId;
  } catch {
    return null;
  }
}

/** open and add: put tabs into the set's window, in a group titled with the set. */
export async function openOwnerTabs(
  args: { set?: unknown; tabs?: unknown; focus?: unknown; new_window?: unknown },
  mode: 'open' | 'add' = 'open',
): Promise<{ set: string; window_id: number; tabs: OpenedOwnerTab[] }> {
  const name = setName(args?.set);
  const inputs = tabInputs(args?.tabs);
  const focus = args?.focus === true;
  const newWindow = args?.new_window === true;

  // The registry lock is held while tabs are created, not while they load.
  const opened = await exclusive(async () => {
    const registry = await readRegistry();
    if (await prune(registry)) await writeRegistry(registry);
    if (mode === 'add' && !getSet(registry, name)) {
      throw new Error(`Unknown set "${name}": use action open to create it.`);
    }
    const set: OwnerSet = getSet(registry, name) ?? { windowId: null, tabs: {} };

    // A set that is open stays in its window. A new set (or one whose window is gone)
    // goes to the review window, or opens it; with new_window it gets a window of its own.
    let windowId = await liveWindowOrNull(set.windowId);
    const sharesReviewWindow = !newWindow && !(windowId !== null && set.ownWindow);
    if (windowId === null && sharesReviewWindow) windowId = await liveReviewWindow();

    const created: Array<{ tabId: number; input: (typeof inputs)[number] }> = [];
    let failure: Error | null = null;
    try {
      let rest = inputs;
      if (windowId === null) {
        const win = await chrome.windows.create({ url: inputs[0].url, focused: focus });
        const first = win?.tabs?.[0];
        if (!win || typeof win.id !== 'number' || typeof first?.id !== 'number') {
          throw new Error('Chrome did not return the new window and its tab.');
        }
        windowId = win.id;
        if (sharesReviewWindow) await rememberReviewWindow(win.id);
        created.push({ tabId: first.id, input: inputs[0] });
        rest = inputs.slice(1);
      } else if (focus) {
        await chrome.windows.update(windowId, { focused: true });
      }
      for (const input of rest) {
        const tab = await chrome.tabs.create({ windowId, url: input.url, active: false });
        if (typeof tab.id !== 'number') throw new Error('Chrome did not return the new tab.');
        created.push({ tabId: tab.id, input });
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }

    // Whatever was opened is registered, even after a failure, so close can reach it.
    if (created.length > 0 && windowId !== null) {
      if (set.windowId !== windowId) {
        if (sharesReviewWindow) delete set.ownWindow;
        else set.ownWindow = true;
      }
      set.windowId = windowId;
      for (const { tabId, input } of created) {
        set.tabs[String(tabId)] = {
          url: input.url,
          ...(input.note ? { note: input.note } : {}),
          ...(input.highlight ? { highlight: input.highlight } : {}),
        };
      }
      registry[name] = set;
      await writeRegistry(registry);
    }
    if (failure) {
      const opened =
        created.length > 0 ? ` ${created.length} tab(s) were opened and are in set "${name}".` : '';
      throw new Error(`${failure.message}${opened}`);
    }

    try {
      await groupAgentTabs({ tabIds: created.map((c) => c.tabId), title: name });
    } catch {
      // Without the tabGroups permission the tabs stay ungrouped.
    }
    return { windowId: windowId as number, created, set };
  });

  const tabs = await Promise.all(
    opened.created.map(async ({ tabId, input }): Promise<OpenedOwnerTab> => {
      await waitForLoad(tabId);
      const banner = await showBanner(tabId, name, opened.set.tabs[String(tabId)]);
      return { tab_id: tabId, url: input.url, banner };
    }),
  );
  return { set: name, window_id: opened.windowId, tabs };
}

/**
 * gather: move the open sets into the review window. A set moves only when its window
 * holds nothing but owner tabs, so none of the owner's own tabs is moved and the emptied
 * window closes by itself; a set opened with new_window stays where it is.
 */
export async function gatherOwnerSets(): Promise<{
  window_id: number | null;
  moved: Array<{ set: string; tabs: number }>;
  kept: Array<{ set: string; reason: string }>;
}> {
  return exclusive(async () => {
    const registry = await readRegistry();
    await prune(registry);
    const ownerTabIds = new Set(Object.values(registry).flatMap((set) => Object.keys(set.tabs)));
    let reviewWindow = await liveReviewWindow();
    const moved: Array<{ set: string; tabs: number }> = [];
    const kept: Array<{ set: string; reason: string }> = [];
    for (const [name, set] of Object.entries(registry)) {
      const setWindow = await liveWindowOrNull(set.windowId);
      if (setWindow === null || setWindow === reviewWindow) continue;
      if (set.ownWindow) {
        kept.push({ set: name, reason: 'opened with new_window' });
        continue;
      }
      const windowTabs = await chrome.tabs.query({ windowId: setWindow });
      const otherTabs = windowTabs.filter((tab) => !ownerTabIds.has(String(tab.id)));
      if (otherTabs.length > 0) {
        kept.push({
          set: name,
          reason: `its window also holds ${otherTabs.length} tab(s) that are not owner tabs`,
        });
        continue;
      }
      if (reviewWindow === null) {
        // No review window yet: this set's window becomes it.
        reviewWindow = setWindow;
        await rememberReviewWindow(setWindow);
        continue;
      }
      const setTabIds = windowTabs
        .map((tab) => tab.id)
        .filter(
          (tabId): tabId is number =>
            typeof tabId === 'number' && Object.hasOwn(set.tabs, String(tabId)),
        );
      try {
        await chrome.tabs.move(setTabIds, { windowId: reviewWindow, index: -1 });
      } catch (error) {
        kept.push({ set: name, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      set.windowId = reviewWindow;
      try {
        await groupAgentTabs({ tabIds: setTabIds, title: name });
      } catch {
        // Without the tabGroups permission the tabs stay ungrouped.
      }
      moved.push({ set: name, tabs: setTabIds.length });
    }
    await writeRegistry(registry);
    return { window_id: reviewWindow, moved, kept };
  });
}

/** note: change a tab's banner and highlight. A given empty string clears that field. */
export async function noteOwnerTab(args: {
  set?: unknown;
  tab_id?: unknown;
  note?: unknown;
  highlight?: unknown;
}): Promise<{ set: string; tab_id: number; banner: boolean }> {
  const name = setName(args?.set);
  const tabId = args?.tab_id;
  if (typeof tabId !== 'number' || !Number.isInteger(tabId)) {
    throw new Error('tab_id must be a tab id of the set.');
  }
  const note = optionalText(args?.note, 'note');
  const highlight = optionalText(args?.highlight, 'highlight');
  return exclusive(async () => {
    if (isHeldTab(tabId)) {
      throw new Error(JSON.stringify(heldByPersonErrorPayload()));
    }
    const registry = await readRegistry();
    const entry = getSet(registry, name)?.tabs[String(tabId)];
    if (!entry) throw new Error(`Tab ${tabId} is not in set "${name}".`);
    if (note !== undefined) {
      if (note === '') delete entry.note;
      else entry.note = note;
    }
    if (highlight !== undefined) {
      if (highlight === '') delete entry.highlight;
      else entry.highlight = highlight;
    }
    // A changed banner is news to the owner: it shows again.
    delete entry.done;
    await writeRegistry(registry);
    return { set: name, tab_id: tabId, banner: await showBanner(tabId, name, entry) };
  });
}

export interface ListedOwnerTab {
  tab_id: number;
  url: string;
  title?: string;
  note?: string;
  highlight?: string;
  done: boolean;
}

export async function listOwnerTabs(args: {
  set?: unknown;
}): Promise<{ sets: Array<{ set: string; window_id: number | null; tabs: ListedOwnerTab[] }> }> {
  const only = args?.set === undefined ? null : setName(args.set);
  return exclusive(async () => {
    const registry = await readRegistry();
    if (await prune(registry)) await writeRegistry(registry);
    const sets: Array<{ set: string; window_id: number | null; tabs: ListedOwnerTab[] }> = [];
    for (const [name, set] of Object.entries(registry)) {
      if (only !== null && name !== only) continue;
      const tabs: ListedOwnerTab[] = [];
      for (const [key, entry] of Object.entries(set.tabs)) {
        const live = await tabOrNull(Number(key));
        tabs.push({
          tab_id: Number(key),
          url: live?.url || live?.pendingUrl || entry.url,
          ...(live?.title ? { title: live.title } : {}),
          ...(entry.note ? { note: entry.note } : {}),
          ...(entry.highlight ? { highlight: entry.highlight } : {}),
          done: entry.done === true,
        });
      }
      sets.push({ set: name, window_id: set.windowId, tabs });
    }
    return { sets };
  });
}

/** Return numeric tab ids currently stored under an owner tab set (read-only). */
export async function getOwnerSetTabIds(rawSet: unknown): Promise<number[]> {
  if (typeof rawSet !== 'string' || rawSet.trim().length === 0) return [];
  const name = rawSet.trim();
  const registry = await readRegistry();
  const set = getSet(registry, name);
  if (!set) return [];
  return Object.keys(set.tabs)
    .map((k) => Number(k))
    .filter((id) => Number.isInteger(id) && id >= 0);
}

/** close: close the tabs still in the set, and forget the set. */
export async function closeOwnerSet(args: {
  set?: unknown;
}): Promise<{ set: string; closed: number[] }> {
  const name = setName(args?.set);
  return exclusive(async () => {
    const registry = await readRegistry();
    const set = getSet(registry, name);
    if (!set) return { set: name, closed: [] };
    if (Object.keys(set.tabs).some((key) => isHeldTab(Number(key)))) {
      throw new Error(JSON.stringify(heldByPersonErrorPayload()));
    }
    const closed: number[] = [];
    for (const key of Object.keys(set.tabs)) {
      const tabId = Number(key);
      // Only a tab still in the set: one the user closed is already gone.
      if ((await tabOrNull(tabId)) === null) continue;
      try {
        await chrome.tabs.remove(tabId);
        closed.push(tabId);
      } catch {
        // Gone in the meantime.
      }
    }
    delete registry[name];
    await writeRegistry(registry);
    return { set: name, closed };
  });
}

// ---------------------------------------------------------------------------
// Listeners (registered once, when the service worker starts)
// ---------------------------------------------------------------------------

async function onTabLoaded(tabId: number): Promise<void> {
  // Behind any pending registry change, such as the clean-up at browser start.
  const found = await exclusive(async () => {
    const registry = await readRegistry();
    const name = findSetOfTab(registry, tabId);
    if (name === null) return null;
    const entry = registry[name].tabs[String(tabId)];
    return entry.done ? null : { name, entry };
  });
  if (found) await showBanner(tabId, found.name, found.entry);
}

/** Tab ids start over with the browser: a stored id could now name one of the user's tabs. */
function onBrowserStart(): Promise<void> {
  // Window ids start over too, so the review window is forgotten with the sets.
  return exclusive(async () => {
    await writeRegistry({});
    await forgetReviewWindow();
  });
}

function onTabRemoved(tabId: number): Promise<void> {
  return exclusive(async () => {
    const registry = await readRegistry();
    const name = findSetOfTab(registry, tabId);
    if (name === null) return;
    delete registry[name].tabs[String(tabId)];
    if (Object.keys(registry[name].tabs).length === 0) delete registry[name];
    await writeRegistry(registry);
  });
}

function onDone(tabId: number): Promise<void> {
  return exclusive(async () => {
    const registry = await readRegistry();
    const name = findSetOfTab(registry, tabId);
    if (name === null) return;
    registry[name].tabs[String(tabId)].done = true;
    await writeRegistry(registry);
  });
}

export function installOwnerTabListeners(): void {
  chrome.runtime.onStartup?.addListener(() => {
    void onBrowserStart();
  });
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.status === 'complete') void onTabLoaded(tabId);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    void onTabRemoved(tabId);
  });
  chrome.runtime.onMessage.addListener((message, sender) => {
    // Only this extension's own banner: a page cannot send this message.
    if (message?.type !== OWNER_TAB_DONE_MESSAGE) return;
    if (sender?.id !== chrome.runtime.id || typeof sender.tab?.id !== 'number') return;
    void onDone(sender.tab.id);
  });
}
