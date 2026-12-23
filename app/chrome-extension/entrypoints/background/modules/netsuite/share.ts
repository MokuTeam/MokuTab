/**
 * Team sharing, recipient side (design 2.3 steps 7-8, 2.5, 6.2). A teammate's
 * NetSuite session reaches this profile as one ciphertext that only this
 * extension can open; the bridge and the board never hold the values.
 *
 *  - one-time key: made only when a person asks in the popup, kept in memory
 *    (a restart of the worker drops it and the take is retried), never
 *    exported; a short code derived from the public key lets the person compare
 *    it with the board before confirming there;
 *  - import: decrypt, check that account and user in the blob are the grant's
 *    (an empty user is a mismatch), never overwrite a session that is not ours,
 *    write the cookies and keep a marker without values;
 *  - erase: remove every cookie of the account host and read again.
 *
 * The cipher: ECDH P-256 with an ephemeral board key, HKDF-SHA256, AES-256-GCM,
 * context `ns-share-v1\n<take_id>`. Nothing here logs or returns a value.
 */

import {
  ACCOUNT_HOST,
  markOwnCookieActivity,
  probeNsSession,
  sessionFp,
  writeNsCookies,
} from './cookies';
import type { NsCookie } from './cookies';

export const SHARE_MARKER_KEY = 'nsShareMarkers';
/** As long as a take lives at the session store (2 minutes): a code on screen is never a dead one. */
export const KEY_TTL_MS = 2 * 60_000;
const CONTEXT = 'ns-share-v1';
const MAX_ACCOUNT_COOKIES = 64;

export type Erased = 'yes' | 'no' | 'unknown' | 'not_written';

export interface ShareMarker {
  account: string;
  user: string;
  grant_id: string;
  take_ids: string[];
  gen: number | string;
  /** First 8 hex of the SHA-256 of the borrowed JSESSIONID (never the value): tells it from a later login. */
  fp?: string;
  /** Absolute deadline survives cookie replacement and worker restart. */
  endsAt?: number;
  /** Everything of this lease was erased here; the board has not confirmed the report yet. */
  erased?: true;
}

interface OneTimeKey {
  privateKey: CryptoKey;
  pub: string;
  created: number;
  retry?: boolean;
  /** The session store said the take ends then: the key goes with it. */
  expires?: number;
}

const keys = new Map<string, OneTimeKey>();

export function forgetShareKeys(): void {
  keys.clear();
}

/** The take lives `ms` more at the session store: the key (and with it the code) ends then. */
export function limitShareKey(takeId: string, ms: number, now: number = Date.now()): void {
  const key = keys.get(takeId);
  if (!key || !Number.isFinite(ms)) return;
  const end = now + Math.max(0, ms);
  key.expires = key.expires === undefined ? end : Math.min(key.expires, end);
  if (key.expires <= now) keys.delete(takeId);
}

