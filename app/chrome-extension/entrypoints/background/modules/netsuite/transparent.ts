/**
 * NetSuite session store, transparent mode, extension side: watch this
 * profile's NetSuite account hosts and tell the bridge what happened, by host
 * only. The bridge reads or writes the cookies through the typed requests in
 * cookies.ts; no cookie value is ever part of these reports.
 *
 * - a new JSESSIONID (not one this extension imported) -> ns_session_changed
 * - a tab or a background request landing on the account's login page ->
 *   ns_login_landing; a tab is then sent where it was going
 * - the account answering normally -> ns_activity (the bridge throttles)
 * - a logout starting -> ns_session_ending (a role or account switch reports
 *   nothing: the next publish replaces the store's entry)
 */

import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { STORAGE_KEYS } from '@/common/constants';
import { askBridge, onBridgeReady } from '../../bridge-channel';
import { moduleExplicitlyOn, moduleSetting } from '../../extension-module';
import { ACCOUNT_HOST, ownWriteRecent } from './cookies';
import { noteLoginSeen } from './share';

export const CHANGE_DEBOUNCE_MS = 1_000;
/** ns_session_changed at most this often per host (a later change waits, it is not dropped). */
export const CHANGE_MIN_INTERVAL_MS = 10_000;
/** A login step this recent makes a new session a fresh login (login_at). */
export const LOGIN_STEP_WINDOW_MS = 60_000;
/** A tab landing on the login page again this soon, after an answer of none, is not reported. */
export const LANDING_REPEAT_MS = 10_000;
/** Background requests: one landing report per host in this window. */
export const FETCH_LANDING_MS = 60_000;
/** Activity: at most one report per host in this window (the bridge throttles further). */
export const ACTIVITY_EVERY_MS = 30_000;
export const LANDING_TIMEOUT_MS = 30_000;
/** The bridge may wait up to 15 s for a tab to tell the user before it publishes. */
export const CHANGE_TIMEOUT_MS = 45_000;
/** Heal watcher: poll the store this often for up to HEAL_WINDOW_MS after losing a race. */
export const HEAL_POLL_MS = 3_000;
export const HEAL_WINDOW_MS = 60_000;

const LOGIN_PATH = /\/app\/login\/|\/pages\/customerlogin|loginchallenge|\/next\/app\/login\//i;
const LANDING_PATH =
  /^\/app\/login\/secure\/(loginrouter|enterpriselogin)\.nl$|^\/pages\/customerlogin/i;
const ROLE_PAGE_PATH = /chooserole|changerole|authenticaterole/i;
const LOGIN_STEP_PATH = /authenticaterole\.nl$|loginchallenge/i;
const LOGOUT_PATH = /nllogoutnoback\.jsp$|\/logout\.nl$|customerlogout/i;

