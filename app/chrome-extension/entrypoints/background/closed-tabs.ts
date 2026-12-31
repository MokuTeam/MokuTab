/**
 * Tabs in which a person works through /view/turn. For all other code of this
 * extension such a tab does not exist: chrome.* is wrapped once, before any
 * other module runs, so a tool cannot forget to ask, and a capture or a watch
 * that runs already loses the tab at that moment. Only turn.ts uses `real`.
 *
 * Imports nothing: it has to come first.
 */

type AnyFunction = (...args: any[]) => any;
type AnyEvent = { addListener: AnyFunction; removeListener: AnyFunction };

const closed = new Set<number>();
/** How often a tab was closed: a call that began before a turn must not answer after it. */
const closings = new Map<number, number>();
let ready: Promise<unknown> = Promise.resolve();

const AREAS = [
  'tabs',
  'windows',
  'debugger',
  'webNavigation',
  'scripting',
  'history',
  'downloads',
] as const;
type Area = (typeof AREAS)[number];

/** chrome.* as Chrome made it. */
export const real = Object.fromEntries(AREAS.map((area) => [area, chrome[area]])) as Pick<
  typeof chrome,
  Area
>;
const addToChrome = new Map<AnyEvent, AnyFunction>();
const detachListeners = new Map<AnyFunction, AnyFunction>();

/** Listen to an event of Chrome including the closed tabs. */
export function listen(event: unknown, listener: AnyFunction, ...rest: unknown[]): void {
  const own = event as AnyEvent | undefined;
  if (own) (addToChrome.get(own) ?? own.addListener).call(own, listener, ...rest);
}

export function isClosedTab(tabId: unknown): boolean {
  return typeof tabId === 'number' && closed.has(tabId);
}

export function closeTabToAgents(tabId: number): void {
  if (closed.has(tabId)) return;
  closed.add(tabId);
  closings.set(tabId, (closings.get(tabId) ?? 0) + 1);
  // Whoever works on the tab with the debugger sees it go, as if it was shut.
  for (const listener of detachListeners.keys()) {
    try {
      listener({ tabId }, 'target_closed');
    } catch {
      /* its own problem */
    }
  }
}

export function openTabToAgents(tabId: number): void {
  closed.delete(tabId);
}

/** Calls of other code wait for this. */
export function waitWith(work: Promise<unknown>): void {
  ready = work.catch(() => undefined);
}

const gone = (tabId: unknown) => new Error(`No tab with id: ${tabId}.`);

interface Guard {
  /** The tabs that a call names. */
  tabs?: (...args: any[]) => unknown | Promise<unknown>;
  /** What is left of a result. */
  clean?: (result: any, ...args: any[]) => unknown;
  /** The answer for a closed tab, instead of an error. */
  absent?: unknown;
}

function guard(area: string, name: string, rule: Guard): void {
  const api = (chrome as any)[area];
  const own = api?.[name];
  if (typeof own !== 'function') return;
  api[name] = async (...args: any[]) => {
    await ready;
    const ids = [await rule.tabs?.(...args)].flat();
    const before = ids.map((id) => closings.get(id as number));
    const hidden = () =>
      ids.find((id, i) => isClosedTab(id) || closings.get(id as number) !== before[i]);
    const refuse = () => {
      if ('absent' in rule) return rule.absent;
      throw gone(hidden());
    };
    if (hidden() !== undefined) return refuse();
    const result = await own.apply(api, args);
    if (hidden() !== undefined) return refuse();
    return rule.clean ? rule.clean(result, ...args) : result;
  };
}

/**
 * Listeners do not hear of a closed tab. `later` decides where that takes a
 * moment: while a turn is open Chrome tells only then to whom a new tab belongs.
 */
function mute(
  event: AnyEvent | undefined,
  tabs: (...args: any[]) => unknown,
  later?: (...args: any[]) => Promise<boolean> | undefined,
): void {
  if (typeof event?.addListener !== 'function' || addToChrome.has(event)) return;
  const add = event.addListener;
  const remove = event.removeListener;
  addToChrome.set(event, add);
  const wrapped = event === (chrome.debugger?.onDetach as unknown) ? detachListeners : new Map();
  event.addListener = (listener: AnyFunction, ...rest: unknown[]) => {
    if (wrapped.has(listener)) return;
    const heard = (...args: any[]) => ![tabs(...args)].flat().some(isClosedTab);
    const own = (...args: any[]) => {
      const decided = later?.(...args);
      if (decided) {
        void decided.then((yes) => yes && heard(...args) && listener(...args));
        return;
      }
      if (heard(...args)) return listener(...args);
    };
    wrapped.set(listener, own);
    add.call(event, own, ...rest);
  };
  event.removeListener = (listener: AnyFunction) => {
    remove.call(event, wrapped.get(listener) ?? listener);
    wrapped.delete(listener);
  };
}