export function retryShareKey(takeId: string): void {
  const key = keys.get(takeId);
  if (key) key.retry = true;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64u(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64u(text: string): Uint8Array<ArrayBuffer> {
  const pad = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(pad + '='.repeat((4 - (pad.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** An 8 digit code, from the public key and the take, that both sides compute on their own. */
export async function shareCode(pubRaw: Uint8Array, takeId: string): Promise<string> {
  const data = new Uint8Array([...enc.encode(`ns-share-code-v1\n${takeId}\n`), ...pubRaw]);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  let n = 0n;
  for (const b of hash.slice(0, 8)) n = (n << 8n) | BigInt(b);
  const digits = (n % 100_000_000n).toString().padStart(8, '0');
  return `${digits.slice(0, 4)} ${digits.slice(4)}`;
}

function validTakeId(takeId: unknown): takeId is string {
  return typeof takeId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(takeId);
}

/** A person asked for a key for this take: make it, keep the private half, return the public half and the code. */
export async function createShareKey(
  takeId: unknown,
  now: number = Date.now(),
): Promise<{ take_id: string; pub: string; code: string }> {
  if (!validTakeId(takeId)) throw new Error('bad take id');
  for (const [id, key] of keys) if (now - key.created > KEY_TTL_MS) keys.delete(id);
  // One key per take: a second one would let somebody swap the key under the code.
  const saved = keys.get(takeId);
  if (saved) {
    if (!saved.retry || (saved.expires !== undefined && saved.expires <= now)) {
      throw new Error('a key for this take already exists');
    }
    saved.retry = false;
    return { take_id: takeId, pub: saved.pub, code: await shareCode(unb64u(saved.pub), takeId) };
  }
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ]);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pub = b64u(raw);
  if (keys.has(takeId)) throw new Error('a key for this take already exists');
  keys.set(takeId, { privateKey: pair.privateKey, pub, created: now });
  return { take_id: takeId, pub, code: await shareCode(raw, takeId) };
}

export interface SharedEntryCipher {
  v?: number;
  epk: string;
  iv: string;
  ct: string;
}

export interface SharedBlob {
  account: string;
  user: string;
  cookies: NsCookie[];
  fp?: string;
  gen?: number | string;
  lease_s?: number;
}

/** Open the entry with the take's one-time key; the key is used once and dropped. */
export async function openSharedEntry(
  takeId: string,
  cipher: SharedEntryCipher,
  now: number = Date.now(),
): Promise<SharedBlob> {
  const key = keys.get(takeId);
  keys.delete(takeId);
  if (!key || now - key.created > KEY_TTL_MS || (key.expires !== undefined && now > key.expires)) {
    throw new Error('no key for this take');
  }
  if (!cipher || (cipher.v !== undefined && cipher.v !== 1)) throw new Error('unknown cipher');
  const epk = await crypto.subtle.importKey(
    'raw',
    unb64u(cipher.epk),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: epk }, key.privateKey, 256);
  const hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(takeId), info: enc.encode(CONTEXT) },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64u(cipher.iv), additionalData: enc.encode(`${CONTEXT}\n${takeId}`) },
    aes,
    unb64u(cipher.ct),
  );
  return JSON.parse(dec.decode(plain)) as SharedBlob;
}

// --- one at a time --------------------------------------------------------

let queue: Promise<unknown> = Promise.resolve();

/**
 * Import, erase and acknowledge all read the markers, probe or erase cookies, and write the
 * markers back. They run one after the other, so none writes a snapshot another has outdated.
 */
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
}

// --- markers (no values) ------------------------------------------------

async function readMarkers(): Promise<Record<string, ShareMarker>> {
  const stored = await chrome.storage.local.get([SHARE_MARKER_KEY]);
  const doc = stored?.[SHARE_MARKER_KEY];
  if (doc === undefined) return {};
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('unreadable markers');
  return doc;
}

async function writeMarkers(doc: Record<string, ShareMarker>): Promise<void> {
  await chrome.storage.local.set({ [SHARE_MARKER_KEY]: doc });
}

export async function shareMarkers(): Promise<ShareMarker[]> {
  return Object.values(await readMarkers());
}

/**
 * The markers with the host and whether the borrowed session is the one in the profile now
 * (`live`): what the bridge needs to keep a borrowed session from being published back or
 * written over. An erased lease, a login made since, or no cookie is not live.
 */
export async function shareMarkersLive(): Promise<
  Array<ShareMarker & { host: string; live: boolean }>
> {
  const markers = await readMarkers();
  return Promise.all(
    Object.entries(markers).map(async ([host, marker]) => ({
      ...marker,
      host,
      // A session that cannot be told counts as the borrowed one here: this guards publishing it.
      live:
        marker.erased !== true &&
        ['ours', 'unknown'].includes(await currentSession(host, marker).catch(() => 'unknown')),
    })),
  );
}

// --- erase ----------------------------------------------------------------

function ofHost(cookie: { domain: string }, host: string): boolean {
  return cookie.domain === host || cookie.domain === `.${host}`;
}

function accountHost(payload: any): string {
  const host = String(payload?.host ?? '').toLowerCase();
  if (!ACCOUNT_HOST.test(host)) throw new Error(`not a NetSuite account host: ${host}`);
  return host;
}

/** Remove every cookie of the account host and read again: `yes` only when none is left. */
export async function eraseHostCookies(host: string): Promise<'yes' | 'no'> {
  markOwnCookieActivity(host);
  const before = (await chrome.cookies.getAll({ domain: host })).filter((c) => ofHost(c, host));
  for (const c of before.slice(0, MAX_ACCOUNT_COOKIES)) {
    const url = `https://${c.domain.replace(/^\./, '')}${c.path || '/'}`;
    try {
      await chrome.cookies.remove({ url, name: c.name });
    } catch {
      /* the re-read below decides */
    }
  }
  const after = (await chrome.cookies.getAll({ domain: host })).filter((c) => ofHost(c, host));
  return after.length === 0 ? 'yes' : 'no';
}

