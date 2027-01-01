/**
 * /view/turn: a person works in one tab from another screen. Whoever asked the
 * bridge gets Chrome's debugger for that tab and its pop-ups, from the list
 * below; for everything else the tab does not exist meanwhile (closed-tabs.ts).
 * The end never depends on the other side: a lost connection, a reload and a
 * dead worker all put the browser back.
 */
import { keepAgentsWindow, layOutAgentTab, openAgentTab } from './agent-tabs';
import {
  closeTabToAgents,
  isClosedTab,
  listen,
  openTabToAgents,
  real,
  waitWith,
} from './closed-tabs';
import { acquireKeepalive } from './keepalive-manager';
import { findTurnPages, forgetTurnPages, hideFromHistory, KEY as PAGES_KEY } from './turn-history';

const KEY = 'turnTabs';
const WORLD = 'mokutab-turn';
const OPEN_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 3_000;
const LEAVING = 'data-mokutab-leaving';
/**
 * "Leave this page?" at the end would unfold the agents window on the person's
 * screen. Listeners of this event run in their order, so this one is there first.
 */
const LEAVE_QUIETLY = `addEventListener('beforeunload', (event) => {
  if (document.documentElement?.hasAttribute('${LEAVING}')) event.stopImmediatePropagation();
}, true)`;

const COMMANDS = new RegExp(
  '^(Input\\.(dispatch(Touch|Mouse|Key)Event|insertText)' +
    '|Emulation\\.\\w+' +
    '|Page\\.(enable|navigate|reload|stopLoading|getFrameTree|getLayoutMetrics' +
    '|getNavigationHistory|navigateToHistoryEntry|captureScreenshot|startScreencast' +
    '|stopScreencast|screencastFrameAck|handleJavaScriptDialog|setInterceptFileChooserDialog)' +
    '|Fetch\\.(enable|continueRequest|continueWithAuth|failRequest))$',
);
const EVENTS = /^(Page|Input|Fetch|Inspector)\./;
/** What the debugger loses with its session. */
const LASTING =
  /^(Emulation\.set\w+|Page\.(startScreencast|setInterceptFileChooserDialog)|Fetch\.enable)$/;
/** The answer to a command that was made for another page than the one there now. */
const PAGE_CHANGED = 'page_changed';

type Target = { tabId: number; sessionId?: string };
type Params = Record<string, any>;

/** The document in a tab, as Chrome last told. */
interface Page {
  frame: string;
  loader: string;
  /** Loaders of the documents on their way, the oldest first. */
  coming: string[];
  lasting: Map<string, Params>;
  /** The last press or release, until Chrome has answered it. */
  pressed?: Promise<unknown>;
  /** The debugger is coming back. Commands wait for it. */
  back?: Promise<void>;
}

interface Turn {
  id: string;
  main: number;
  /** Opened for this turn: closed at the end, whatever happens. */
  fresh: boolean;
  tabs: Set<number>;
  pages: Map<number, Page>;
  release: (() => void)[];
  ended?: Promise<void>;
}

const turns = new Map<string, Turn>();
const opening = new Map<string, Promise<unknown>>();
/** Tabs of an ended turn that Chrome did not close. They stay closed to agents. */
const stuck = new Set<number>();
let say: (turn: string, message: object) => void = () => {};
let recovered: Promise<unknown> = Promise.resolve();

const turnOf = (tabId: unknown) =>
  [...turns.values()].find(({ tabs }) => tabs.has(tabId as number));

function send(target: Target, method: string, params: Params = {}): Promise<any> {
  return real.debugger.sendCommand(target as chrome.debugger.Debuggee, method, params);
}

function within(work: Promise<unknown>, ms = CLOSE_TIMEOUT_MS): Promise<unknown> {
  return Promise.race([
    work.catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, ms)),
  ]);
}

