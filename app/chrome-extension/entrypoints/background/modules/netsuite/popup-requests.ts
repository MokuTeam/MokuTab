/**
 * The popup's NetSuite sessions section, background side: the list of live
 * sessions in the store, and a click that opens one in this profile, logged
 * in. Both go to the bridge as typed requests; the import itself runs between
 * the bridge and this extension (cookies.ts). No cookie value is part of any
 * message here: the replies carry account metadata, a URL or a short code.
 *
 * Failure codes the popup maps to its own text: module_off, store_unreachable,
 * other_user, could_not_check, open_failed.
 *
 * Message contract: entrypoints/popup/ns-sessions.ts.
 */

import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { askBridge } from '../../bridge-channel';
import { moduleExplicitlyOn } from '../../extension-module';
import { ACCOUNT_HOST } from './cookies';
import { createShareKey, retryShareKey, limitShareKey, shareMarkers } from './share';

export const NS_POPUP_LIST_MESSAGE = 'ns_sessions_list';
export const NS_POPUP_OPEN_MESSAGE = 'ns_session_open';
/** Sessions teammates offered to this profile, and the key a person asks for one of them. */
export const NS_POPUP_SHARE_LIST_MESSAGE = 'ns_share_list';
export const NS_POPUP_SHARE_KEY_MESSAGE = 'ns_share_key';
export const NS_POPUP_SHARE_RETURN_MESSAGE = 'ns_share_return';
/** The popup waits 3 s for the list; the bridge gets a little less. */
export const LIST_TIMEOUT_MS = 2_800;
/**
 * Sending the key: the bridge's store call may take 4 s, and a key that is given up on while the
 * store already has it would make a retry send a second one for the same take.
 */
export const KEY_TIMEOUT_MS = 8_000;
/**
 * An open may read the profile's cookies, probe its session (up to 12 s) and
 * import the store's copy; the popup waits a little longer than this.
 */
export const OPEN_TIMEOUT_MS = 40_000;

export type NsPopupCode =
  | 'module_off'
  | 'store_unreachable'
  | 'other_user'
  | 'could_not_check'
  | 'open_failed'
  | 'profile_excluded'
  | 'account_excluded';
const CODES = new Set<string>([
  'module_off',
  'store_unreachable',
  'other_user',
  'could_not_check',
  'open_failed',
  'profile_excluded',
  'account_excluded',
]);

export interface NsPopupEnv {
  moduleOn(): Promise<boolean>;
  ask(type: string, payload: Record<string, unknown>, timeoutMs: number): Promise<any>;
  openTab(url: string): Promise<number | undefined>;
  /** This extension's own pages (the popup), the only senders answered. */
  fromOwnPage(sender: chrome.runtime.MessageSender): boolean;
}

type Reply = { ok: true; [key: string]: unknown } | { ok: false; code: NsPopupCode };

const fail = (code: NsPopupCode): Reply => ({ ok: false, code });
const codeOf = (value: unknown, fallback: NsPopupCode): NsPopupCode =>
  typeof value === 'string' && CODES.has(value) ? (value as NsPopupCode) : fallback;

/** Whether a message comes from one of this extension's own pages, not a tab or another origin. */
export function isOwnPage(
  sender: chrome.runtime.MessageSender | undefined,
  extensionId: string,
  ownOrigin: string,
): boolean {
  return (
    !!sender &&
    sender.id === extensionId &&
    !sender.tab &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(ownOrigin)
  );
}

/** The URL the popup's new tab may open: https on an account host, rebuilt from origin and path. */
export function openableUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !ACCOUNT_HOST.test(parsed.hostname) || parsed.port) {
      return null;
    }
    return parsed.origin + parsed.pathname;
  } catch {
    return null;
  }
}