export interface EraseResult {
  erased: Erased;
  grant_id?: string;
  take_ids?: string[];
  gen?: number | string;
}

/** The fingerprints of the JSESSIONIDs in the profile now, sorted. */
async function jsessionFps(host: string): Promise<string[]> {
  const present = (await chrome.cookies.getAll({ domain: host })).filter((c) => ofHost(c, host));
  const values = present.filter((c) => /^JSESSIONID$/i.test(c.name) && c.value).map((c) => c.value);
  return (await Promise.all(values.map((v) => sessionFp(v)))).sort();
}

/**
 * Whether the profile's session cookies are still the ones read at `before` (a person finishing a
 * login while a probe runs changes them), or the borrowed fingerprint is still among them.
 */
async function unchangedSince(host: string, before: string[], fp?: string): Promise<boolean> {
  const after = await jsessionFps(host);
  const unchanged = before.length === after.length && before.every((f, i) => f === after[i]);
  return unchanged || (!!fp && after.length === 1 && after[0] === fp);
}

/**
 * The session as `currentSession` says, but only if the profile's session did not change while
 * the probe ran: a person finishing a login meanwhile must not have the new session erased.
 */
async function settledSession(host: string, marker: ShareMarker) {
  const before = await jsessionFps(host);
  const session = await currentSession(host, marker);
  if (session !== 'ours') return session;
  return (await unchangedSince(host, before, marker.fp)) ? session : ('unknown' as const);
}

/**
 * What the profile holds now, compared with the borrowed session. `none`: no session cookie;
 * `ours`: the borrowed JSESSIONID is there (named by its fp, kept in the marker); `replaced`: a
 * session cookie that is not it, so somebody logged in after the import and the borrowed one is
 * gone. A marker without an fp (no session cookie in the entry) falls back to the user: `ours`
 * is a dead session or the marker's user, `other` another user, `unknown` not told.
 */
async function currentSession(
  host: string,
  marker: ShareMarker,
): Promise<'none' | 'ours' | 'replaced' | 'other' | 'unknown'> {
  const present = (await chrome.cookies.getAll({ domain: host })).filter((c) => ofHost(c, host));
  const sessions = present.filter((c) => /^JSESSIONID$/i.test(c.name) && c.value);
  if (!present.some((c) => /^JSESSIONID$/i.test(c.name))) return 'none';
  if (marker.fp) {
    const fps = await Promise.all(sessions.map((c) => sessionFp(c.value)));
    if (fps.length !== 1) return 'unknown';
    if (fps[0] === marker.fp) return 'ours';
  }
  const probe = await probeNsSession({ host }).catch(() => ({ state: 'unknown' as const }));
  if (probe.state === 'unknown') return 'unknown';
  const user = probe.state === 'alive' ? (probe as any).identity?.user : undefined;
  // Another user alive: a person's own login that no page told us about. The borrowed cookie is
  // gone from the profile, and what is there is not touched.
  if (probe.state === 'alive' && user && !same(user, marker.user)) {
    return marker.fp ? 'replaced' : 'other';
  }
  // The same person can sign in via SSO without any login page on the account host.
  // Never infer ownership from a user name or from the absence of a login page.
  if (probe.state === 'alive' && marker.fp) return 'unknown';
  return 'ours';
}

/**
 * ns_share_erase {host, grant_id?}: end a borrowed session in this profile. `yes` only
 * when the host's cookies are gone and a re-read found none. Another user's live
 * session, or a profile that cannot be checked, is `unknown` and is not touched.
 * The marker stays after `yes` until the board has the report (ns_share_ack), so a
 * report that did not get through can be sent again with every take id.
 */
export function eraseShared(payload: any): Promise<EraseResult> {
  return exclusive(() => eraseNow(payload));
}

/**
 * No marker for the host (the markers were read): the marker is written before any cookie, so
 * nothing was written for the lease. That is `not_written` unless the profile holds a live
 * session of the account (a probe that cannot tell counts as live): then nothing is said.
 */
async function withoutMarker(host: string): Promise<Erased> {
  const before = await jsessionFps(host);
  if (before.length > 0) {
    const probe = await probeNsSession({ host }).catch(() => ({ state: 'unknown' as const }));
    if (probe.state !== 'dead') return 'unknown';
    if (!(await unchangedSince(host, before))) return 'unknown';
  }
  return 'not_written';
}

