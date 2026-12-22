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

import { ACCOUNT_HOST, markOwnCookieActivity, probeNsSession, writeNsCookies } from './cookies';
import type { NsCookie } from './cookies';

export const SHARE_MARKER_KEY = 'nsShareMarkers';
export const KEY_TTL_MS = 5 * 60_000;
const CONTEXT = 'ns-share-v1';
const MAX_ACCOUNT_COOKIES = 64;

export type Erased = 'yes' | 'no' | 'unknown' | 'not_written';

export interface ShareMarker {
  account: string;
  user: string;
  grant_id: string;
  take_ids: string[];
  gen: number | string;
}

interface OneTimeKey {
  privateKey: CryptoKey;
  pub: string;
  created: number;
}

const keys = new Map<string, OneTimeKey>();

export function forgetShareKeys(): void {
  keys.clear();
}

/** The key of one take is dropped (the board did not take its public half). */
export function dropShareKey(takeId: string): void {
  keys.delete(takeId);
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
  if (keys.has(takeId)) throw new Error('a key for this take already exists');
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ]);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pub = b64u(raw);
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
  if (!key || now - key.created > KEY_TTL_MS) throw new Error('no key for this take');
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

// --- markers (no values) ------------------------------------------------

async function readMarkers(): Promise<Record<string, ShareMarker>> {
  const stored = await chrome.storage.local.get([SHARE_MARKER_KEY]);
  const doc = stored?.[SHARE_MARKER_KEY];
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
}

async function writeMarkers(doc: Record<string, ShareMarker>): Promise<void> {
  await chrome.storage.local.set({ [SHARE_MARKER_KEY]: doc });
}

export async function shareMarkers(): Promise<ShareMarker[]> {
  return Object.values(await readMarkers());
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

/**
 * ns_share_erase {host}: end a borrowed session in this profile. `yes` only
 * when the host's cookies are gone and a re-read found none. Another user's live
 * session, or a profile that cannot be checked, is `unknown` and is not touched.
 */
export async function eraseShared(payload: any): Promise<EraseResult> {
  const host = accountHost(payload);
  const markers = await readMarkers();
  const marker = markers[host];
  if (!marker) return { erased: 'unknown' };
  const meta = { grant_id: marker.grant_id, take_ids: marker.take_ids, gen: marker.gen };
  const present = (await chrome.cookies.getAll({ domain: host })).filter((c) => ofHost(c, host));
  if (present.some((c) => /^JSESSIONID$/i.test(c.name))) {
    const probe = await probeNsSession({ host }).catch(() => ({ state: 'unknown' as const }));
    // Only the borrowed user's session is ours to erase; anything else stays.
    if (probe.state === 'unknown') return { erased: 'unknown', ...meta };
    if (probe.state === 'alive' && !same((probe as any).identity?.user, marker.user)) {
      return { erased: 'unknown', ...meta };
    }
  }
  const erased = await eraseHostCookies(host);
  if (erased === 'yes') {
    delete markers[host];
    await writeMarkers(markers);
  }
  return { erased, ...meta };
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
  | { imported: false; reason: string; erased: Erased };

function same(a: unknown, b: unknown): boolean {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    a.trim() !== '' &&
    a.trim().toLowerCase() === b.trim().toLowerCase()
  );
}

/** No imported cookie outlives the lease: expirationDate is capped to now + lease_s (seconds). */
export function limitToLease(
  cookies: NsCookie[],
  leaseS: unknown,
  nowS: number = Date.now() / 1000,
): NsCookie[] {
  if (typeof leaseS !== 'number' || !Number.isFinite(leaseS) || leaseS <= 0) return cookies;
  const cap = nowS + leaseS;
  return cookies.map((c) =>
    typeof c.expirationDate === 'number' && c.expirationDate > cap
      ? { ...c, expirationDate: cap }
      : c,
  );
}

/**
 * ns_share_import: open the entry, check it against the grant, and write it
 * unless this profile has a session that is not our own earlier import.
 */
export async function importShared(payload: ShareImportPayload): Promise<ShareImportResult> {
  const host = accountHost(payload);
  const takeId = payload?.take_id;
  if (!validTakeId(takeId) || typeof payload.grant_id !== 'string') {
    return { imported: false, reason: 'bad_request', erased: 'not_written' };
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

  // A cookie of another host, or a malformed one, refuses the whole entry before anything changes.
  if (!cookies.every((c) => typeof c?.domain === 'string' && ofHost(c, host))) {
    return { imported: false, reason: 'bad_cookies', erased: 'not_written' };
  }

  const markers = await readMarkers();
  const marker = markers[host];
  const present = (await chrome.cookies.getAll({ domain: host })).filter((c) => ofHost(c, host));
  if (present.length) {
    const own = marker && marker.grant_id === payload.grant_id && same(marker.user, payload.user);
    if (!own) {
      // A session that is not our earlier import: not touched.
      return { imported: false, reason: 'foreign_session', erased: 'not_written' };
    }
    const erased = await eraseHostCookies(host);
    if (erased !== 'yes') return { imported: false, reason: 'erase_failed', erased };
  }

  const take_ids = marker && marker.grant_id === payload.grant_id ? [...marker.take_ids] : [];
  // The marker is kept first: a write that dies half way still has a trace to erase by.
  markers[host] = {
    account: payload.account.trim().toUpperCase(),
    user: payload.user.trim().toLowerCase(),
    grant_id: payload.grant_id,
    take_ids: [...new Set([...take_ids, takeId])],
    gen: blob.gen ?? 0,
  };
  await writeMarkers(markers);
  let written = 0;
  try {
    written = (await writeNsCookies({ host, cookies: limitToLease(cookies, blob.lease_s) }))
      .written;
  } catch {
    written = 0;
  }
  if (written !== cookies.length) {
    // A half written session is not left behind: erase it and say how that went.
    const erased = await eraseHostCookies(host);
    if (erased === 'yes') {
      delete markers[host];
      await writeMarkers(markers);
    }
    return { imported: false, reason: 'write_failed', erased };
  }
  return { imported: true };
}