export interface NsWatchEnv {
  /** The netsuite module is on (the bridge said so) and this profile did not switch it off. */
  enabled(): Promise<boolean>;
  /** True when this profile explicitly opted in via nsTransparent: true. */
  explicitOverride?(): Promise<boolean>;
  ask(type: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  navigate(tabId: number, url: string): Promise<void>;
  /** The tab's current URL (null when it is gone). */
  tabUrl(tabId: number): Promise<string | null>;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** This extension's own origin: its own requests (the session probe) are not reports. */
  ownOrigin: string;
  /** Called when the bridge is back (reconnected, module state pushed). */
  onBridgeReady?(listener: () => void): void;
}

function parse(url: string | undefined): URL | null {
  try {
    return url ? new URL(url) : null;
  } catch {
    return null;
  }
}

function accountHostOf(url: URL | null): string | null {
  if (!url || url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  return ACCOUNT_HOST.test(host) ? host : null;
}

function isOnLoginLanding(url: URL | null, host: string): boolean {
  return (
    !!url &&
    accountHostOf(url) === host &&
    LOGIN_PATH.test(url.pathname) &&
    !LOGIN_STEP_PATH.test(url.pathname)
  );
}

function healTabUrl(host: string, target: string | undefined): string {
  const path =
    typeof target === 'string' &&
    target.startsWith('/') &&
    !target.startsWith('//') &&
    !/[\s\\]/.test(target) &&
    !LOGIN_PATH.test(target.split('?')[0])
      ? target
      : '/app/center/card.nl';
  return `https://${host}${path}`;
}

export class NsWatcher {
  private readonly pendingChange = new Map<string, unknown>();
  private readonly loginSteps = new Map<string, number>();
  private readonly lastChangeSent = new Map<string, number>();
  private readonly lastChangeNoSession = new Set<string>();
  private readonly deferredChange = new Set<string>();
  /** Per host: one watcher polling the store after tabs lost a race on the login page. */
  private readonly healWatchers = new Map<
    string,
    { tabs: Map<number, string | undefined>; deadline: number; timer: unknown; inFlight: boolean }
  >();
  /** Per host and tab: when the last landing was answered, whether it navigated, or in flight. */
  private readonly landings = new Map<
    string,
    { at: number; inFlight: boolean; navigated: boolean }
  >();
  private readonly fetchLandings = new Map<string, number>();
  private readonly activity = new Map<string, number>();

  /** Hosts whose session change could not be delivered: sent once more when the bridge is back. */
  private readonly retryWhenReady = new Map<string, boolean>();

  constructor(private readonly env: NsWatchEnv) {
    env.onBridgeReady?.(() => {
      for (const [host, afterLogin] of [...this.retryWhenReady]) {
        this.retryWhenReady.delete(host);
        void this.sendChange(host, afterLogin, true);
      }
    });
  }

  private async withOverride(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if ((await this.env.explicitOverride?.()) === true) {
      return { ...payload, transparent_override: true };
    }
    return payload;
  }

  /**
   * Deliver a session change. When it cannot be delivered (no bridge, a
   * closed socket, the module state not pushed yet after a reconnect) it is
   * kept and sent once more when the bridge is back; a second failure drops it.
   */
  private async sendChange(host: string, afterLogin: boolean, retry = false): Promise<void> {
    if (!(await this.env.enabled())) {
      this.lastChangeSent.delete(host);
      this.lastChangeNoSession.delete(host);
      if (!retry) {
        this.retryWhenReady.set(host, afterLogin || (this.retryWhenReady.get(host) ?? false));
      }
      return;
    }
    let answer: any;
    let delivered = false;
    try {
      answer = await this.env.ask(
        NativeMessageType.NS_SESSION_CHANGED,
        await this.withOverride({ host, after_login: afterLogin }),
        CHANGE_TIMEOUT_MS,
      );
      delivered = true;
    } catch (err: any) {
      delivered = !/not connected|connection closed|did not answer/i.test(
        String(err?.message ?? err),
      );
    }
    if (delivered) {
      this.retryWhenReady.delete(host);
      if (answer?.state === 'no_session') {
        this.lastChangeNoSession.add(host);
      } else {
        this.lastChangeNoSession.delete(host);
      }
      if (answer?.state === 'published' || answer?.state === 'unchanged') {
        this.stopHealWatch(host);
      }
      return;
    }
    // Not delivered: it must not hold the cooldown interval either.
    this.lastChangeSent.delete(host);
    this.lastChangeNoSession.delete(host);
    if (!retry) {
      this.retryWhenReady.set(host, afterLogin || (this.retryWhenReady.get(host) ?? false));
    }
  }

  private releaseChangeCooldown(host: string): void {
    this.lastChangeSent.delete(host);
    this.lastChangeNoSession.delete(host);
    if (this.deferredChange.delete(host)) {
      this.scheduleChange(host, CHANGE_DEBOUNCE_MS);
    }
  }

  private stopHealWatch(host: string): void {
    const watcher = this.healWatchers.get(host);
    if (!watcher) return;
    if (watcher.timer !== undefined) this.env.clearTimer(watcher.timer);
    this.healWatchers.delete(host);
  }

  private dropWatchedTab(tabId: number, keepHost?: string): void {
    for (const [host, watcher] of [...this.healWatchers]) {
      if (host === keepHost) continue;
      if (watcher.tabs.delete(tabId) && watcher.tabs.size === 0) {
        this.stopHealWatch(host);
      }
    }
  }

  onTabRemoved(tabId: number): void {
    this.dropWatchedTab(tabId);
  }

  private async startHealWatch(
    host: string,
    tabId: number,
    target: string | undefined,
  ): Promise<void> {
    const current = parse((await this.env.tabUrl(tabId).catch(() => null)) ?? undefined);
    if (!isOnLoginLanding(current, host)) return;
    const existing = this.healWatchers.get(host);
    const deadline = this.env.now() + HEAL_WINDOW_MS;
    if (existing) {
      existing.tabs.set(tabId, target);
      existing.deadline = deadline;
      return;
    }
    const watcher = {
      tabs: new Map<number, string | undefined>([[tabId, target]]),
      deadline,
      timer: undefined as unknown,
      inFlight: false,
    };
    this.healWatchers.set(host, watcher);
    watcher.timer = this.env.setTimer(() => {
      void this.tickHealWatch(host);
    }, HEAL_POLL_MS);
  }

  private async tickHealWatch(host: string): Promise<void> {
    const watcher = this.healWatchers.get(host);
    if (!watcher || watcher.inFlight) return;
    watcher.timer = undefined;
    if (this.env.now() > watcher.deadline) {
      this.stopHealWatch(host);
      return;
    }
    if (!(await this.env.enabled())) {
      this.stopHealWatch(host);
      return;
    }
    watcher.inFlight = true;
    try {
      for (const tabId of [...watcher.tabs.keys()]) {
        const current = parse((await this.env.tabUrl(tabId).catch(() => null)) ?? undefined);
        if (!isOnLoginLanding(current, host)) {
          watcher.tabs.delete(tabId);
        }
      }
      if (this.healWatchers.get(host) !== watcher) return;
      if (watcher.tabs.size === 0) {
        this.stopHealWatch(host);
        return;
      }
      const firstEntry = watcher.tabs.entries().next().value;
      if (!firstEntry) {
        this.stopHealWatch(host);
        return;
      }
      const [firstTabId, firstTarget] = firstEntry;
      const answer = await this.send(
        NativeMessageType.NS_LOGIN_LANDING,
        {
          host,
          kind: 'tab',
          tab_id: firstTabId,
          ...(firstTarget ? { target: firstTarget } : {}),
          poll: true,
        },
        LANDING_TIMEOUT_MS,
      );
      if (this.healWatchers.get(host) !== watcher) return;
      if (answer?.action === 'navigate') {
        const go = parse(answer.url);
        const validGo = !!go && go.hostname.toLowerCase() === host && go.protocol === 'https:';
        const tabs = [...watcher.tabs.entries()];
        this.stopHealWatch(host);
        if (!validGo) return;
        for (const [tabId, target] of tabs) {
          const current = parse((await this.env.tabUrl(tabId).catch(() => null)) ?? undefined);
          if (!isOnLoginLanding(current, host)) continue;
          const dest = tabId === firstTabId ? go!.toString() : healTabUrl(host, target);
          this.landings.set(`${host}|${tabId}`, {
            at: this.env.now(),
            inFlight: false,
            navigated: true,
          });
          await this.env.navigate(tabId, dest).catch(() => undefined);
        }
        return;
      }
      if (
        answer?.action === 'none' &&
        (answer.reason === 'none' || answer.reason === 'locked_by')
      ) {
        const remaining = watcher.deadline - this.env.now();
        if (remaining > 0) {
          watcher.timer = this.env.setTimer(
            () => {
              void this.tickHealWatch(host);
            },
            Math.min(HEAL_POLL_MS, remaining),
          );
        } else {
          this.stopHealWatch(host);
        }
        return;
      }
      this.stopHealWatch(host);
    } finally {
      watcher.inFlight = false;
    }
  }

  private async send(type: string, payload: Record<string, unknown>, timeoutMs?: number) {
    if (!(await this.env.enabled())) return null;
    try {
      return await this.env.ask(type, await this.withOverride(payload), timeoutMs);
    } catch {
      // No bridge, an older bridge or the module off there: the page works as without the store.
      return null;
    }
  }

  onCookieChanged(info: {
    removed: boolean;
    cause: string;
    cookie: { name: string; domain: string };
  }) {
    if (info.removed || info.cause !== 'explicit' || info.cookie?.name !== 'JSESSIONID') return;
    const host = String(info.cookie.domain || '')
      .replace(/^\./, '')
      .toLowerCase();
    if (!ACCOUNT_HOST.test(host) || ownWriteRecent(host, this.env.now())) return;
    this.scheduleChange(host, CHANGE_DEBOUNCE_MS);
  }

  private scheduleChange(host: string, delay: number) {
    const previous = this.pendingChange.get(host);
    if (previous !== undefined) this.env.clearTimer(previous);
    this.pendingChange.set(
      host,
      this.env.setTimer(() => {
        this.pendingChange.delete(host);
        const now = this.env.now();
        const sent = this.lastChangeSent.get(host);
        if (sent !== undefined && now - sent < CHANGE_MIN_INTERVAL_MS) {
          // Too soon after the last report: report the latest state later.
          this.deferredChange.add(host);
          this.scheduleChange(host, CHANGE_MIN_INTERVAL_MS - (now - sent));
          return;
        }
        this.deferredChange.delete(host);
        this.lastChangeSent.set(host, now);
        const step = this.loginSteps.get(host);
        const afterLogin = step !== undefined && now - step < LOGIN_STEP_WINDOW_MS;
        void this.sendChange(host, afterLogin);
      }, delay),
    );
  }

  async onCommitted(details: { url: string; frameId: number; tabId: number }) {
    if (details.frameId !== 0) return;
    const url = parse(details.url);
    const host = accountHostOf(url);
    if (!host || !url || !isOnLoginLanding(url, host)) {
      this.dropWatchedTab(details.tabId);
    } else {
      this.dropWatchedTab(details.tabId, host);
    }
    if (!host || !url) return;
    // A borrowed session in this profile learns that a person is logging in (see share.ts).
    // The role pages belong to a live session, not to a login.
    if (
      (LOGIN_PATH.test(url.pathname) || LOGIN_STEP_PATH.test(url.pathname)) &&
      !ROLE_PAGE_PATH.test(url.pathname)
    ) {
      void noteLoginSeen(host).catch(() => undefined);
    }
    if (LOGIN_STEP_PATH.test(url.pathname)) {
      this.loginSteps.set(host, this.env.now());
      this.releaseChangeCooldown(host);
      return;
    }
    if (!LOGIN_PATH.test(url.pathname) && this.lastChangeNoSession.has(host)) {
      this.releaseChangeCooldown(host);
    }
    if (!LANDING_PATH.test(url.pathname)) return;
    const now = this.env.now();
    const key = `${host}|${details.tabId}`;
    const last = this.landings.get(key);
    if (last?.inFlight) return;
    // Right after an answer of none the bridge would say none again; after a
    // navigation it must hear the landing (a bounce: the import did not hold).
    if (last && !last.navigated && now - last.at < LANDING_REPEAT_MS) return;
    this.landings.set(key, { at: now, inFlight: true, navigated: false });
    const target = url.searchParams.get('redirect');
    const answer = await this.send(
      NativeMessageType.NS_LOGIN_LANDING,
      { host, kind: 'tab', tab_id: details.tabId, ...(target ? { target } : {}) },
      LANDING_TIMEOUT_MS,
    );
    const go = answer?.action === 'navigate' ? parse(answer.url) : null;
    let navigated = !!go && go.hostname.toLowerCase() === host && go.protocol === 'https:';
    if (navigated) {
      // Only a tab still on this host's login page is moved: the user may have gone elsewhere.
      const current = parse((await this.env.tabUrl(details.tabId).catch(() => null)) ?? undefined);
      navigated = !!current && accountHostOf(current) === host && LOGIN_PATH.test(current.pathname);
    }
    this.landings.set(key, { at: this.env.now(), inFlight: false, navigated });
    if (navigated) {
      this.stopHealWatch(host);
      await this.env.navigate(details.tabId, go!.toString()).catch(() => undefined);
    } else if (
      answer?.action === 'none' &&
      (answer.reason === 'none' || answer.reason === 'locked_by')
    ) {
      await this.startHealWatch(host, details.tabId, target ?? undefined);
    }
  }

  async onBeforeNavigate(details: { url: string; frameId: number }) {
    if (details.frameId !== 0) return;
    const url = parse(details.url);
    const host = accountHostOf(url);
    if (!host || !url) return;
    // Only a logout ends the session for every machine; a switch reports nothing.
    if (!LOGOUT_PATH.test(url.pathname)) return;
    await this.send(NativeMessageType.NS_SESSION_ENDING, { host, reason: 'logout' });
  }

  async onBeforeRedirect(details: {
    url: string;
    redirectUrl: string;
    type: string;
    initiator?: string;
  }) {
    // Background requests only: a tab's or a frame's own navigation is a landing
    // in onCommitted, and images and scripts say nothing.
    if (details.type !== 'xmlhttprequest') return;
    if (details.initiator && details.initiator.startsWith(this.env.ownOrigin)) return;
    const to = parse(details.redirectUrl);
    const host = accountHostOf(to);
    if (!host || !to || !LANDING_PATH.test(to.pathname)) return;
    const now = this.env.now();
    const last = this.fetchLandings.get(host);
    if (last !== undefined && now - last < FETCH_LANDING_MS) return;
    this.fetchLandings.set(host, now);
    await this.send(
      NativeMessageType.NS_LOGIN_LANDING,
      { host, kind: 'fetch' },
      LANDING_TIMEOUT_MS,
    );
  }

  async onCompleted(details: {
    url: string;
    statusCode: number;
    type: string;
    initiator?: string;
  }) {
    if (details.statusCode !== 200) return;
    if (details.type !== 'main_frame' && details.type !== 'xmlhttprequest') return;
    if (details.initiator && details.initiator.startsWith(this.env.ownOrigin)) return;
    const url = parse(details.url);
    const host = accountHostOf(url);
    if (!host || !url || LOGIN_PATH.test(url.pathname)) return;
    const now = this.env.now();
    const last = this.activity.get(host);
    if (last !== undefined && now - last < ACTIVITY_EVERY_MS) return;
    this.activity.set(host, now);
    await this.send(NativeMessageType.NS_ACTIVITY, { host });
  }
}

/** Whether transparent mode may act in this profile now. */
export async function nsTransparentEnabled(): Promise<boolean> {
  if (!(await moduleExplicitlyOn('netsuite'))) return false;
  try {
    const stored = await chrome.storage.local.get([STORAGE_KEYS.NS_TRANSPARENT]);
    const override = stored?.[STORAGE_KEYS.NS_TRANSPARENT];
    if (typeof override === 'boolean') return override;
  } catch {
    /* fall through to bridge default */
  }
  try {
    return (await moduleSetting('netsuite', 'transparent_default')) !== false;
  } catch {
    return true;
  }
}

/** True only when this profile explicitly opted into transparent mode (nsTransparent: true). */
export async function nsTransparentExplicitOn(): Promise<boolean> {
  try {
    const stored = await chrome.storage.local.get([STORAGE_KEYS.NS_TRANSPARENT]);
    return stored?.[STORAGE_KEYS.NS_TRANSPARENT] === true;
  } catch {
    return false;
  }
}

let started = false;

/** Register the listeners once, at service worker start. */
export function startNsTransparent(): void {
  if (started) return;
  started = true;
  const watcher = new NsWatcher({
    enabled: nsTransparentEnabled,
    explicitOverride: nsTransparentExplicitOn,
    ask: (type, payload, timeoutMs) => askBridge(type, payload, timeoutMs),
    navigate: async (tabId, url) => {
      await chrome.tabs.update(tabId, { url });
    },
    tabUrl: async (tabId) => {
      const tab = await chrome.tabs.get(tabId);
      return tab?.url ?? tab?.pendingUrl ?? null;
    },
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    ownOrigin: `chrome-extension://${chrome.runtime.id}`,
    onBridgeReady: (listener) => {
      onBridgeReady(listener);
    },
  });
  const netsuite = [{ hostSuffix: '.app.netsuite.com' }];
  chrome.cookies?.onChanged.addListener((info) => watcher.onCookieChanged(info as any));
  chrome.webNavigation?.onCommitted.addListener((d) => void watcher.onCommitted(d), {
    url: netsuite,
  });
  chrome.webNavigation?.onBeforeNavigate.addListener((d) => void watcher.onBeforeNavigate(d), {
    url: netsuite,
  });
  chrome.webRequest?.onBeforeRedirect.addListener((d) => void watcher.onBeforeRedirect(d as any), {
    urls: ['https://*.app.netsuite.com/*'],
  });
  chrome.webRequest?.onCompleted.addListener((d) => void watcher.onCompleted(d as any), {
    urls: ['https://*.app.netsuite.com/*'],
    types: ['main_frame', 'xmlhttprequest'],
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => watcher.onTabRemoved(tabId));
}