async function eraseNow(payload: any): Promise<EraseResult> {
  const host = accountHost(payload);
  const markers = await readMarkers();
  const marker = markers[host];
  if (!marker) return { erased: await withoutMarker(host) };
  // A job that names its grant is for that grant only: a newer lease in the profile is not touched.
  if (typeof payload?.grant_id === 'string' && payload.grant_id !== marker.grant_id) {
    return { erased: 'unknown' };
  }
  const meta = { grant_id: marker.grant_id, take_ids: marker.take_ids, gen: marker.gen };
  // Already erased and only the report is outstanding: whatever is in the profile now is
  // somebody's own session (a person who logged in since), so it is not touched.
  if (marker.erased === true) return { erased: 'yes', ...meta };
  const session = await settledSession(host, marker);
  if (session === 'other' || session === 'unknown') return { erased: 'unknown', ...meta };
  if (session === 'replaced') {
    // The borrowed session is not in the profile any more, and what is there is a person's own
    // login: nothing is removed, and the lease is closed.
    await rememberErased(host, marker);
    return { erased: 'yes', ...meta };
  }
  const erased = await eraseHostCookies(host);
  if (erased === 'yes') await rememberErased(host, marker);
  return { erased, ...meta };
}

/**
 * The lease's cookies are gone: remember it, so a later login is never mistaken for them. The
 * markers are read again and the flag goes on only if the marker still is that lease (same
 * grant and take ids): a write must not bring back or overwrite what changed meanwhile.
 */
async function rememberErased(host: string, lease: ShareMarker): Promise<void> {
  const markers = await readMarkers();
  const now = markers[host];
  if (!now || now.grant_id !== lease.grant_id || !sameIds(now.take_ids, lease.take_ids)) return;
  markers[host] = { ...now, erased: true };
  await writeMarkers(markers);
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/**
 * ns_share_ack {host, grant_id, take_ids}: the board has the report of exactly this lease, so
 * the marker can go. A different grant or a different list of take ids keeps it.
 */
export function ackShared(payload: any): Promise<{ cleared: boolean }> {
  return exclusive(() => ackNow(payload));
}

async function ackNow(payload: any): Promise<{ cleared: boolean }> {
  const host = accountHost(payload);
  const markers = await readMarkers();
  const marker = markers[host];
  if (!marker || marker.grant_id !== payload?.grant_id) return { cleared: false };
  const given = Array.isArray(payload?.take_ids) ? payload.take_ids.map(String) : null;
  if (!given || !sameIds(given, marker.take_ids)) return { cleared: false };
  delete markers[host];
  await writeMarkers(markers);
  return { cleared: true };
}

// --- import ---------------------------------------------------------------

export interface ShareImportPayload {
  host: string;
  take_id: string;
  grant_id: string;
  /** What the grant says: the blob must match both. */
  account: string;
  user: string;
  cipher: SharedEntryCipher;
}

export type ShareImportResult =
  | { imported: true }
  | {
      imported: false;
      reason: string;
      erased: Erased;
      /** With a marker: the lease's take ids, so a `yes` can close them all. */
      grant_id?: string;
      take_ids?: string[];
      gen?: number | string;
      /** `older_lease_open` only: the older lease is already erased, so reporting it frees the way. */
      older_erased?: boolean;
    };

/** The fp of the session cookie in the entry, for the marker (never the value). */
async function borrowedFp(cookies: NsCookie[], host: string): Promise<{ fp?: string }> {
  const session = cookies.find((c) => /^JSESSIONID$/i.test(c.name) && c.value && ofHost(c, host));
  return session ? { fp: await sessionFp(session.value) } : {};
}

function traceOf(marker: ShareMarker) {
  return { grant_id: marker.grant_id, take_ids: marker.take_ids, gen: marker.gen };
}

function same(a: unknown, b: unknown): boolean {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    a.trim() !== '' &&
    a.trim().toLowerCase() === b.trim().toLowerCase()
  );
}

/** The longest lease the board hands out (design 2.3: 10 hours). */
export const MAX_LEASE_S = 10 * 3600;

/** A usable lease: a finite positive number of seconds, at most MAX_LEASE_S. */
export function validLease(leaseS: unknown): number | null {
  return typeof leaseS === 'number' && Number.isFinite(leaseS) && leaseS > 0
    ? Math.min(leaseS, MAX_LEASE_S)
    : null;
}

