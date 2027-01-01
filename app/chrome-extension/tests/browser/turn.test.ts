import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (...args: any[]) => void;

function event() {
  const listeners = new Set<Listener>();
  return {
    addListener: (listener: Listener) => void listeners.add(listener),
    removeListener: (listener: Listener) => void listeners.delete(listener),
    fire: (...args: any[]) => [...listeners].forEach((listener) => listener(...args)),
    size: () => listeners.size,
  };
}

const AGENT = 5;
const FRESH = 50;
const POP = 60;

vi.mock('@/entrypoints/background/agent-tabs', () => ({
  openAgentTab: vi.fn(async () => {
    open.set(FRESH, 'about:blank');
    return { tabId: FRESH, windowId: 1 };
  }),
  layOutAgentTab: vi.fn(async () => undefined),
  keepAgentsWindow: () => release,
}));
vi.mock('@/entrypoints/background/keepalive-manager', () => ({ acquireKeepalive: () => release }));

/** Tabs of Chrome and their addresses. */
let open: Map<number, string>;
let attached: Set<number>;
let sent: [number, string, any, string?][];
let answers: Record<string, (params: any, target: any) => unknown>;
let stored: Record<string, any>;
let release: ReturnType<typeof vi.fn>;
let said: [string, any][];
let api: any;
let turns: typeof import('@/entrypoints/background/turn');
let isClosedTab: (id: unknown) => boolean;

/** Chrome has closed the tab. */
function shut(id: number) {
  open.delete(id);
  attached.delete(id);
  api.tabs.onRemoved.fire(id);
}

/** A new worker: the browser stays as it is. */
async function start() {
  vi.resetModules();
  const get = (id: number) => ({ id, url: open.get(id) });
  api = {
    storage: {
      local: {
        get: async (keys: string | string[]) =>
          Object.fromEntries([keys].flat().map((key) => [key, stored[key]])),
        set: async (items: object) => void Object.assign(stored, structuredClone(items)),
        remove: async (key: string) => void delete stored[key],
      },
    },
    tabs: {
      query: async () => [...open.keys()].map(get),
      get: async (id: number) => get(id),
      remove: async (id: number) => {
        if (asks.has(id)) {
          const dialog = { type: 'beforeunload' };
          api.debugger.onEvent.fire({ tabId: id }, 'Page.javascriptDialogOpening', dialog);
        }
        if (!stubborn.has(id)) shut(id);
      },
      onCreated: event(),
      onRemoved: event(),
    },
    debugger: {
      attach: async ({ tabId }: { tabId: number }) => {
        if (attached.has(tabId)) throw new Error('Another debugger is already attached');
        attached.add(tabId);
      },
      detach: async ({ tabId }: { tabId: number }) => void attached.delete(tabId),
      sendCommand: async (target: any, method: string, params: any) => {
        if (!attached.has(target.tabId)) throw new Error('Debugger is not attached');
        sent.push([target.tabId, method, params, target.sessionId]);
        return (await answers[method]?.(params, target)) ?? {};
      },
      onEvent: event(),
      onDetach: event(),
    },
    scripting: { executeScript: async () => [] },
    webNavigation: {
      onCreatedNavigationTarget: event(),
      onErrorOccurred: event(),
      onCommitted: event(),
      onHistoryStateUpdated: event(),
      onReferenceFragmentUpdated: event(),
    },
    webRequest: { onBeforeRequest: event() },
    history: { search: async () => [{ url: 'https://bank/code=1' }] },
    runtime: { onStartup: event(), onMessage: event(), onConnect: event() },
  };
  vi.stubGlobal('chrome', api);
  await import('@/entrypoints/background/closed-tabs-install');
  ({ isClosedTab } = await import('@/entrypoints/background/closed-tabs'));
  turns = await import('@/entrypoints/background/turn');
  said = [];
  turns.startTurns((turn, message) => void said.push([turn, message]));
}