/** Attach and prepare, or fail: Chrome can leave a command without an answer. */
function takeOver(turn: Turn, tabId: number): Promise<string> {
  const page = turn.pages.get(tabId) ?? { frame: '', loader: '', coming: [], lasting: new Map() };
  Object.assign(page, { loader: '', coming: [] });
  turn.pages.set(tabId, page);
  const work = async () => {
    await attach(tabId);
    await prepare({ tabId }, turn.fresh);
    const { id, loaderId, url } = (await send({ tabId }, 'Page.getFrameTree')).frameTree.frame;
    // What an event has told meanwhile is newer.
    page.frame ||= id;
    page.loader ||= loaderId;
    return url as string;
  };
  return new Promise((resolve, reject) => {
    const late = () => reject(new Error('Chrome does not answer in this tab.'));
    const timer = setTimeout(late, OPEN_TIMEOUT_MS);
    void work()
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

/** What a new worker has to put back. */
async function remember(): Promise<void> {
  const left = [...turns.values()].flatMap(({ tabs, main, fresh }) =>
    [...tabs].map((id) => ({ id, keep: id === main && !fresh })),
  );
  for (const id of stuck) left.push({ id, keep: false });
  await chrome.storage.local.set({ [KEY]: left });
}

async function attach(tabId: number): Promise<void> {
  try {
    await real.debugger.attach({ tabId }, '1.3');
  } catch (error) {
    if (!/already attached/i.test(String(error))) throw error;
    // Our own session, of a tool or of a worker before this one.
    await real.debugger.detach({ tabId });
    await real.debugger.attach({ tabId }, '1.3');
  }
}

/** Before the first script of a page where Chrome allows it: a frame of another site waits. */
async function prepare(target: Target, fresh: boolean): Promise<void> {
  const steps: [string, Params?][] = [
    // First: Chrome's window for a passkey is not in the picture and takes every touch.
    ['WebAuthn.enable', { enableUI: false }],
    ['Page.enable'],
    // A hidden tab gives no picture, answers no touch and keeps the size of the turn without this.
    ['Emulation.setFocusEmulationEnabled', { enabled: true }],
    [
      'Page.addScriptToEvaluateOnNewDocument',
      { source: LEAVE_QUIETLY, worldName: WORLD, runImmediately: true },
    ],
    ['Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }],
  ];
  if (fresh) {
    steps.push(
      ['Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }],
      ['Network.setBypassServiceWorker', { bypass: true }],
      ['Network.setCacheDisabled', { cacheDisabled: true }],
    );
  }
  steps.push(['Runtime.runIfWaitingForDebugger']);
  for (const [method, params] of steps) {
    const sent = send(target, method, params);
    // A frame shares some of this with its tab and refuses it then.
    await (target.sessionId ? sent.catch(() => undefined) : sent);
  }
}

/** A dialog that is still open would hold everything up. */
function dismiss(tabId: number): Promise<unknown> {
  return within(send({ tabId }, 'Page.handleJavaScriptDialog', { accept: false }), 500);
}

/** Close a tab without asking its page. True when it is gone. */
async function remove(tabId: number): Promise<boolean> {
  await dismiss(tabId);
  await within(
    real.scripting.executeScript({
      target: { tabId, allFrames: true },
      injectImmediately: true,
      func: (name: string) => document.documentElement?.setAttribute(name, ''),
      args: [LEAVING],
    }),
    1_000,
  );
  await within(real.tabs.remove(tabId));
  const open = await real.tabs.query({});
  if (open.some(({ id }) => id === tabId)) {
    stuck.add(tabId);
    return false;
  }
  stuck.delete(tabId);
  openTabToAgents(tabId);
  return true;
}

/** An agent goes on in its tab, with the page as it is but without what the page said meanwhile. */
async function giveBack(tabId: number): Promise<void> {
  await dismiss(tabId);
  await within(
    (async () => {
      // Chrome repeats these to the next debugger.
      await send({ tabId }, 'Runtime.discardConsoleEntries');
      await send({ tabId }, 'Log.clear');
    })(),
  );
  // Size, touch, focus and the screencast go back with the debugger.
  await within(real.debugger.detach({ tabId }));
  openTabToAgents(tabId);
}

function end(turn: Turn, reason: string): Promise<void> {
  turn.ended ??= (async () => {
    // A debugger that is coming back would stay in a tab that is given back.
    await within(Promise.all([...turn.pages.values()].map(({ back }) => back)));
    for (const id of turn.tabs) if (turn.fresh || id !== turn.main) await remove(id);
    if (!turn.fresh) await giveBack(turn.main);
    turns.delete(turn.id);
    await remember().catch(() => undefined);
    for (const release of turn.release) release();
    say(turn.id, { ended: reason });
  })();
  return turn.ended;
}

async function open(id: string, tabId?: number): Promise<{ tab: number }> {
  if (turns.has(id)) throw new Error('This turn is open already.');
  await recovered;
  listenToChrome();
  const fresh = tabId === undefined;
  const tab = fresh ? (await openAgentTab({ url: 'about:blank' })).tabId : tabId;
  if (isClosedTab(tab)) throw new Error('Another turn is open in this tab.');
  if (!fresh) {
    const { url = '' } = await real.tabs.get(tab);
    if (!/^https?:/.test(url)) throw new Error('This tab shows no web page.');
    // The history takes over a title that this page gets later.
    await hideFromHistory(url);
  }
  await layOutAgentTab(tab);
  closeTabToAgents(tab);
  const release = [acquireKeepalive('turn'), keepAgentsWindow()];
  const turn: Turn = { id, main: tab, fresh, tabs: new Set([tab]), pages: new Map(), release };
  turns.set(id, turn);
  try {
    await remember();
    await takeOver(turn, tab);
    if (turn.ended) throw new Error('This turn has ended.');
  } catch (error) {
    await end(turn, 'failed');
    await within(real.debugger.detach({ tabId: tab }));
    throw error;
  }
  return { tab };
}

export function openTurn(payload: { turn: string; tabId?: number }): Promise<{ tab: number }> {
  const work = open(payload.turn, payload.tabId);
  opening.set(payload.turn, work);
  return work.finally(() => opening.delete(payload.turn));
}

export async function closeTurn(id: string): Promise<void> {
  await opening.get(id)?.catch(() => undefined);
  const turn = turns.get(id);
  if (turn) await end(turn, 'closed');
  else say(id, { ended: 'closed' });
}

/** The bridge is gone, or this extension is about to reload. */
export async function closeAllTurns(): Promise<void> {
  await Promise.all([...opening.keys(), ...turns.keys()].map(closeTurn));
}

function requirePage(turn: Turn, tab: number, loader?: unknown): void {
  const page = turn.pages.get(tab);
  if (loader === undefined || (page && !page.coming.length && page.loader === loader)) return;
  throw new Error(PAGE_CHANGED);
}

/**
 * A script of the caller runs beside the page, never in it, and answers with a
 * plain value. `check` asks whether the page is still the one of `loader`.
 */
async function evaluate(
  target: Target,
  params: Params,
  loader: unknown,
  check: () => void,
): Promise<unknown> {
  const frameId = params.frameId ?? (await send(target, 'Page.getFrameTree')).frameTree.frame.id;
  const world = await send(target, 'Page.createIsolatedWorld', { frameId, worldName: WORLD });
  const contextId = world.executionContextId;
  let expression = String(params.expression);
  if (loader !== undefined) {
    // The mark is in this document only: the script cannot run in the next one.
    const mark = JSON.stringify(loader);
    await send(target, 'Runtime.evaluate', { contextId, expression: `turnPage = ${mark}` });
    check();
    expression = `if (globalThis.turnPage !== ${mark}) throw '${PAGE_CHANGED}'; ${expression}`;
  }
  const awaitPromise = params.awaitPromise === true;
  const { result, exceptionDetails } = await send(target, 'Runtime.evaluate', {
    ...{ contextId, expression, awaitPromise, returnByValue: true },
  });
  if (exceptionDetails) {
    const { exception, text } = exceptionDetails;
    throw new Error(exception?.description ?? exception?.value ?? text);
  }
  return { value: result?.value };
}

/**
 * Input for one page goes one after the other. A release that is on its way together
 * with its press could be a click on the next page; Chrome's answer to the press comes
 * after the news of that page.
 */
function inOrder<T>(
  page: Page,
  moves: boolean,
  work: () => Promise<T>,
  check: () => void,
): Promise<T> {
  const mine = Promise.resolve(page.pressed).then(work);
  // A dialog can hold the answer up.
  const heard = within(mine, 1_000);
  if (!moves) page.pressed = heard;
  // Chrome never answers a press when its page leaves in the same instant.
  const late = heard.then(() => {
    check();
    return mine;
  });
  return Promise.race([mine, late]);
}

function run(message: Params): Promise<unknown> {
  const { tab, method, params, loader } = message;
  const turn = turns.get(message.turn);
  const page = turn?.pages.get(tab ?? turn.main);
  if (!page || loader === undefined || !/^Input\./.test(method)) return command(message);
  const check = () => requirePage(turn!, tab ?? turn!.main, loader);
  return inOrder(page, /Move/.test(params?.type), () => command(message), check);
}

async function command(message: Params): Promise<unknown> {
  const turn = turns.get(message.turn);
  if (!turn || turn.ended) throw new Error('This turn has ended.');
  const { tab = turn.main, session, method, params = {}, loader } = message;
  if (!turn.tabs.has(tab)) throw new Error(`Tab ${tab} is not part of this turn.`);
  const page = turn.pages.get(tab);
  if (page?.back) {
    await page.back;
    if (turn.ended || !turn.tabs.has(tab)) throw new Error('This tab is gone.');
  }
  const target: Target = { tabId: tab, ...(session ? { sessionId: String(session) } : {}) };
  const check = () => requirePage(turn, tab, loader);
  try {
    check();
  } catch (error) {
    // Chrome would take the next touch for a part of the one that never ended.
    if (method === 'Input.dispatchTouchEvent' && /^touch(End|Cancel)$/.test(params.type)) {
      const cancel = { type: 'touchCancel', touchPoints: [] };
      // Chrome can take long to answer it here. The refusal does not wait for that.
      void send(target, method, cancel).catch(() => undefined);
    }
    throw error;
  }
  if (method === 'Turn.evaluate') {
    try {
      return await evaluate(target, params, loader, check);
    } catch (error) {
      // Its document is gone in the middle: say that, not what Chrome calls it.
      check();
      throw error;
    }
  }
  if (!COMMANDS.test(String(method))) throw new Error(`${method} is not allowed in a turn.`);
  if (method === 'Page.navigate' && !/^https?:/i.test(String(params.url))) {
    throw new Error('Only http and https addresses can be opened.');
  }
  const result = await send(target, method, params);
  if (!session && page) {
    page.lasting.delete(method.replace(/\.(clear|reset)/, '.set').replace('.stop', '.start'));
    if (LASTING.test(method)) page.lasting.set(method, params);
  }
  return result;
}

/** Chrome gives the debugger's error as JSON in the message. */
function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  try {
    return String(JSON.parse(text).message ?? text);
  } catch {
    return text;
  }
}

export async function turnCommand(message: Params): Promise<void> {
  try {
    say(message.turn, { id: message.id, result: await run(message) });
  } catch (error) {
    say(message.turn, { id: message.id, error: errorText(error) });
  }
}

function adopt(tabId: number, opener: unknown, url?: string): void {
  const turn = turnOf(opener);
  if (turn?.ended || stuck.has(opener as number)) {
    closeTabToAgents(tabId);
    void remove(tabId).then(remember);
    return;
  }
  // Its first request can be older than this: a link that is a download.
  if (turn && url) void hideFromHistory(url);
  if (!turn || turn.tabs.has(tabId)) return;
  closeTabToAgents(tabId);
  turn.tabs.add(tabId);
  const noted = remember();
  void (async () => {
    try {
      // At once: Chrome does not hold a pop-up back until its debugger is there.
      const url = await takeOver(turn, tabId);
      // Its page was quicker and may have asked for a passkey already.
      if (!/^(about:|$)/.test(url)) await send({ tabId }, 'Page.reload');
      await noted;
      // Its own page may have closed it, or the turn is over.
      if (turn.ended || !turn.tabs.has(tabId)) return;
      say(turn.id, { event: 'Turn.tabOpened', tab: tabId, params: { opener } });
    } catch {
      // The end of the turn closes it, or its own page has done so.
      if (turn.ended || !turn.tabs.delete(tabId)) return;
      // Without the debugger its touches could get lost: better no pop-up, and a word.
      await remove(tabId);
      await remember();
      say(turn.id, { event: 'Turn.tabRefused', tab: tabId, params: { opener } });
    }
  })();
}

function leave(tabId: number, reason: string): void {
  const turn = turnOf(tabId);
  if (!turn || turn.ended) return;
  if (tabId === turn.main) {
    void end(turn, reason);
    return;
  }
  turn.tabs.delete(tabId);
  void remove(tabId).then(remember);
  say(turn.id, { event: 'Turn.tabClosed', tab: tabId });
}

/**
 * Chrome ends the debugger's session, but not the tab, when a page calls another
 * program ("Open in the app"). The person goes on in the same page.
 */
function resume(tabId: number): void {
  const turn = turnOf(tabId);
  const page = turn?.pages.get(tabId);
  // While the turn opens, that is its end.
  if (!turn || turn.ended || !(page?.loader || page?.back)) return leave(tabId, 'tab_closed');
  const before = page.back;
  const back: Promise<void> = Promise.resolve(before).then(async () => {
    if (turn.ended || !turn.tabs.has(tabId)) return;
    try {
      await takeOver(turn, tabId);
      for (const [method, params] of page.lasting)
        await send({ tabId }, method, params).catch(() => undefined);
    } catch {
      // Taken away once more: the next one is waiting already.
      if (page.back === back) leave(tabId, 'tab_closed');
    }
  });
  page.back = back;
}

/** Keeps `Page` true. Chrome tells of a navigation before anything else can come of it. */
function follow(page: Page | undefined, method: string, params: Params): void {
  if (!page) return;
  if (method === 'Page.frameStartedNavigating' && params.frameId === page.frame) {
    if (!/sameDocument$/i.test(params.navigationType)) page.coming.push(params.loaderId);
  }
  if (method === 'Page.frameNavigated' && !params.frame.parentId) {
    page.frame = params.frame.id;
    page.loader = params.frame.loaderId;
    // A newer one goes on. A page from the back-forward cache comes with its old loader.
    const at = page.coming.indexOf(page.loader);
    page.coming = at < 0 ? [] : page.coming.slice(at + 1);
  }
}

function onDebuggerEvent(source: Target, method: string, params: Params = {}): void {
  const turn = turnOf(source.tabId);
  if (!turn && !stuck.has(source.tabId)) return;
  if (!turn || turn.ended) {
    if (method !== 'Page.javascriptDialogOpening') return;
    const accept = params.type === 'beforeunload';
    void send(source, 'Page.handleJavaScriptDialog', { accept }).catch(() => undefined);
    return;
  }
  const event = (name: string, what: Params) =>
    say(turn.id, {
      event: name,
      tab: source.tabId,
      ...(source.sessionId ? { session: source.sessionId } : {}),
      params: what,
    });
  if (method === 'Target.attachedToTarget') {
    const child = { tabId: source.tabId, sessionId: params.sessionId };
    if (params.targetInfo?.type !== 'iframe') {
      void send(child, 'Runtime.runIfWaitingForDebugger').catch(() => undefined);
      return;
    }
    void prepare(child, turn.fresh).then(() =>
      event('Turn.frameAttached', {
        session: params.sessionId,
        frameId: params.targetInfo.targetId,
      }),
    );
    return;
  }
  if (method === 'Target.detachedFromTarget') {
    event('Turn.frameDetached', { session: params.sessionId });
    return;
  }
  if (!source.sessionId) follow(turn.pages.get(source.tabId), method, params);
  if (method === 'Page.downloadWillBegin') void hideFromHistory(params.url);
  if (!EVENTS.test(method)) return;
  // The request itself, its headers and its body stay in the browser.
  if (method === 'Fetch.requestPaused') {
    const { requestId, frameId, resourceType, request } = params;
    event(method, { requestId, frameId, resourceType, url: request?.url });
    return;
  }
  event(method, params);
}

/** A worker before this one ended in the middle of a turn. */
async function recover(): Promise<void> {
  const read = chrome.storage.local.get([KEY, PAGES_KEY]);
  await findTurnPages(read);
  const left: { id: number; keep: boolean }[] = (await read)?.[KEY] ?? [];
  if (!left.length) return;
  for (const { id } of left) closeTabToAgents(id);
  listenToChrome();
  for (const { id, keep } of left) {
    if (keep) {
      await within(attach(id));
      await giveBack(id);
      continue;
    }
    stuck.add(id);
    await within(attach(id).then(() => send({ tabId: id }, 'Page.enable')));
    await remove(id);
  }
  await remember();
}

let listening = false;

/** From the first turn of this worker on. Without one, nothing here runs or wakes the worker. */
function listenToChrome(): void {
  if (listening) return;
  listening = true;
  listen(chrome.debugger?.onEvent, onDebuggerEvent);
  listen(chrome.debugger?.onDetach, (source: Target, reason: string) => {
    if (reason === 'canceled_by_user') leave(source.tabId, 'canceled');
    else resume(source.tabId);
  });
  listen(chrome.tabs?.onRemoved, (tabId: number) => {
    stuck.delete(tabId);
    leave(tabId, 'tab_closed');
  });
  listen(chrome.tabs?.onCreated, (tab: chrome.tabs.Tab) =>
    adopt(tab.id!, tab.openerTabId, tab.pendingUrl),
  );
  listen(chrome.webNavigation?.onCreatedNavigationTarget, (target: Params) =>
    adopt(target.tabId, target.sourceTabId, target.url),
  );
  const visited = ({ tabId, frameId, url }: Params) => {
    if (frameId === 0 && turnOf(tabId)) void hideFromHistory(url);
  };
  for (const name of ['onCommitted', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated'])
    listen((chrome.webNavigation as any)?.[name], visited);
  // A navigation that never arrives: a download, an empty answer, a stop.
  // Every other error brings a page of its own.
  listen(chrome.webNavigation?.onErrorOccurred, (failed: Params) => {
    const { tabId, frameId, error, documentLifecycle } = failed;
    const turn = turnOf(tabId);
    const page = turn?.pages.get(tabId);
    if (frameId !== 0 || error !== 'net::ERR_ABORTED' || documentLifecycle === 'prerender') return;
    if (!turn || !page?.coming.length) return;
    // A newer navigation ends the older one and goes on.
    page.coming.shift();
    if (page.coming.length) return;
    say(turn.id, { event: 'Turn.stayed', tab: tabId, params: { loaderId: page.loader } });
  });
  // Each step of a redirect.
  listen(chrome.webRequest?.onBeforeRequest, visited, {
    urls: ['<all_urls>'],
    types: ['main_frame'],
  });
}

export function startTurns(tell: typeof say): void {
  say = tell;
  // Everything else waits until the browser is as before.
  recovered = recover();
  waitWith(recovered);
  chrome.runtime.onStartup?.addListener(() => void forgetTurnPages());
}

export function __resetTurnsForTest(): void {
  turns.clear();
  opening.clear();
  stuck.clear();
}