async function activeTab(windowId?: number): Promise<number | undefined> {
  const where = typeof windowId === 'number' ? { windowId } : { lastFocusedWindow: true };
  return (await real.tabs.query({ active: true, ...where }))[0]?.id;
}

const openTabs = (tabs?: chrome.tabs.Tab[]) => tabs?.filter((tab) => !isClosedTab(tab.id));
const openWindow = <T extends chrome.windows.Window>(win: T): T =>
  win?.tabs ? { ...win, tabs: openTabs(win.tabs) } : win;

/** `withoutTurnPages` leaves out what has an address of a turn. */
export function installClosedTabs(
  withoutTurnPages: <T extends object>(items: T[]) => Promise<T[]>,
): void {
  for (const area of AREAS) if (chrome[area]) (real as any)[area] = { ...chrome[area] };

  const first = (id: unknown) => (typeof id === 'number' || Array.isArray(id) ? id : activeTab());
  for (const name of Object.keys(chrome.tabs ?? {})) {
    if (['query', 'create', 'getCurrent', 'captureVisibleTab', 'group', 'connect'].includes(name))
      continue;
    guard('tabs', name, { tabs: first });
  }
  guard('tabs', 'query', { clean: openTabs });
  guard('tabs', 'group', { tabs: (options) => options?.tabIds });
  guard('tabs', 'captureVisibleTab', { tabs: activeTab });
  guard('windows', 'create', { tabs: (options) => options?.tabId });
  // An agents window that looks empty to its keeper can hold the tab of a turn.
  guard('windows', 'remove', {
    tabs: async (windowId) => (await real.tabs.query({ windowId })).map((tab) => tab.id),
  });
  for (const name of ['get', 'getCurrent', 'getLastFocused'])
    guard('windows', name, { clean: openWindow });
  guard('windows', 'getAll', {
    clean: (windows: chrome.windows.Window[]) =>
      windows.map(openWindow).filter((win) => !win.tabs || win.tabs.length > 0),
  });
  for (const area of ['scripting', 'userScripts'])
    for (const name of ['executeScript', 'execute', 'insertCSS', 'removeCSS'])
      guard(area, name, { tabs: (injection) => injection?.target?.tabId });
  for (const name of ['attach', 'detach', 'sendCommand'])
    guard('debugger', name, { tabs: (target) => target?.tabId });
  // A frame of another site is a target without a tab id.
  guard('debugger', 'getTargets', {
    clean: (targets: chrome.debugger.TargetInfo[]) =>
      closed.size
        ? targets.filter(({ tabId }) => tabId !== undefined && !isClosedTab(tabId))
        : targets,
  });
  for (const name of ['getFrame', 'getAllFrames'])
    guard('webNavigation', name, { tabs: (details) => details?.tabId, absent: null });
  guard('history', 'search', { clean: withoutTurnPages });
  guard('downloads', 'search', { clean: withoutTurnPages });
  guard('history', 'getVisits', {
    clean: async (visits, { url }) => ((await withoutTurnPages([{ url }])).length ? visits : []),
  });

  const tabEvents = chrome.tabs as any;
  const aMoment = () => new Promise((resolve) => setTimeout(resolve, 100));
  mute(
    tabEvents?.onCreated,
    (tab) => tab?.id,
    () => (closed.size ? aMoment().then(() => true) : undefined),
  );
  mute(
    chrome.downloads?.onCreated,
    () => undefined,
    async (item) => {
      if (closed.size) await aMoment();
      return (await withoutTurnPages([item])).length > 0;
    },
  );
  for (const name of ['onUpdated', 'onMoved', 'onAttached', 'onDetached'])
    mute(tabEvents?.[name], (tabId) => tabId);
  mute(tabEvents?.onActivated, (info) => info?.tabId);
  mute(tabEvents?.onHighlighted, (info) => info?.tabIds);
  mute(tabEvents?.onReplaced, (added, removed) => [added, removed]);
  mute(chrome.debugger?.onEvent, (source) => source?.tabId);
  mute(chrome.debugger?.onDetach, (source) => source?.tabId);
  for (const area of ['webNavigation', 'webRequest'])
    for (const [name, event] of Object.entries((chrome as any)[area] ?? {}))
      if (name.startsWith('on'))
        mute(event as AnyEvent, (details) => [details?.tabId, details?.sourceTabId]);
  mute(chrome.runtime?.onMessage, (_message, sender) => sender?.tab?.id);
  mute(chrome.runtime?.onConnect, (port) => port?.sender?.tab?.id);
}

export function __resetClosedTabsForTest(): void {
  closed.clear();
  closings.clear();
  ready = Promise.resolve();
}