/** Tabs that Chrome does not remove, and tabs whose page asks to stay. */
const tree = (url = '', loaderId = 'L1') => ({ frameTree: { frame: { id: 'F', url, loaderId } } });
let stubborn: Set<number>;
let asks: Set<number>;
const methods = (tab: number, session?: string) =>
  sent.filter(([id, , , own]) => id === tab && own === session).map(([, method]) => method);
const last = () => said.at(-1)?.[1];
const ask = async (message: object) => {
  await turns.turnCommand({ turn: 't', id: 1, ...message });
  return said.findLast(([, { id }]) => id === 1)?.[1];
};

beforeEach(async () => {
  open = new Map([[AGENT, 'https://shop/']]);
  attached = new Set();
  sent = [];
  answers = { 'Page.getFrameTree': () => tree() };
  stored = {};
  stubborn = new Set();
  asks = new Set();
  release = vi.fn();
  await start();
});

it('hides the address of a pop-up that is a download before its first request', async () => {
  await turns.openTurn({ turn: 't' });
  expect(await chrome.history.search({ text: '' })).toHaveLength(1);
  open.set(POP, '');
  // Its request came before this news, so nobody knew then whose it was.
  api.tabs.onCreated.fire({ id: POP, openerTabId: FRESH, pendingUrl: 'https://bank/code=1' });
  await vi.waitFor(async () => expect(await chrome.history.search({ text: '' })).toEqual([]));
});

describe('without a turn', () => {
  const listened = () =>
    [api.webRequest, api.webNavigation, api.debugger, api.tabs]
      .flatMap((area) => Object.values(area) as { size?: () => number }[])
      .reduce((sum, { size }) => sum + (size?.() ?? 0), 0);

  it('listens to nothing in Chrome until the first one opens', async () => {
    expect(listened()).toBe(0);
    await turns.openTurn({ turn: 't' });
    const first = listened();
    expect(first).toBeGreaterThan(5);
    await turns.closeTurn('t');
    await turns.openTurn({ turn: 'u' });
    expect(listened()).toBe(first);
  });

  it('listens again at once in a new worker when a turn is left over', async () => {
    await turns.openTurn({ turn: 't' });
    await start();
    await vi.waitFor(() => expect(open.has(FRESH)).toBe(false));
    expect(listened()).toBeGreaterThan(5);
  });

  it('looks into the storage once when a worker starts', async () => {
    const get = vi.spyOn(api.storage.local, 'get');
    turns.startTurns(() => {});
    await chrome.history.search({ text: '' });
    expect(get.mock.calls).toEqual([[['turnTabs', 'turnPages']]]);
  });
});