/**
 * No imported cookie outlives the lease: every cookie gets an expirationDate of at most
 * now + lease_s, a session cookie (no date) included, so the browser drops it at the end.
 */
export function limitToLease(
  cookies: NsCookie[],
  leaseS: number,
  nowS: number = Date.now() / 1000,
): NsCookie[] {
  const cap = nowS + leaseS;
  return cookies.map((c) => ({
    ...c,
    expirationDate:
      typeof c.expirationDate === 'number' && c.expirationDate < cap ? c.expirationDate : cap,
  }));
}

/**
 * ns_share_import: open the entry, check it against the grant, and write it
 * unless this profile has a session that is not our own earlier import.
 */
export function importShared(payload: ShareImportPayload): Promise<ShareImportResult> {
  return exclusive(() => importNow(payload));
}

async function importNow(payload: ShareImportPayload): Promise<ShareImportResult> {
  const host = accountHost(payload);
  const takeId = payload?.take_id;
  if (!validTakeId(takeId) || typeof payload.grant_id !== 'string') {
    return { imported: false, reason: 'bad_request', erased: 'not_written' };
  }
  const markers = await readMarkers();
  const marker = markers[host];
  // A lease of another grant that was not reported yet keeps its marker: replacing it would lose
  // the take ids its `yes` has to close. It goes when that lease is returned or acknowledged.
  // Looked at before the entry is opened: opening spends the one-time key, and the caller sends
  // the same entry again once the older lease is reported.
  if (marker && marker.grant_id !== payload.grant_id) {
    return {
      imported: false,
      reason: 'older_lease_open',
      erased: 'not_written',
      older_erased: marker.erased === true,
    };
  }
  let blob: SharedBlob;
  try {
    blob = await openSharedEntry(takeId, payload.cipher);
  } catch {
    return { imported: false, reason: 'cannot_open', erased: 'not_written' };
  }
  const cookies = Array.isArray(blob?.cookies) ? blob.cookies : [];
  // Account and user come from the blob and must be the grant's; a missing or empty user is a mismatch.
  if (!same(blob?.account, payload.account) || !same(blob?.user, payload.user) || !cookies.length) {
    return { imported: false, reason: 'mismatch', erased: 'not_written' };
  }

  // No lease, no import: the session must have an end the browser enforces.
  const lease = validLease(blob.lease_s);
  if (lease === null) return { imported: false, reason: 'bad_lease', erased: 'not_written' };

  // A cookie of another host, or a malformed one, refuses the whole entry before anything changes.
  if (!cookies.every((c) => typeof c?.domain === 'string' && ofHost(c, host))) {
    return { imported: false, reason: 'bad_cookies', erased: 'not_written' };
  }

  const endsAt = Date.now() + lease * 1000;
  const present = (await chrome.cookies.getAll({ domain: host })).filter((c) => ofHost(c, host));
  if (present.length) {
    const own =
      marker &&
      marker.erased !== true &&
      marker.grant_id === payload.grant_id &&
      same(marker.user, payload.user);
    // Our import of this grant: still what is there? A person who logged in since, or a profile
    // that cannot be checked, is no reason to refuse by itself: the profile is looked at like any
    // other one (a dead session, say the leftover of a login page, is cleared).
    const before = await jsessionFps(host);
    const session = marker && own ? await currentSession(host, marker) : 'other';
    const foreign = session === 'replaced' || session === 'other' || session === 'unknown';
    if (foreign) {
      const probe = await probeNsSession({ host }).catch(() => ({ state: 'unknown' as const }));
      if (probe.state !== 'dead') {
        return { imported: false, reason: 'foreign_session', erased: 'not_written' };
      }
    }
    // A login finished while the probes ran: what is there now is not what was judged.
    if (!(await unchangedSince(host, before))) {
      // A login redirect can itself issue a new dead cookie on every probe. A single
      // change, a live reply or an inconclusive recheck could be a concurrent login.
      const middle = await jsessionFps(host);
      const again =
        foreign &&
        !own &&
        middle.length === 1 &&
        (await probeNsSession({ host }).catch(() => null));
      if (!again || again.state !== 'dead' || (await unchangedSince(host, middle))) {
        return { imported: false, reason: 'foreign_session', erased: 'not_written' };
      }
    }
    // Nothing was written for THIS take, whatever became of the earlier lease: say so, or the
    // board holds a take the marker does not know for good (the earlier lease keeps its marker).
    const erased = await eraseHostCookies(host);
    if (erased !== 'yes') {
      return { imported: false, reason: 'erase_failed', erased: 'not_written' };
    }
  }

  // The ids of the same grant are carried over, an erased lease included: its report may not have
  // reached the board (503, timeout, sharing off), and a `yes` for a later take has to close the
  // whole borrow. The board drops ids it already closed.
  const take_ids = marker && marker.grant_id === payload.grant_id ? [...marker.take_ids] : [];
  // The marker is kept first: a write that dies half way still has a trace to erase by.
  markers[host] = {
    account: payload.account.trim().toUpperCase(),
    user: payload.user.trim().toLowerCase(),
    grant_id: payload.grant_id,
    take_ids: [...new Set([...take_ids, takeId])],
    gen: blob.gen ?? 0,
    endsAt,
    ...(await borrowedFp(cookies, host)),
  };
  if (Date.now() >= endsAt) return { imported: false, reason: 'bad_lease', erased: 'not_written' };
  await scheduleExpiry(host, endsAt);
  await writeMarkers(markers);
  let written = 0;
  try {
    written = (
      await writeNsCookies({ host, cookies: limitToLease(cookies, lease, endsAt / 1000 - lease) })
    ).written;
  } catch {
    written = 0;
  }
  if (written !== cookies.length) {
    // A half written session is not left behind: erase it and say how that went. The marker
    // stays, with every take id of the lease, until the board has the report (ns_share_ack).
    const erased = await eraseHostCookies(host);
    if (erased === 'yes') await rememberErased(host, markers[host]);
    return { imported: false, reason: 'write_failed', erased, ...traceOf(markers[host]) };
  }
  return { imported: true };
}

