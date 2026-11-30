/**
 * NetSuite session store message contract and formatting helpers for the popup.
 *
 * Author: Roman Chikalenko
 * Version: 1.1.0
 */

import { STORAGE_KEYS } from '@/common/constants';
import { getMessage } from '@/utils/i18n';

export const NETSUITE_MODULE_ID = 'netsuite';

export const NS_SESSION_MESSAGES = {
  LIST: 'ns_sessions_list',
  OPEN: 'ns_session_open',
} as const;

export type NsSessionMessageType = (typeof NS_SESSION_MESSAGES)[keyof typeof NS_SESSION_MESSAGES];

export const NS_SESSIONS_TIMEOUT_MS = 3000;
export const NS_SESSIONS_REFRESH_MS = 30_000;
/** The background may probe the profile's session and import a copy (up to 40 s). */
export const NS_SESSION_OPEN_TIMEOUT_MS = 45_000;

export type NsSessionState = 'live' | 'dying';

export interface NsSessionWhere {
  machine: string;
  profile: string;
}

export interface NsSessionEntry {
  account: string;
  user: string;
  role: string;
  state: NsSessionState;
  abs_expiry: number | null;
  idle_expiry: number | null;
  last_activity: number | null;
  last_where: NsSessionWhere | null;
}

export interface NsSessionsListRequest {
  type: typeof NS_SESSION_MESSAGES.LIST;
}

export type NsSessionsListResponse =
  | { ok: true; entries: NsSessionEntry[] }
  | { ok: false; code: NsSessionErrorCode };

export interface NsSessionOpenRequest {
  type: typeof NS_SESSION_MESSAGES.OPEN;
  account: string;
  /** The row's user: an account may have more than one live user. */
  user?: string;
}

/** Why an open or list failed; the popup maps each to its own text. */
export type NsSessionErrorCode =
  | 'module_off'
  | 'store_unreachable'
  | 'other_user'
  | 'could_not_check'
  | 'open_failed'
  | 'profile_excluded'
  | 'account_excluded';

export type NsSessionOpenResponse =
  | { ok: true; tabId: number }
  | { ok: false; code: NsSessionErrorCode };

export type NsSessionsFetchResult =
  | { status: 'ready'; entries: NsSessionEntry[] }
  | { status: 'unreachable'; entries: [] }
  | { status: 'excluded'; entries: [] };

export type NsSessionOpenResult =
  | { ok: true; tabId: number }
  | { ok: false; code: NsSessionErrorCode };

const ERROR_CODES: readonly NsSessionErrorCode[] = [
  'module_off',
  'store_unreachable',
  'other_user',
  'could_not_check',
  'open_failed',
  'profile_excluded',
  'account_excluded',
];

/** The message key for an error code (unknown codes read as a failed open). */
export function errorMessageKey(code: unknown): string {
  switch (code) {
    case 'module_off':
      return 'nsErrorModuleOff';
    case 'store_unreachable':
      return 'nsErrorStoreUnreachable';
    case 'other_user':
      return 'nsErrorOtherUser';
    case 'could_not_check':
      return 'nsErrorCouldNotCheck';
    case 'profile_excluded':
      return 'nsErrorProfileExcluded';
    case 'account_excluded':
      return 'nsErrorAccountExcluded';
    default:
      return 'nsSessionOpenFailed';
  }
}

/** A row's identity: an account can have several live users. */
export function sessionKey(entry: Pick<NsSessionEntry, 'account' | 'user'>): string {
  return `${entry.account}|${entry.user}`;
}

export type RuntimeSender = (message: unknown) => Promise<unknown>;

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Minimum of absolute and idle expiry timestamps (epoch ms), or null if neither is set. */
export function effectiveExpiry(
  entry: Pick<NsSessionEntry, 'abs_expiry' | 'idle_expiry'>,
): number | null {
  const abs = finiteOrNull(entry.abs_expiry);
  const idle = finiteOrNull(entry.idle_expiry);
  if (abs !== null && idle !== null) return Math.min(abs, idle);
  return abs ?? idle;
}

/** Whether the session has already reached its effective expiry timestamp. */
export function isSessionExpired(
  entry: Pick<NsSessionEntry, 'abs_expiry' | 'idle_expiry'>,
  nowMs = Date.now(),
): boolean {
  const expiry = effectiveExpiry(entry);
  return expiry !== null && expiry <= nowMs;
}

/** Split an account ID like "1234567_SB2" into base ID and sandbox suffix. */
export function splitAccountId(account: string): { base: string; suffix: string | null } {
  const idx = account.indexOf('_');
  if (idx <= 0 || idx === account.length - 1) {
    return { base: account, suffix: null };
  }
  return {
    base: account.slice(0, idx),
    suffix: account.slice(idx + 1),
  };
}

/** Format remaining time until effective expiry, e.g. "2 h 10 min". */
export function formatTimeLeft(
  entry: Pick<NsSessionEntry, 'abs_expiry' | 'idle_expiry'>,
  nowMs = Date.now(),
): string {
  const expiry = effectiveExpiry(entry);
  if (expiry === null) return '';
  const diffMs = expiry - nowMs;
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (diffMs <= 0 || totalMinutes < 1) return getMessage('nsTimeLessThanMinute');
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) {
    return getMessage('nsTimeHoursMinutes', [String(hours), String(minutes)]);
  }
  if (hours > 0) return getMessage('nsTimeHours', [String(hours)]);
  return getMessage('nsTimeMinutes', [String(minutes)]);
}