/** The answer to one popup message, or null when the message is not ours. */
export async function handleNsPopupMessage(
  message: any,
  sender: chrome.runtime.MessageSender,
  env: NsPopupEnv,
): Promise<Reply | null> {
  const type = message?.type;
  if (
    type === NS_POPUP_SHARE_LIST_MESSAGE ||
    type === NS_POPUP_SHARE_KEY_MESSAGE ||
    type === NS_POPUP_SHARE_RETURN_MESSAGE
  ) {
    return handleShareMessage(type, message, sender, env);
  }
  if (type !== NS_POPUP_LIST_MESSAGE && type !== NS_POPUP_OPEN_MESSAGE) return null;
  if (!env.fromOwnPage(sender)) return fail('open_failed');
  if (!(await env.moduleOn())) return fail('module_off');
  if (type === NS_POPUP_LIST_MESSAGE) {
    try {
      const data = await env.ask(NativeMessageType.NS_POPUP_LIST, {}, LIST_TIMEOUT_MS);
      if (data?.ok === true && Array.isArray(data.entries))
        return { ok: true, entries: data.entries };
      return fail(codeOf(data?.code, 'store_unreachable'));
    } catch {
      return fail('store_unreachable');
    }
  }
  const account = typeof message?.account === 'string' ? message.account.trim() : '';
  if (!account) return fail('open_failed');
  const user =
    typeof message?.user === 'string' && message.user.trim() ? message.user.trim() : null;
  try {
    const data = await env.ask(
      NativeMessageType.NS_POPUP_OPEN,
      user ? { account, user } : { account },
      OPEN_TIMEOUT_MS,
    );
    if (data?.ok !== true) return fail(codeOf(data?.code, 'open_failed'));
    const url = openableUrl(data.url);
    if (!url) return fail('open_failed');
    const tabId = await env.openTab(url);
    return typeof tabId === 'number' ? { ok: true, tabId } : fail('open_failed');
  } catch {
    return fail('store_unreachable');
  }
}

/**
 * Team sharing in the popup. The list carries metadata only. The one-time key
 * is made here and only for a message from this extension's own page, i.e. a
 * click by a person; the bridge never asks for one. The reply carries the
 * public half's short code, which the person compares with the board's.
 */
async function handleShareMessage(
  type: string,
  message: any,
  sender: chrome.runtime.MessageSender,
  env: NsPopupEnv,
): Promise<Reply> {
  if (!env.fromOwnPage(sender)) return fail('open_failed');
  if (!(await env.moduleOn())) return fail('module_off');
  try {
    if (type === NS_POPUP_SHARE_LIST_MESSAGE) {
      const data = await env.ask(NativeMessageType.NS_SHARE_PENDING, {}, LIST_TIMEOUT_MS);
      if (data?.ok !== true || !Array.isArray(data.pending)) return fail('store_unreachable');
      // The take's own end: the key goes with it, so a code on screen is never a dead one.
      for (const take of data.pending) {
        if (typeof take?.take_id === 'string' && typeof take?.expires_in_ms === 'number') {
          limitShareKey(take.take_id, take.expires_in_ms);
        }
      }
      return { ok: true, pending: data.pending, borrowed: await shareMarkers() };
    }
    if (type === NS_POPUP_SHARE_RETURN_MESSAGE) {
      const account = typeof message?.account === 'string' ? message.account.trim() : '';
      if (!account) return fail('open_failed');
      const data = await env.ask(NativeMessageType.NS_SHARE_RETURN, { account }, OPEN_TIMEOUT_MS);
      return data?.ok === true
        ? { ok: true, erased: data.erased, reported: data.reported === true }
        : fail('store_unreachable');
    }
    const takeId = message?.take_id;
    const made = await createShareKey(takeId);
    const sent = await env
      .ask(NativeMessageType.NS_SHARE_KEY, { take_id: made.take_id, pub: made.pub }, KEY_TIMEOUT_MS)
      .catch(() => null);
    if (sent?.ok === true) return { ok: true, code: made.code };
    // An answer can be lost after the store has accepted the key. It accepts the same key again.
    retryShareKey(made.take_id);
    return fail('store_unreachable');
  } catch {
    return fail('open_failed');
  }
}

const liveEnv: NsPopupEnv = {
  moduleOn: () => moduleExplicitlyOn('netsuite'),
  ask: (type, payload, timeoutMs) => askBridge(type, payload, timeoutMs),
  openTab: async (url) => (await chrome.tabs.create({ url, active: true })).id,
  fromOwnPage: (sender) => isOwnPage(sender, chrome.runtime.id, chrome.runtime.getURL('')),
};

let started = false;

/** Answer the popup's ns_sessions_list and ns_session_open messages. */
export function startNsPopup(env: NsPopupEnv = liveEnv): void {
  if (started) return;
  started = true;
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message?.type;
    if (
      type !== NS_POPUP_LIST_MESSAGE &&
      type !== NS_POPUP_OPEN_MESSAGE &&
      type !== NS_POPUP_SHARE_LIST_MESSAGE &&
      type !== NS_POPUP_SHARE_KEY_MESSAGE &&
      type !== NS_POPUP_SHARE_RETURN_MESSAGE
    ) {
      return false;
    }
    void handleNsPopupMessage(message, sender, env)
      .catch((): Reply => fail('open_failed'))
      .then((reply) => sendResponse(reply));
    return true;
  });
}