// One alarm per host. A stale alarm always re-reads the current lease under the same
// lock as imports. Erased markers stay until the bridge has reported their take ids.
const EXPIRY = 'ns-share-expiry:';
async function scheduleExpiry(host: string, when: number) {
  await chrome.alarms?.create(EXPIRY + host, { when });
}

export function checkShareExpiry(host: string, now = Date.now()): Promise<void> {
  return exclusive(async () => {
    if (!ACCOUNT_HOST.test(host)) return;
    const marker = (await readMarkers())[host];
    if (!marker?.endsAt || marker.erased) return;
    if (marker.endsAt > now) return scheduleExpiry(host, marker.endsAt);
    await scheduleExpiry(host, now + 60_000);
    const result = await eraseNow({ host, grant_id: marker.grant_id });
    if (result.erased === 'yes') await chrome.alarms?.clear(EXPIRY + host);
  });
}

export function startShareExpiry(): void {
  chrome.alarms?.onAlarm.addListener(({ name }) => {
    if (name.startsWith(EXPIRY))
      void checkShareExpiry(name.slice(EXPIRY.length)).catch(() => undefined);
  });
  void readMarkers()
    .then((markers) => Promise.all(Object.keys(markers).map((host) => checkShareExpiry(host))))
    .catch(() => undefined);
}

// A login page invalidates in-flight rotation checks, never the entire lease.
const navigation = new Map<string, number>();
export async function noteLoginSeen(host: string): Promise<void> {
  navigation.set(host, (navigation.get(host) ?? 0) + 1);
}

export async function beginRotation(host: string) {
  const epoch = navigation.get(host);
  try {
    const marker = (await readMarkers())[host];
    if (!marker?.fp || marker.erased) return null;
    const fps = await jsessionFps(host);
    if (fps.length !== 1 || fps[0] !== marker.fp) return null;
    return { host, epoch, marker };
  } catch {
    return null;
  }
}

export function finishRotation(
  before: NonNullable<Awaited<ReturnType<typeof beginRotation>>>,
  fp: string,
) {
  return exclusive(async () => {
    const { host, epoch, marker } = before;
    const markers = await readMarkers();
    const current = markers[host];
    if (
      epoch !== navigation.get(host) ||
      !current ||
      current.erased ||
      current.fp !== marker.fp ||
      current.grant_id !== marker.grant_id ||
      !sameIds(current.take_ids, marker.take_ids)
    )
      return;
    markers[host] = { ...current, fp };
    await writeMarkers(markers);
  });
}
