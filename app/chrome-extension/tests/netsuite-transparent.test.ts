/**
 * NetSuite transparent mode, extension side: what this profile reports to the
 * bridge on its own. Only hosts (and a tab id, a target path or a reason)
 * ever go out; never a cookie value.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import {
  forgetOwnCookieActivity,
  ownWriteRecent,
  PROBE_QUIET_AFTER_MS,
  probeNsSession,
  writeNsCookies,
} from '@/entrypoints/background/modules/netsuite/cookies';
import { applyBridgeModulesState } from '@/entrypoints/background/extension-module';
import {
  nsTransparentEnabled,
  nsTransparentExplicitOn,
  startNsTransparent,
  ACTIVITY_EVERY_MS,
  CHANGE_DEBOUNCE_MS,
  CHANGE_MIN_INTERVAL_MS,
  FETCH_LANDING_MS,
  HEAL_POLL_MS,
  HEAL_WINDOW_MS,
  LANDING_REPEAT_MS,
  NsWatcher,
  type NsWatchEnv,
} from '@/entrypoints/background/modules/netsuite/transparent';

const HOST = '1234567-sb2.app.netsuite.com';
const VALUE = 'JSESS-SECRET-VALUE-abcdef0123';
const OWN = 'chrome-extension://own-id';

interface Sent {
  type: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
}

function harness(over: Partial<NsWatchEnv> & { answer?: (s: Sent) => any; on?: boolean } = {}) {
  let now = Date.now();
  const timers: Array<{ fn: () => void; at: number; id: number }> = [];
  let nextId = 1;
  const sent: Sent[] = [];
  const navigated: Array<{ tabId: number; url: string }> = [];
  const readyListeners: Array<() => void> = [];
  let on = over.on ?? true;
  const env: NsWatchEnv = {
    enabled: async () => on,
    ask: async (type, payload, timeoutMs) => {
      const s = { type, payload, timeoutMs };
      sent.push(s);
      return over.answer ? over.answer(s) : { action: 'none' };
    },
    navigate: async (tabId, url) => {
      navigated.push({ tabId, url });
    },
    tabUrl: async () => `https://${HOST}/app/login/secure/enterpriselogin.nl?c=1234567_SB2`,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ fn, at: now + ms, id });
      return id;
    },
    clearTimer: (handle) => {
      const i = timers.findIndex((t) => t.id === handle);
      if (i >= 0) timers.splice(i, 1);
    },
    ownOrigin: OWN,
    onBridgeReady: (listener) => {
      readyListeners.push(listener);
    },
    ...over,
  };
  const advance = async (ms: number) => {
    now += ms;
    for (const t of [...timers].sort((a, b) => a.at - b.at)) {
      if (t.at <= now) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
    }
    await new Promise((r) => setTimeout(r, 0));
  };
  const triggerReady = async () => {
    for (const listener of [...readyListeners]) listener();
    await new Promise((r) => setTimeout(r, 0));
  };
  return {
    watcher: new NsWatcher(env),
    sent,
    navigated,
    advance,
    triggerReady,
    setOn: (v: boolean) => (on = v),
  };
}

beforeEach(() => forgetOwnCookieActivity());

const changed = (over: any = {}) => ({
  removed: false,
  cause: 'explicit',
  cookie: { name: 'JSESSIONID', domain: HOST, value: VALUE },
  ...over,
});

function noValues(sent: Sent[]) {
  const text = JSON.stringify(sent);
  expect(text).not.toContain(VALUE);
  for (const s of sent) {
    for (const key of Object.keys(s.payload)) {
      expect(['host', 'after_login', 'kind', 'tab_id', 'target', 'reason', 'poll']).toContain(key);
    }
  }
}

const loginSeen = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/entrypoints/background/modules/netsuite/share', () => ({ noteLoginSeen: loginSeen }));

describe('publish on a new JSESSIONID', () => {
  test('debounced 1 s per host, host only, after_login after a login step', async () => {
    const h = harness();
    h.watcher.onCookieChanged(changed());
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS - 1);
    expect(h.sent).toEqual([]);
    await h.advance(1);
    expect(h.sent).toEqual([
      {
        type: NativeMessageType.NS_SESSION_CHANGED,
        payload: { host: HOST, after_login: false },
        timeoutMs: 45_000,
      },
    ]);
    await h.advance(CHANGE_MIN_INTERVAL_MS);
    await h.watcher.onCommitted({
      url: `https://${HOST}/app/login/secure/authenticaterole.nl`,
      frameId: 0,
      tabId: 3,
    });
    h.watcher.onCookieChanged(
      changed({ cookie: { name: 'JSESSIONID', domain: `.${HOST}`, value: VALUE } }),
    );
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent[1].payload).toEqual({ host: HOST, after_login: true });
    noValues(h.sent);
  });

  test('ignores removals, other causes, other cookies, other hosts and a profile switched off', async () => {
    const h = harness();
    h.watcher.onCookieChanged(changed({ removed: true }));
    h.watcher.onCookieChanged(changed({ cause: 'overwrite' }));
    h.watcher.onCookieChanged(changed({ cookie: { name: 'NS_ROUTING', domain: HOST } }));
    h.watcher.onCookieChanged(
      changed({ cookie: { name: 'JSESSIONID', domain: 'system.netsuite.com' } }),
    );
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toEqual([]);
    h.setOn(false);
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toEqual([]);
  });

  test('a session change lost to a closed socket or pending module state is retried once onBridgeReady', async () => {
    let fail = true;
    const h = harness({
      answer: () => {
        if (fail) throw new Error('the bridge connection closed');
        return { state: 'published' };
      },
    });
    await h.watcher.onCommitted({
      url: `https://${HOST}/app/login/secure/authenticaterole.nl`,
      frameId: 0,
      tabId: 1,
    });
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toHaveLength(1);
    // Reconnected: retried once with after_login preserved.
    fail = false;
    await h.triggerReady();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].payload).toEqual({ host: HOST, after_login: true });
    await h.triggerReady();
    expect(h.sent).toHaveLength(2);

    // Module state temporarily unavailable while reconnecting, then ready; second failure drops it.
    const drop = harness({
      on: false,
      answer: () => {
        throw new Error('not connected to the bridge');
      },
    });
    drop.watcher.onCookieChanged(changed());
    await drop.advance(CHANGE_DEBOUNCE_MS);
    expect(drop.sent).toEqual([]);
    drop.setOn(true);
    await drop.triggerReady();
    expect(drop.sent).toHaveLength(1);
    await drop.triggerReady();
    expect(drop.sent).toHaveLength(1);
  });
});

describe('publish loop guards', () => {
  test('ns_session_changed at most every 10 s per host; the later change is sent, not dropped', async () => {
    const h = harness();
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toHaveLength(1);
    await h.advance(2_000);
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toHaveLength(1);
    await h.advance(CHANGE_MIN_INTERVAL_MS);
    expect(h.sent).toHaveLength(2);
  });

  test('login step or non-login commit after no_session releases cooldown so the next change publishes in 1 s', async () => {
    let state = 'no_session';
    const h = harness({ answer: () => ({ state }) });
    // First JSESSIONID during login page gets no_session.
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toHaveLength(1);

    // Another cookie change inside cooldown is deferred.
    state = 'published';
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toHaveLength(1);

    // Completing a non-login page commit after no_session clears the cooldown.
    await h.watcher.onCommitted({
      url: `https://${HOST}/app/center/card.nl`,
      frameId: 0,
      tabId: 1,
    });
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toHaveLength(2);

    // Login step also clears cooldown for a subsequent change without waiting 10 s.
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toHaveLength(2);
    await h.watcher.onCommitted({
      url: `https://${HOST}/app/login/secure/authenticaterole.nl`,
      frameId: 0,
      tabId: 1,
    });
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toHaveLength(3);
  });

  test('cookie changes caused by our own session probe are not taken for a new session', async () => {
    (globalThis as any).fetch = vi.fn(async () => ({
      url: `https://${HOST}/app/login/secure/enterpriselogin.nl`,
      ok: true,
      body: { cancel: async () => undefined },
    }));
    const h = harness();
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'dead' });
    // The login page set a fresh JSESSIONID while the probe ran, several times.
    for (let i = 0; i < 3; i++) h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toEqual([]);
  });

  test('the probe is quiet only while it runs and 1 s after: a hand login right after is published', async () => {
    let release: (v: any) => void = () => undefined;
    (globalThis as any).fetch = vi.fn((url: string) => {
      if (url.endsWith('/app/center/userprefs.nl')) {
        return Promise.resolve({
          url: `https://${HOST}/app/center/userprefs.nl`,
          ok: true,
          text: async () => '<html>prefs</html>',
          body: { cancel: async () => undefined },
        });
      }
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const h = harness();
    const probe = probeNsSession({ host: HOST });
    // While the probe runs: quiet.
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toEqual([]);
    release({
      url: `https://${HOST}/app/center/card.nl`,
      ok: true,
      body: { cancel: async () => undefined },
    });
    await probe;
    // 1.5 s later the user logs in by hand: that is a new session.
    await h.advance(1_500);
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent.map((s) => s.type)).toEqual([NativeMessageType.NS_SESSION_CHANGED]);
  });

  test('the quiet window stays active across the second fetch and runs after it settles', async () => {
    let releaseCard: (v: any) => void = () => undefined;
    let releasePrefs: (v: any) => void = () => undefined;
    (globalThis as any).fetch = vi.fn((url: string) => {
      if (url.endsWith('/app/center/card.nl')) {
        return new Promise((resolve) => {
          releaseCard = resolve;
        });
      }
      if (url.endsWith('/app/center/userprefs.nl')) {
        return new Promise((resolve) => {
          releasePrefs = resolve;
        });
      }
      throw new Error(`unexpected probe url: ${url}`);
    });
    const h = harness();
    const probe = probeNsSession({ host: HOST });

    // While first fetch is pending: quiet.
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toEqual([]);

    // Resolve card.nl with a dashboard notice so userprefs.nl begins.
    releaseCard({
      url: `https://${HOST}/app/center/card.nl`,
      ok: true,
      status: 200,
      text: async () => '<div>Your administrator is currently publishing a dashboard to you.</div>',
      body: { cancel: async () => undefined },
    });
    await new Promise((r) => setTimeout(r, 0));

    // Even after PROBE_QUIET_AFTER_MS + 1 s, probing is still raised while fetch 2 is pending.
    await h.advance(PROBE_QUIET_AFTER_MS + 1_000);
    expect(ownWriteRecent(HOST, Date.now())).toBe(true);
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toEqual([]);

    // Settle fetch 2; quiet window runs for PROBE_QUIET_AFTER_MS after it settles.
    const before = Date.now();
    releasePrefs({
      url: `https://${HOST}/app/center/userprefs.nl`,
      ok: true,
      status: 200,
      text: async () => '<!-- EMAIL [ user@example.com ] --><html>prefs</html>',
      body: { cancel: async () => undefined },
    });
    expect(await probe).toEqual({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: null },
    });
    const after = Date.now();
    expect(ownWriteRecent(HOST, before + PROBE_QUIET_AFTER_MS - 1)).toBe(true);
    expect(ownWriteRecent(HOST, after + PROBE_QUIET_AFTER_MS)).toBe(false);

    // After the quiet window passes, a hand login is published.
    await h.advance(PROBE_QUIET_AFTER_MS + 500);
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent.map((s) => s.type)).toEqual([NativeMessageType.NS_SESSION_CHANGED]);
  });
});

describe('import on a login landing', () => {
  const landing = (
    path = '/app/login/secure/enterpriselogin.nl?c=1234567_SB2&redirect=%2Fapp%2Fcenter%2Fcard.nl%3Fx%3D1',
  ) => ({ url: `https://${HOST}${path}`, frameId: 0, tabId: 7 });

  test('asks with host, tab and target; navigates only to the same host', async () => {
    const h = harness({
      answer: () => ({ action: 'navigate', url: `https://${HOST}/app/center/card.nl?x=1` }),
    });
    await h.watcher.onCommitted(landing());
    expect(h.sent[0]).toMatchObject({
      type: NativeMessageType.NS_LOGIN_LANDING,
      payload: { host: HOST, kind: 'tab', tab_id: 7, target: '/app/center/card.nl?x=1' },
    });
    expect(h.navigated).toEqual([{ tabId: 7, url: `https://${HOST}/app/center/card.nl?x=1` }]);
    const evil = harness({ answer: () => ({ action: 'navigate', url: 'https://evil.example/' }) });
    await evil.watcher.onCommitted(landing());
    expect(evil.navigated).toEqual([]);
    noValues(h.sent);
  });

  test('after an answer of none the same landing is not re-sent for 10 s; after a navigation it is (bounce)', async () => {
    let answer: any = { action: 'none' };
    const h = harness({ answer: () => answer });
    await h.watcher.onCommitted(landing());
    await h.watcher.onCommitted(landing());
    expect(h.sent).toHaveLength(1);
    await h.advance(LANDING_REPEAT_MS);
    answer = { action: 'navigate', url: `https://${HOST}/app/center/card.nl` };
    await h.watcher.onCommitted(landing());
    expect(h.sent).toHaveLength(2);
    // The imported session bounced: the landing right after a navigation is reported.
    answer = { action: 'none', reason: 'loop_guard' };
    await h.watcher.onCommitted(landing());
    expect(h.sent).toHaveLength(3);
  });

  test('login steps, subframes and pages that are not landings are not reported', async () => {
    const h = harness();
    await h.watcher.onCommitted({ ...landing(), frameId: 2 });
    await h.watcher.onCommitted(landing('/app/login/secure/authenticaterole.nl'));
    await h.watcher.onCommitted(landing('/app/center/card.nl'));
    await h.watcher.onCommitted({
      url: 'https://system.netsuite.com/pages/customerlogin.jsp',
      frameId: 0,
      tabId: 1,
    });
    expect(h.sent).toEqual([]);
  });

  test('a background request redirected to a real login page imports once a minute, never for our own probe', async () => {
    const h = harness();
    const redirect = (over: any = {}) => ({
      url: `https://${HOST}/app/center/card.nl`,
      redirectUrl: `https://${HOST}/app/login/secure/enterpriselogin.nl?c=1`,
      type: 'xmlhttprequest',
      ...over,
    });
    await h.watcher.onBeforeRedirect(redirect({ initiator: OWN }));
    await h.watcher.onBeforeRedirect(redirect({ type: 'script' }));
    await h.watcher.onBeforeRedirect(redirect({ type: 'image' }));
    await h.watcher.onBeforeRedirect(redirect({ type: 'main_frame' }));
    await h.watcher.onBeforeRedirect(
      redirect({ redirectUrl: `https://${HOST}/app/login/secure/chooserole.nl` }),
    );
    await h.watcher.onBeforeRedirect(redirect({ type: 'sub_frame' }));
    expect(h.sent).toEqual([]);
    await h.watcher.onBeforeRedirect(
      redirect({ initiator: 'chrome-extension://another-extension' }),
    );
    expect(h.sent).toEqual([
      {
        type: NativeMessageType.NS_LOGIN_LANDING,
        payload: { host: HOST, kind: 'fetch' },
        timeoutMs: 30_000,
      },
    ]);
    await h.advance(FETCH_LANDING_MS);
    await h.watcher.onBeforeRedirect(redirect());
    expect(h.sent).toHaveLength(2);
  });

  test('two tabs landing at once are both reported and both go on', async () => {
    const h = harness({
      answer: () => ({ action: 'navigate', url: `https://${HOST}/app/center/card.nl` }),
    });
    await Promise.all([
      h.watcher.onCommitted(landing()),
      h.watcher.onCommitted({ ...landing(), tabId: 8 }),
    ]);
    expect(h.sent.map((s) => s.payload.tab_id)).toEqual([7, 8]);
    expect(h.navigated.map((n) => n.tabId).sort()).toEqual([7, 8]);
  });

  test('a tab the user moved away from the login page is not pulled back', async () => {
    const h = harness({
      answer: () => ({ action: 'navigate', url: `https://${HOST}/app/center/card.nl` }),
      tabUrl: async () => 'https://mail.example.com/inbox',
    });
    await h.watcher.onCommitted(landing());
    expect(h.sent).toHaveLength(1);
    expect(h.navigated).toEqual([]);
  });
});

describe('activity and death signals', () => {
  test('activity: 200 on the account host, not a login page, not our own request, once per 30 s', async () => {
    const h = harness();
    const done = (over: any = {}) => ({
      url: `https://${HOST}/app/center/card.nl`,
      statusCode: 200,
      type: 'main_frame',
      ...over,
    });
    await h.watcher.onCompleted(done({ initiator: OWN }));
    await h.watcher.onCompleted(done({ statusCode: 302 }));
    await h.watcher.onCompleted(
      done({ url: `https://${HOST}/app/login/secure/enterpriselogin.nl` }),
    );
    await h.watcher.onCompleted(done({ type: 'image' }));
    expect(h.sent).toEqual([]);
    await h.watcher.onCompleted(done());
    await h.watcher.onCompleted(done({ type: 'xmlhttprequest' }));
    expect(h.sent).toEqual([
      { type: NativeMessageType.NS_ACTIVITY, payload: { host: HOST }, timeoutMs: undefined },
    ]);
    await h.advance(ACTIVITY_EVERY_MS);
    await h.watcher.onCompleted(done());
    expect(h.sent).toHaveLength(2);
  });

  test('only a logout reports the session ending; role and account switches send nothing', async () => {
    const h = harness();
    const nav = (path: string) => ({ url: `https://${HOST}${path}`, frameId: 0 });
    await h.watcher.onBeforeNavigate(nav('/app/login/secure/changerole.nl?id=3'));
    await h.watcher.onBeforeNavigate(nav('/app/login/secure/changeaccount.nl'));
    await h.watcher.onBeforeNavigate(nav('/app/login/secure/chooserole.nl'));
    await h.watcher.onBeforeNavigate(nav('/app/center/card.nl'));
    expect(h.sent).toEqual([]);
    await h.watcher.onBeforeNavigate(nav('/pages/nllogoutnoback.jsp'));
    expect(h.sent.map((s) => [s.type, s.payload])).toEqual([
      [NativeMessageType.NS_SESSION_ENDING, { host: HOST, reason: 'logout' }],
    ]);
    noValues(h.sent);
  });

  test('nothing is sent while the module or the profile switch is off', async () => {
    const h = harness({ on: false });
    await h.watcher.onBeforeNavigate({
      url: `https://${HOST}/pages/nllogoutnoback.jsp`,
      frameId: 0,
    });
    await h.watcher.onCompleted({
      url: `https://${HOST}/app/center/card.nl`,
      statusCode: 200,
      type: 'main_frame',
    });
    expect(h.sent).toEqual([]);
  });
});

describe('wiring', () => {
  test('the cookie changes of an import are not taken for a new session', async () => {
    (globalThis as any).chrome.cookies = {
      set: vi.fn(async (d: any) => d),
      getAll: vi.fn(async () => []),
    };
    await writeNsCookies({
      host: HOST,
      cookies: [
        { name: 'JSESSIONID', value: VALUE, domain: HOST, path: '/', secure: true, httpOnly: true },
      ],
    });
    const h = harness();
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    expect(h.sent).toEqual([]);
  });

  test('transparent mode respects module switch, per-profile override, and bridge transparent_default', async () => {
    const store: Record<string, unknown> = {};
    (globalThis as any).chrome.storage.local.get = vi.fn(async (keys: string[]) =>
      Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
    );
    (globalThis as any).chrome.storage.local.set = vi.fn(async (o: Record<string, unknown>) =>
      Object.assign(store, o),
    );
    await applyBridgeModulesState({
      modules: [{ id: 'netsuite', title: 'NetSuite', enabled: false }],
    });
    expect(await nsTransparentEnabled()).toBe(false);

    // Bridge transparent_default: false + unset override -> false.
    await applyBridgeModulesState({
      modules: [
        {
          id: 'netsuite',
          title: 'NetSuite',
          enabled: true,
          settings: { transparent_default: false },
        },
      ],
    });
    expect(await nsTransparentEnabled()).toBe(false);
    expect(await nsTransparentExplicitOn()).toBe(false);

    // Explicit per-profile override true beats transparent_default: false.
    store.nsTransparent = true;
    expect(await nsTransparentEnabled()).toBe(true);
    expect(await nsTransparentExplicitOn()).toBe(true);

    // Bridge transparent_default: true + explicit false -> false.
    await applyBridgeModulesState({
      modules: [
        {
          id: 'netsuite',
          title: 'NetSuite',
          enabled: true,
          settings: { transparent_default: true },
        },
      ],
    });
    store.nsTransparent = false;
    expect(await nsTransparentEnabled()).toBe(false);
    expect(await nsTransparentExplicitOn()).toBe(false);

    // Unset override + bridge transparent_default: true -> true.
    delete store.nsTransparent;
    expect(await nsTransparentEnabled()).toBe(true);
  });

  test('watcher includes transparent_override only when explicitOverride is true', async () => {
    const h = harness({ explicitOverride: async () => true });
    h.watcher.onCookieChanged(changed());
    await h.advance(CHANGE_DEBOUNCE_MS);
    await h.watcher.onCommitted({
      url: `https://${HOST}/app/login/secure/enterpriselogin.nl`,
      frameId: 0,
      tabId: 3,
    });
    expect(h.sent[0].payload).toEqual({
      host: HOST,
      after_login: false,
      transparent_override: true,
    });
    expect(h.sent[1].payload).toEqual({
      host: HOST,
      kind: 'tab',
      tab_id: 3,
      transparent_override: true,
    });
  });

  test('start registers the listeners once, filtered to NetSuite account hosts', () => {
    const add = () => ({ addListener: vi.fn() });
    const chrome = (globalThis as any).chrome;
    chrome.cookies = { onChanged: add() };
    chrome.webNavigation = { onCommitted: add(), onBeforeNavigate: add() };
    chrome.webRequest = { onBeforeRedirect: add(), onCompleted: add() };
    chrome.tabs = { onRemoved: add() };
    startNsTransparent();
    startNsTransparent();
    expect(chrome.cookies.onChanged.addListener).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.onRemoved.addListener).toHaveBeenCalledTimes(1);
    expect(chrome.webNavigation.onCommitted.addListener.mock.calls[0][1]).toEqual({
      url: [{ hostSuffix: '.app.netsuite.com' }],
    });
    expect(chrome.webRequest.onCompleted.addListener.mock.calls[0][1]).toEqual({
      urls: ['https://*.app.netsuite.com/*'],
      types: ['main_frame', 'xmlhttprequest'],
    });
  });
});

describe('heal after a lost race', () => {
  const loginUrl = (target = '/app/center/card.nl?x=1') =>
    `https://${HOST}/app/login/secure/enterpriselogin.nl?c=1234567_SB2&redirect=${encodeURIComponent(target)}`;

  test('polls every 3 s on none or locked_by, heals and navigates on navigate, then stops', async () => {
    for (const reason of ['none', 'locked_by']) {
      let polls = 0;
      const h = harness({
        answer: (s) => {
          if (s.payload.poll) {
            polls += 1;
            if (polls === 3) {
              return { action: 'navigate', url: `https://${HOST}/app/center/card.nl?x=1` };
            }
          }
          return { action: 'none', reason };
        },
      });
      await h.watcher.onCommitted({ url: loginUrl(), frameId: 0, tabId: 7 });
      expect(h.sent).toHaveLength(1);
      await h.advance(HEAL_POLL_MS);
      await h.advance(HEAL_POLL_MS);
      expect(h.navigated).toEqual([]);
      await h.advance(HEAL_POLL_MS);
      expect(h.sent).toHaveLength(4);
      expect(h.sent.slice(1).map((s) => s.payload)).toEqual([
        { host: HOST, kind: 'tab', tab_id: 7, target: '/app/center/card.nl?x=1', poll: true },
        { host: HOST, kind: 'tab', tab_id: 7, target: '/app/center/card.nl?x=1', poll: true },
        { host: HOST, kind: 'tab', tab_id: 7, target: '/app/center/card.nl?x=1', poll: true },
      ]);
      expect(h.navigated).toEqual([{ tabId: 7, url: `https://${HOST}/app/center/card.nl?x=1` }]);
      await h.advance(HEAL_POLL_MS * 5);
      expect(h.sent).toHaveLength(4);
      noValues(h.sent);
    }
  });

  test('does not start watcher on several_users, probe_unknown, loop_guard, module_off, or exclusions', async () => {
    for (const reason of [
      'several_users',
      'probe_unknown',
      'loop_guard',
      'module_off',
      'account_excluded',
      'profile_excluded',
      'transparent_off',
    ]) {
      const h = harness({ answer: () => ({ action: 'none', reason }) });
      await h.watcher.onCommitted({ url: loginUrl(), frameId: 0, tabId: 7 });
      await h.advance(HEAL_POLL_MS * 5);
      expect(h.sent).toHaveLength(1);
    }
  });

  test('stops after 60 s window with no further requests', async () => {
    const h = harness({ answer: () => ({ action: 'none', reason: 'none' }) });
    await h.watcher.onCommitted({ url: loginUrl(), frameId: 0, tabId: 7 });
    for (let elapsed = 0; elapsed < HEAL_WINDOW_MS + HEAL_POLL_MS * 5; elapsed += HEAL_POLL_MS) {
      await h.advance(HEAL_POLL_MS);
    }
    const polls = h.sent.filter((s) => s.payload.poll === true);
    expect(polls).toHaveLength(20);
    noValues(h.sent);
  });

  test('stops when tab leaves login page or closes, and never navigates a tab that left in flight', async () => {
    let tabUrl = loginUrl();
    const left = harness({
      tabUrl: async () => tabUrl,
      answer: () => ({ action: 'none', reason: 'none' }),
    });
    await left.watcher.onCommitted({ url: loginUrl(), frameId: 0, tabId: 7 });
    await left.advance(HEAL_POLL_MS);
    expect(left.sent).toHaveLength(2);
    await left.watcher.onCommitted({
      url: `https://${HOST}/app/center/card.nl`,
      frameId: 0,
      tabId: 7,
    });
    await left.advance(HEAL_POLL_MS * 5);
    expect(left.sent).toHaveLength(2);

    // Tab closes via onTabRemoved.
    const closed = harness({ answer: () => ({ action: 'none', reason: 'none' }) });
    await closed.watcher.onCommitted({ url: loginUrl(), frameId: 0, tabId: 9 });
    closed.watcher.onTabRemoved(9);
    await closed.advance(HEAL_POLL_MS * 5);
    expect(closed.sent).toHaveLength(1);

    // Tab navigated elsewhere while poll request was in flight: never pulled back.
    let resolvePoll: (v: any) => void = () => undefined;
    const inflight = harness({
      tabUrl: async () => tabUrl,
      answer: (s) => {
        if (s.payload.poll) {
          return new Promise((resolve) => {
            resolvePoll = resolve;
          });
        }
        return { action: 'none', reason: 'none' };
      },
    });
    tabUrl = loginUrl();
    await inflight.watcher.onCommitted({ url: loginUrl(), frameId: 0, tabId: 11 });
    await inflight.advance(HEAL_POLL_MS);
    tabUrl = 'https://mail.example.com/inbox';
    resolvePoll({ action: 'navigate', url: `https://${HOST}/app/center/card.nl` });
    await new Promise((r) => setTimeout(r, 0));
    expect(inflight.navigated).toEqual([]);
  });

  test('one watcher per profile and account: two tabs share one timer and both navigate to their targets', async () => {
    const aliveTabs = new Set([7, 8]);
    let polls = 0;
    const h = harness({
      tabUrl: async (tabId) => (aliveTabs.has(tabId) ? loginUrl() : null),
      answer: (s) => {
        if (s.payload.poll) {
          polls += 1;
          if (polls === 2) {
            return {
              action: 'navigate',
              url: `https://${HOST}${String(s.payload.target ?? '/app/center/card.nl')}`,
            };
          }
        }
        return { action: 'none', reason: 'none' };
      },
    });
    await h.watcher.onCommitted({ url: loginUrl('/app/center/card.nl?t=1'), frameId: 0, tabId: 7 });
    await h.watcher.onCommitted({
      url: loginUrl('/app/crm/support/supportcase.nl?id=9'),
      frameId: 0,
      tabId: 8,
    });
    await h.advance(HEAL_POLL_MS);
    expect(h.sent.filter((s) => s.payload.poll === true)).toHaveLength(1);
    // Closing tab 7 keeps watching for tab 8.
    aliveTabs.delete(7);
    h.watcher.onTabRemoved(7);
    await h.advance(HEAL_POLL_MS);
    expect(h.sent.filter((s) => s.payload.poll === true)).toHaveLength(2);
    expect(h.navigated).toEqual([
      { tabId: 8, url: `https://${HOST}/app/crm/support/supportcase.nl?id=9` },
    ]);

    // When both are open and heal arrives, both navigate to their own targets.
    let polls2 = 0;
    const both = harness({
      answer: (s) => {
        if (s.payload.poll) {
          polls2 += 1;
          if (polls2 === 1) {
            return { action: 'navigate', url: `https://${HOST}/app/center/card.nl?t=1` };
          }
        }
        return { action: 'none', reason: 'none' };
      },
    });
    await both.watcher.onCommitted({
      url: loginUrl('/app/center/card.nl?t=1'),
      frameId: 0,
      tabId: 1,
    });
    await both.watcher.onCommitted({
      url: loginUrl('/app/crm/support/supportcase.nl?id=2'),
      frameId: 0,
      tabId: 2,
    });
    await both.advance(HEAL_POLL_MS);
    expect(both.navigated).toEqual([
      { tabId: 1, url: `https://${HOST}/app/center/card.nl?t=1` },
      { tabId: 2, url: `https://${HOST}/app/crm/support/supportcase.nl?id=2` },
    ]);
  });
});

describe('a borrowed session learns of a login page', () => {
  beforeEach(() => loginSeen.mockClear());

  test.each([
    ['the login page', '/app/login/secure/login.nl', true],
    ['the customer login', '/pages/customerlogin.jsp', true],
    ['the two-factor step', '/app/login/loginchallenge.nl', true],
    ['the role chooser of a live session', '/app/login/secure/chooserole.nl', false],
    ['the role switch', '/app/login/secure/changerole.nl', false],
    ['the role step after a login', '/app/login/secure/authenticaterole.nl', false],
    ['a page of the work', '/app/center/card.nl', false],
  ])('%s', async (_name, path, seen) => {
    const h = harness();
    await h.watcher.onCommitted({ url: `https://${HOST}${path}`, frameId: 0, tabId: 3 });
    expect(loginSeen.mock.calls.length > 0).toBe(seen);
  });
});