function formatRelativeAge(timestampMs: number, nowMs: number): string {
  const diffMs = Math.max(0, nowMs - timestampMs);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return getMessage('nsAgoJustNow');
  if (minutes < 60) return getMessage('nsAgoMinutes', [String(minutes)]);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return getMessage('nsAgoHours', [String(hours)]);
  return getMessage('nsAgoDays', [String(Math.floor(hours / 24))]);
}

/** Format last activity time and location, e.g. "5 min ago, server-2/bb". */
export function formatLastActivity(
  entry: Pick<NsSessionEntry, 'last_activity' | 'last_where'>,
  nowMs = Date.now(),
): string {
  const parts: string[] = [];
  const lastActivity = finiteOrNull(entry.last_activity);
  if (lastActivity !== null) {
    parts.push(formatRelativeAge(lastActivity, nowMs));
  }
  if (entry.last_where) {
    const whereParts = [entry.last_where.machine, entry.last_where.profile]
      .map((part) => (typeof part === 'string' ? part.trim() : ''))
      .filter(Boolean);
    if (whereParts.length > 0) {
      parts.push(whereParts.join('/'));
    }
  }
  return parts.join(', ');
}

/** Extract only the allowed session fields so unexpected payload keys are dropped. */
export function sanitizeEntry(raw: unknown): NsSessionEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.account !== 'string' || !item.account.trim()) return null;
  const state: NsSessionState = item.state === 'dying' ? 'dying' : 'live';
  let lastWhere: NsSessionWhere | null = null;
  if (item.last_where && typeof item.last_where === 'object') {
    const where = item.last_where as Record<string, unknown>;
    const machine = typeof where.machine === 'string' ? where.machine : '';
    const profile = typeof where.profile === 'string' ? where.profile : '';
    if (machine || profile) {
      lastWhere = { machine, profile };
    }
  }
  return {
    account: item.account,
    user: typeof item.user === 'string' ? item.user : '',
    role: typeof item.role === 'string' ? item.role : '',
    state,
    abs_expiry: finiteOrNull(item.abs_expiry),
    idle_expiry: finiteOrNull(item.idle_expiry),
    last_activity: finiteOrNull(item.last_activity),
    last_where: lastWhere,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('timeout'));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Query the background for live NetSuite sessions with a strict timeout. */
export async function fetchNsSessions(
  sendMessage: RuntimeSender,
  timeoutMs = NS_SESSIONS_TIMEOUT_MS,
  nowMs = Date.now(),
): Promise<NsSessionsFetchResult> {
  try {
    const raw = await withTimeout(
      Promise.resolve(sendMessage({ type: NS_SESSION_MESSAGES.LIST })),
      timeoutMs,
    );
    if (!raw || typeof raw !== 'object') {
      return { status: 'unreachable', entries: [] };
    }
    const response = raw as { ok?: unknown; code?: unknown; entries?: unknown };
    if (response.ok !== true) {
      if (response.code === 'profile_excluded') {
        return { status: 'excluded', entries: [] };
      }
      return { status: 'unreachable', entries: [] };
    }
    if (!Array.isArray(response.entries)) {
      return { status: 'unreachable', entries: [] };
    }
    const entries = response.entries
      .map(sanitizeEntry)
      .filter(
        (entry): entry is NsSessionEntry => entry !== null && !isSessionExpired(entry, nowMs),
      );
    return { status: 'ready', entries };
  } catch {
    return { status: 'unreachable', entries: [] };
  }
}

/** Ask the background to open an already logged-in tab for a NetSuite account and user. */
export async function openNsSession(
  account: string,
  user: string,
  sendMessage: RuntimeSender,
  timeoutMs = NS_SESSION_OPEN_TIMEOUT_MS,
): Promise<NsSessionOpenResult> {
  try {
    const raw = await withTimeout(
      Promise.resolve(
        sendMessage({ type: NS_SESSION_MESSAGES.OPEN, account, ...(user ? { user } : {}) }),
      ),
      timeoutMs,
    );
    const response = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (response.ok === true && typeof response.tabId === 'number') {
      return { ok: true, tabId: response.tabId };
    }
    const code = ERROR_CODES.includes(response.code as NsSessionErrorCode)
      ? (response.code as NsSessionErrorCode)
      : 'open_failed';
    return { ok: false, code };
  } catch {
    return { ok: false, code: 'open_failed' };
  }
}

export interface StorageAreaLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

/** Effective transparent state: per-profile override wins; when unset, bridge default applies. */
export function effectiveTransparent(
  profileOverride: boolean | null | undefined,
  bridgeDefault: boolean | null | undefined,
): boolean {
  if (typeof profileOverride === 'boolean') return profileOverride;
  return bridgeDefault !== false;
}

/** Extract netsuite transparent_default from the module list returned by the background. */
export function bridgeTransparentDefault(
  modules: readonly { id: string; settings?: Record<string, unknown> }[],
): boolean {
  const ns = modules.find((m) => m.id === NETSUITE_MODULE_ID);
  return ns?.settings?.transparent_default !== false;
}

/** Read this profile's nsTransparent override from storage, or null when unset. */
export async function readNsTransparentOverride(
  storage: Pick<StorageAreaLike, 'get'>,
): Promise<boolean | null> {
  try {
    const stored = await storage.get([STORAGE_KEYS.NS_TRANSPARENT]);
    const val = stored?.[STORAGE_KEYS.NS_TRANSPARENT];
    return typeof val === 'boolean' ? val : null;
  } catch {
    return null;
  }
}

/** Persist this profile's nsTransparent override in storage. */
export async function writeNsTransparentOverride(
  storage: Pick<StorageAreaLike, 'set'>,
  enabled: boolean,
): Promise<void> {
  await storage.set({ [STORAGE_KEYS.NS_TRANSPARENT]: enabled });
}