describe('opening', () => {
  it('opens a tab of its own without cache, service worker and passkey window', async () => {
    expect(await turns.openTurn({ turn: 't' })).toEqual({ tab: FRESH });
    expect(isClosedTab(FRESH)).toBe(true);
    expect(sent).toContainEqual([FRESH, 'WebAuthn.enable', { enableUI: false }, undefined]);
    expect(methods(FRESH)).toContain('Network.setBypassServiceWorker');
    expect(methods(FRESH)).toContain('Network.setCacheDisabled');
    expect(methods(FRESH)).toContain('Runtime.runIfWaitingForDebugger');
  });

  it('makes a hidden tab act as a visible one before the client can set a size', async () => {
    await turns.openTurn({ turn: 't', tabId: AGENT });
    const focus = ['Emulation.setFocusEmulationEnabled', { enabled: true }, undefined];
    expect(sent).toContainEqual([AGENT, ...focus]);
    open.set(POP, '');
    api.tabs.onCreated.fire({ id: POP, openerTabId: AGENT });
    await vi.waitFor(() => expect(sent).toContainEqual([POP, ...focus]));
  });

  it('takes the tab of an agent as it stands, also from a tool that has the debugger', async () => {
    attached.add(AGENT);
    expect(await turns.openTurn({ turn: 't', tabId: AGENT })).toEqual({ tab: AGENT });
    expect(isClosedTab(AGENT)).toBe(true);
    expect(methods(AGENT)).not.toContain('Network.setCacheDisabled');
  });

  it('refuses a tab of another turn and a page of the browser', async () => {
    await turns.openTurn({ turn: 't', tabId: AGENT });
    await expect(turns.openTurn({ turn: 'u', tabId: AGENT })).rejects.toThrow('Another turn');
    open.set(6, 'chrome://settings');
    await expect(turns.openTurn({ turn: 'u', tabId: 6 })).rejects.toThrow('no web page');
    expect(isClosedTab(6)).toBe(false);
  });

  it('puts everything back when the debugger refuses', async () => {
    answers['WebAuthn.enable'] = () => Promise.reject(new Error('no'));
    await expect(turns.openTurn({ turn: 't' })).rejects.toThrow('no');
    expect(open.has(FRESH)).toBe(false);
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe('commands', () => {
  beforeEach(() => turns.openTurn({ turn: 't' }));

  it('passes on what the list allows, with its session', async () => {
    answers['Input.insertText'] = () => ({ done: true });
    expect(await ask({ method: 'Input.insertText', params: { text: 'a' }, session: 'S' })).toEqual({
      id: 1,
      result: { done: true },
    });
    expect(sent.at(-1)).toEqual([FRESH, 'Input.insertText', { text: 'a' }, 'S']);
  });

  it.each([
    'Runtime.evaluate',
    'Network.getAllCookies',
    // It can carry paths of local files.
    'Input.dispatchDragEvent',
    'Input.setInterceptDrags',
    'Network.getResponseBody',
    'Page.addScriptToEvaluateOnNewDocument',
    'Page.getResourceContent',
    'Page.disable',
    'WebAuthn.disable',
    'Target.setAutoAttach',
    'Fetch.getResponseBody',
    'Storage.getCookies',
    'x Input.insertText',
  ])('refuses %s', async (method) => {
    const before = sent.length;
    expect((await ask({ method })).error).toContain('not allowed');
    expect(sent).toHaveLength(before);
  });

  it('opens web addresses only, and touches no tab outside the turn', async () => {
    const go = (url: string) => ask({ method: 'Page.navigate', params: { url } });
    expect((await go('file:///etc/hosts')).error).toContain('http');
    expect((await go('https://bank/')).error).toBeUndefined();
    expect((await ask({ method: 'Page.reload', tab: AGENT })).error).toContain('not part');
  });

  it('runs a script beside the page and gives only its value back', async () => {
    answers['Page.createIsolatedWorld'] = () => ({ executionContextId: 9 });
    answers['Runtime.evaluate'] = () => ({ result: { value: 'input' } });
    const params = { expression: 'document.activeElement.tagName' };
    expect((await ask({ method: 'Turn.evaluate', params })).result).toEqual({ value: 'input' });
    expect(sent.at(-1)?.[2]).toMatchObject({ contextId: 9, returnByValue: true });
    answers['Runtime.evaluate'] = () => ({ exceptionDetails: { text: 'Uncaught' } });
    expect((await ask({ method: 'Turn.evaluate', params })).error).toBe('Uncaught');
  });

  it("gives Chrome's reason in words", async () => {
    answers['Page.reload'] = () => Promise.reject(new Error('{"code":-32000,"message":"Busy"}'));
    expect((await ask({ method: 'Page.reload' })).error).toBe('Busy');
  });
});

describe('a command for one page', () => {
  const type = (loader?: string, more = {}) =>
    ask({ method: 'Input.insertText', params: { text: 'secret' }, loader, ...more });
  const fire = (method: string, params: object, sessionId?: string) =>
    api.debugger.onEvent.fire({ tabId: FRESH, sessionId }, method, params);
  const starts = (navigationType: string, frameId = 'F', loaderId = 'L2') =>
    fire('Page.frameStartedNavigating', { frameId, navigationType, loaderId });
  const arrives = (loaderId: string, parentId?: string, id = parentId ? 'C' : 'F') =>
    fire('Page.frameNavigated', { frame: { id, loaderId, parentId } });
  const fails = (more = {}) =>
    api.webNavigation.onErrorOccurred.fire({
      ...{ tabId: FRESH, frameId: 0, error: 'net::ERR_ABORTED', documentLifecycle: 'active' },
      ...more,
    });

  beforeEach(() => turns.openTurn({ turn: 't' }));

  it('is refused from the start of the next page on', async () => {
    expect((await type('L1')).error).toBeUndefined();
    starts('differentDocument');
    sent = [];
    expect((await type('L1')).error).toBe('page_changed');
    // Not even with the loader that is on its way.
    expect((await type('L2')).error).toBe('page_changed');
    arrives('L2');
    expect((await type('L1')).error).toBe('page_changed');
    expect(sent).toEqual([]);
    expect((await type('L2')).error).toBeUndefined();
    expect((await type()).error).toBeUndefined();
  });

  it.each(['sameDocument', 'historySameDocument'])('stays good for %s', async (kind) => {
    starts(kind);
    expect((await type('L1')).error).toBeUndefined();
  });

  it.each(['reload', 'historyDifferentDocument', 'restore'])('ends with %s', async (kind) => {
    starts(kind);
    expect((await type('L1')).error).toBe('page_changed');
  });

  it('holds a release back until Chrome has answered the press', async () => {
    const touch = (type: string) =>
      ask({ method: 'Input.dispatchTouchEvent', params: { type, touchPoints: [] }, loader: 'L1' });
    let answer = (_: object) => {};
    answers['Input.dispatchTouchEvent'] = ({ type: kind }) =>
      kind === 'touchStart' ? new Promise((resolve) => (answer = resolve)) : {};
    sent = [];
    const start = touch('touchStart');
    const release = touch('touchEnd');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent.map(([, , params]) => (params as any).type)).toEqual(['touchStart']);
    // The press was the first thing that the next page got.
    arrives('L2');
    answer({});
    expect((await start).error).toBeUndefined();
    expect((await release).error).toBe('page_changed');
    expect(sent.map(([, , params]) => (params as any).type)).toEqual(['touchStart', 'touchCancel']);
  });

  it('says so when Chrome never answers because the page has left', async () => {
    answers['Input.dispatchTouchEvent'] = () => new Promise(() => {});
    const params = { type: 'touchStart', touchPoints: [] };
    const start = ask({ method: 'Input.dispatchTouchEvent', params, loader: 'L1' });
    await Promise.resolve();
    arrives('L2');
    expect((await start).error).toBe('page_changed');
  });

  it('gives the answer to a press that has made the page leave', async () => {
    answers['Input.dispatchTouchEvent'] = async () => {
      arrives('L2');
      return {};
    };
    const params = { type: 'touchEnd', touchPoints: [] };
    const release = await ask({ method: 'Input.dispatchTouchEvent', params, loader: 'L1' });
    expect(release.error).toBeUndefined();
  });

  it('cancels a touch that began on the page before', async () => {
    const touch = (type: string) =>
      ask({ method: 'Input.dispatchTouchEvent', params: { type, touchPoints: [] }, loader: 'L1' });
    starts('differentDocument');
    sent = [];
    expect((await touch('touchMove')).error).toBe('page_changed');
    expect(sent).toEqual([]);
    expect((await touch('touchEnd')).error).toBe('page_changed');
    const cancel = { type: 'touchCancel', touchPoints: [] };
    expect(sent).toEqual([[FRESH, 'Input.dispatchTouchEvent', cancel, undefined]]);
  });

  it('does not care for a frame inside', async () => {
    starts('differentDocument', 'C');
    arrives('L9', 'F');
    fire('Page.frameNavigated', { frame: { id: 'X', loaderId: 'L9' } }, 'S');
    expect((await type('L1')).error).toBeUndefined();
  });

  it('is good again when the navigation never arrives, and that is told', async () => {
    starts('differentDocument');
    fails({ documentLifecycle: 'prerender' });
    fails({ error: 'net::ERR_CONNECTION_REFUSED' });
    fails({ frameId: 7 });
    expect((await type('L1')).error).toBe('page_changed');
    fails();
    expect(last()).toEqual({ event: 'Turn.stayed', tab: FRESH, params: { loaderId: 'L1' } });
    expect((await type('L1')).error).toBeUndefined();
    const before = said.length;
    fails();
    expect(said).toHaveLength(before);
  });

  it('stays refused when a newer navigation has ended the older one', async () => {
    starts('differentDocument');
    starts('differentDocument', 'F', 'L3');
    fails();
    expect((await type('L1')).error).toBe('page_changed');
    arrives('L3');
    expect((await type('L3')).error).toBeUndefined();
  });

  it('is refused when the next page comes while a newer one is on its way', async () => {
    starts('differentDocument');
    starts('differentDocument', 'F', 'L3');
    arrives('L2');
    expect((await type('L2')).error).toBe('page_changed');
  });

  it('knows a page from the back-forward cache, which has its old loader', async () => {
    starts('historyDifferentDocument');
    arrives('L0');
    expect((await type('L0')).error).toBeUndefined();
  });

  it('follows a page that comes in a frame of its own', async () => {
    starts('differentDocument');
    arrives('L2', undefined, 'G');
    starts('differentDocument', 'G', 'L3');
    expect((await type('L2')).error).toBe('page_changed');
  });

  it('runs a script in that document or not at all', async () => {
    const worlds: Record<number, any> = { 9: {} };
    answers['Page.createIsolatedWorld'] = () => ({ executionContextId: 9 });
    answers['Runtime.evaluate'] = ({ contextId, expression }) => {
      const own = worlds[contextId];
      if (/^turnPage = /.test(expression)) own.turnPage = JSON.parse(expression.slice(11));
      else if (own.turnPage !== 'L1') return { exceptionDetails: { exception: { value: 'x' } } };
      return { result: { value: 1 } };
    };
    const params = { expression: 'document.title' };
    const script = () => ask({ method: 'Turn.evaluate', params, loader: 'L1' });
    expect((await script()).result).toEqual({ value: 1 });
    // The page changes between the mark and the script: the next document has no mark.
    const evaluate = answers['Runtime.evaluate'];
    answers['Runtime.evaluate'] = (asked, target) => {
      const answer = evaluate(asked, target);
      if (/^turnPage = /.test(asked.expression)) {
        queueMicrotask(() => {
          worlds[9] = {};
          arrives('L2');
        });
      }
      return answer;
    };
    expect((await script()).error).toBe('page_changed');
  });
});

describe('events', () => {
  beforeEach(() => turns.openTurn({ turn: 't' }));
  const fire = (method: string, params?: object, session?: string) =>
    api.debugger.onEvent.fire({ tabId: FRESH, sessionId: session }, method, params);

  it('come from the page, not from its network', () => {
    fire('Page.loadEventFired', { timestamp: 1 });
    expect(last()).toEqual({
      event: 'Page.loadEventFired',
      tab: FRESH,
      params: { timestamp: 1 },
    });
    const before = said.length;
    fire('Network.requestWillBeSent', { request: {} });
    fire('Runtime.consoleAPICalled', {});
    expect(said).toHaveLength(before);
  });

  it('name a paused request without what it carries', () => {
    const request = { url: 'https://bank/', headers: { cookie: 'c' }, postData: 'password' };
    fire('Fetch.requestPaused', { requestId: 'R', frameId: 'F', request });
    expect(last().params).toEqual({
      requestId: 'R',
      frameId: 'F',
      resourceType: undefined,
      url: 'https://bank/',
    });
  });

  it('name a frame of another site when it is ready', async () => {
    const targetInfo = { type: 'iframe', targetId: 'F2' };
    fire('Target.attachedToTarget', { sessionId: 'S', targetInfo });
    await vi.waitFor(() => expect(last()?.event).toBe('Turn.frameAttached'));
    expect(last().params).toEqual({ session: 'S', frameId: 'F2' });
    expect(methods(FRESH, 'S').at(-1)).toBe('Runtime.runIfWaitingForDebugger');
  });
});

describe('a pop-up', () => {
  beforeEach(async () => {
    await turns.openTurn({ turn: 't' });
    open.set(POP, 'https://google/');
  });
  const appear = () => {
    api.tabs.onCreated.fire({ id: POP, openerTabId: FRESH });
    api.webNavigation.onCreatedNavigationTarget.fire({ tabId: POP, sourceTabId: FRESH });
  };

  it('belongs to the turn at once and is told of once', async () => {
    appear();
    expect(isClosedTab(POP)).toBe(true);
    await vi.waitFor(() => expect(last()?.event).toBe('Turn.tabOpened'));
    expect(said.filter(([, { event: name }]) => name === 'Turn.tabOpened')).toHaveLength(1);
    expect(methods(POP)).not.toContain('Page.reload');
    expect(stored.turnTabs.map(({ id }: { id: number }) => id)).toEqual([FRESH, POP]);
  });

  it('is loaded again when its page was quicker than the debugger', async () => {
    answers['Page.getFrameTree'] = () => tree('https://google/');
    appear();
    await vi.waitFor(() => expect(last()?.event).toBe('Turn.tabOpened'));
    expect(methods(POP).at(-1)).toBe('Page.reload');
  });

  it('is closed, with a word, when it cannot be made ready', async () => {
    answers['WebAuthn.enable'] = () => Promise.reject(new Error('no'));
    appear();
    await vi.waitFor(() => expect(last()?.event).toBe('Turn.tabRefused'));
    expect(open.has(POP)).toBe(false);
  });

  it('is told of as closed only, when its page closes it at once', async () => {
    answers['WebAuthn.enable'] = () => {
      shut(POP);
      throw new Error('No tab');
    };
    appear();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(said.map(([, { event: name }]) => name)).toEqual(['Turn.tabClosed']);
  });

  it('ends alone when its page closes it', async () => {
    appear();
    await vi.waitFor(() => expect(last()?.event).toBe('Turn.tabOpened'));
    shut(POP);
    expect(last()).toEqual({ event: 'Turn.tabClosed', tab: POP });
    expect(isClosedTab(FRESH)).toBe(true);
  });
});

describe('the end', () => {
  it('closes the tab of the turn and its pop-ups', async () => {
    await turns.openTurn({ turn: 't' });
    open.set(POP, 'https://google/');
    api.tabs.onCreated.fire({ id: POP, openerTabId: FRESH });
    await vi.waitFor(() => expect(last()?.event).toBe('Turn.tabOpened'));
    await turns.closeTurn('t');
    expect([...open.keys()]).toEqual([AGENT]);
    expect(last()).toEqual({ ended: 'closed' });
    expect(stored.turnTabs).toEqual([]);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('gives the tab of an agent back without the debugger, once it is as before', async () => {
    await turns.openTurn({ turn: 't', tabId: AGENT });
    await turns.closeTurn('t');
    expect(methods(AGENT)).toContain('Runtime.discardConsoleEntries');
    expect(attached.has(AGENT)).toBe(false);
    expect(isClosedTab(AGENT)).toBe(false);
    expect(open.has(AGENT)).toBe(true);
  });

  it('waits for a turn that is still opening', async () => {
    const opening = turns.openTurn({ turn: 't' });
    await turns.closeTurn('t');
    await opening;
    expect(open.has(FRESH)).toBe(false);
  });

  it('comes with Cancel on the debugging bar', async () => {
    await turns.openTurn({ turn: 't' });
    attached.delete(FRESH);
    api.debugger.onDetach.fire({ tabId: FRESH }, 'canceled_by_user');
    await vi.waitFor(() => expect(last()).toEqual({ ended: 'canceled' }));
    expect(open.has(FRESH)).toBe(false);
  });

  it('comes with the tab', async () => {
    await turns.openTurn({ turn: 't' });
    api.debugger.onDetach.fire({ tabId: FRESH }, 'target_closed');
    shut(FRESH);
    await vi.waitFor(() => expect(last()).toEqual({ ended: 'tab_closed' }));
  });

  it('does not come when a page only calls another program', async () => {
    await turns.openTurn({ turn: 't' });
    const size = { width: 412, height: 736, deviceScaleFactor: 2, mobile: true };
    await ask({ method: 'Emulation.setDeviceMetricsOverride', params: size });
    await ask({ method: 'Page.startScreencast', params: { format: 'jpeg' } });
    sent = [];
    attached.delete(FRESH);
    api.debugger.onDetach.fire({ tabId: FRESH }, 'target_closed');
    // A touch at that moment waits for the debugger.
    const touch = { method: 'Input.dispatchTouchEvent', params: { type: 'touchEnd' } };
    expect((await ask(touch)).error).toBeUndefined();
    expect(sent).toContainEqual([FRESH, 'WebAuthn.enable', { enableUI: false }, undefined]);
    expect(methods(FRESH).slice(-3)).toEqual([
      'Emulation.setDeviceMetricsOverride',
      'Page.startScreencast',
      'Input.dispatchTouchEvent',
    ]);
    expect(said.some(([, { ended }]) => ended)).toBe(false);
  });

  it('leaves no debugger in the tab of an agent when it comes at that moment', async () => {
    await turns.openTurn({ turn: 't', tabId: AGENT });
    attached.delete(AGENT);
    api.debugger.onDetach.fire({ tabId: AGENT }, 'target_closed');
    await turns.closeTurn('t');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(last()).toEqual({ ended: 'closed' });
    expect(attached.has(AGENT)).toBe(false);
    expect(isClosedTab(AGENT)).toBe(false);
  });

  it('does not come when the debugger is taken away twice', async () => {
    await turns.openTurn({ turn: 't' });
    for (let i = 0; i < 2; i++) {
      attached.delete(FRESH);
      api.debugger.onDetach.fire({ tabId: FRESH }, 'target_closed');
      await Promise.resolve();
    }
    const touch = { method: 'Input.dispatchTouchEvent', params: { type: 'touchEnd' } };
    expect((await ask(touch)).error).toBeUndefined();
    expect(attached.has(FRESH)).toBe(true);
    expect(said.some(([, { ended }]) => ended)).toBe(false);
  });

  it('does not bring back what was refused or cleared', async () => {
    await turns.openTurn({ turn: 't' });
    answers['Emulation.setBad'] = () => {
      throw new Error('no');
    };
    await ask({ method: 'Emulation.setBad' });
    await ask({ method: 'Emulation.setDeviceMetricsOverride', params: { width: 1 } });
    await ask({ method: 'Emulation.clearDeviceMetricsOverride' });
    await ask({ method: 'Page.startScreencast' });
    await ask({ method: 'Page.stopScreencast', session: 'S' });
    sent = [];
    attached.delete(FRESH);
    api.debugger.onDetach.fire({ tabId: FRESH }, 'target_closed');
    await ask({ method: 'Page.reload' });
    const again = methods(FRESH).filter((method) => /^(Emulation|Page\..*cast)/i.test(method));
    // The first is of MokuTab itself, as at the start.
    expect(again).toEqual(['Emulation.setFocusEmulationEnabled', 'Page.startScreencast']);
  });

  it('answers a page that asks to stay', async () => {
    await turns.openTurn({ turn: 't' });
    const accepted: boolean[] = [];
    answers['Page.handleJavaScriptDialog'] = ({ accept }) => void accepted.push(accept);
    asks.add(FRESH);
    await turns.closeTurn('t');
    expect(accepted).toContain(true);
  });

  it('keeps a tab closed that Chrome does not remove', async () => {
    await turns.openTurn({ turn: 't' });
    stubborn.add(FRESH);
    await turns.closeTurn('t');
    expect(isClosedTab(FRESH)).toBe(true);
    expect(stored.turnTabs).toEqual([{ id: FRESH, keep: false }]);
  });
});

describe('what comes at a bad moment', () => {
  it('ends the turn when Chrome takes the debugger away while it opens', async () => {
    answers['WebAuthn.enable'] = () => {
      api.debugger.onDetach.fire({ tabId: AGENT }, 'canceled_by_user');
    };
    await expect(turns.openTurn({ turn: 't', tabId: AGENT })).rejects.toThrow('has ended');
    expect(isClosedTab(AGENT)).toBe(false);
    expect(attached.has(AGENT)).toBe(false);
  });

  it('gives up on a tab that does not answer', async () => {
    vi.useFakeTimers();
    try {
      answers['WebAuthn.enable'] = () => new Promise(() => {});
      const refused = expect(turns.openTurn({ turn: 't' })).rejects.toThrow('does not answer');
      await vi.advanceTimersByTimeAsync(30_000);
      await refused;
      expect(open.has(FRESH)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a close for a turn that it does not know', async () => {
    await turns.closeTurn('gone');
    expect(said).toEqual([['gone', { ended: 'closed' }]]);
  });

  it('closes a pop-up that comes during the end', async () => {
    await turns.openTurn({ turn: 't', tabId: AGENT });
    answers['Runtime.discardConsoleEntries'] = () => {
      open.set(POP, 'https://google/');
      api.tabs.onCreated.fire({ id: POP, openerTabId: AGENT });
    };
    await turns.closeTurn('t');
    await vi.waitFor(() => expect(open.has(POP)).toBe(false));
    expect(said.some(([, { event: name }]) => name)).toBe(false);
  });

  it('does not come back with the debugger after Cancel', async () => {
    await turns.openTurn({ turn: 't', tabId: AGENT });
    attached.delete(AGENT);
    const attach = vi.spyOn(attached, 'add');
    api.debugger.onDetach.fire({ tabId: AGENT }, 'canceled_by_user');
    await vi.waitFor(() => expect(last()).toEqual({ ended: 'canceled' }));
    expect(attach).not.toHaveBeenCalled();
  });

  it('says nothing more after the end, also when a pop-up was on its way', async () => {
    await turns.openTurn({ turn: 't' });
    open.set(POP, 'https://google/');
    api.tabs.onCreated.fire({ id: POP, openerTabId: FRESH });
    await turns.closeTurn('t');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(last()).toEqual({ ended: 'closed' });
    expect([...open.keys()]).toEqual([AGENT]);
  });

  it('knows a pop-up at once, for a worker that stops right then', async () => {
    await turns.openTurn({ turn: 't' });
    open.set(POP, 'https://google/');
    answers['WebAuthn.enable'] = () => new Promise(() => {});
    api.tabs.onCreated.fire({ id: POP, openerTabId: FRESH });
    await start();
    await vi.waitFor(() => expect(stored.turnTabs).toEqual([]));
    expect([...open.keys()]).toEqual([AGENT]);
  });
});

describe('a new worker', () => {
  it('closes what a turn opened and gives the tab of an agent back', async () => {
    await turns.openTurn({ turn: 't' });
    await turns.openTurn({ turn: 'u', tabId: AGENT });
    await start();
    await vi.waitFor(() => expect(stored.turnTabs).toEqual([]));
    expect([...open.keys()]).toEqual([AGENT]);
    expect(attached.has(AGENT)).toBe(false);
    expect(isClosedTab(AGENT)).toBe(false);
  });
});

it('hides the page where a turn began, because its title can change', async () => {
  open.set(AGENT, 'https://bank/code=1');
  await turns.openTurn({ turn: 't', tabId: AGENT });
  expect(await chrome.history.search({ text: '' })).toEqual([]);
});

it('hides every address of the turn from the history', async () => {
  await turns.openTurn({ turn: 't' });
  expect(await chrome.history.search({ text: '' })).toHaveLength(1);
  api.webRequest.onBeforeRequest.fire({ tabId: FRESH, frameId: 0, url: 'https://bank/code=1' });
  await vi.waitFor(async () => expect(await chrome.history.search({ text: '' })).toEqual([]));
  api.runtime.onStartup.fire();
  await vi.waitFor(async () => expect(await chrome.history.search({ text: '' })).toHaveLength(1));
});
