/**
 * Team sharing, recipient side, in the bridge (design 2.3 steps 7-9, 2.5, 6.2).
 * The bridge moves metadata and one ciphertext it cannot open: the one-time
 * private key stays in the extension, so no cookie value passes through here.
 *
 *  - pending: which takes wait for this profile (`GET /shared/pending`);
 *  - key: the extension's one-time public key goes to the board
 *    (`POST /shared/key`), made only when a person asks in the popup;
 *  - entry: once the person has confirmed on the board, the ciphertext is
 *    fetched once (`POST /shared/entry`) and handed to the extension;
 *  - return and erase: the extension erases the profile's cookies and the
 *    answer (`yes`, `no`, `unknown`, `not_written`) goes back to the board.
 */

import { isAccountAllowed, isProfileAllowed, type NsPolicy } from './config';
import { normalizeAccountOrHost } from './account';
import type { NsStoreClient } from './store-client';

export interface PendingTake {
  take_id: string;
  grant_id: string;
  account: string;
  user: string;
  expires_at?: number | string | null;
  /** The person confirmed on the board: the entry may be fetched. */
  ready?: boolean;
}

export type ErasedAnswer = 'yes' | 'no' | 'unknown' | 'not_written';

export interface ShareImportDeps {
  store: NsStoreClient;
  policy(): NsPolicy;
  /** ns_share_import to the profile's extension. */
  importEntry(profile: string, payload: Record<string, unknown>): Promise<any>;
  /** ns_share_erase to the profile's extension. */
  erase(profile: string, host: string, grantId?: string): Promise<any>;
  /** ns_share_ack: the board has the report of this grant, the extension may drop its marker. */
  ack?(profile: string, host: string, grantId: string, takeIds: string[]): Promise<unknown>;
  /** ns_share_markers: what is borrowed into the profile (no values). */
  markers?(profile: string): Promise<Array<Record<string, unknown>>>;
  connectedProfiles(): string[];
  now?(): number;
}

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const ERASED = new Set<string>(['yes', 'no', 'unknown', 'not_written']);

function bodyOf(answer: { kind: string; body?: any }): any {
  return answer.kind === 'ok' ? answer.body : null;
}

function cleanPending(raw: any): PendingTake | null {
  if (!raw || !ID.test(String(raw.take_id)) || !ID.test(String(raw.grant_id))) return null;
  const account = normalizeAccountOrHost(raw.account);
  if (!account || typeof raw.user !== 'string' || !raw.user.trim()) return null;
  return {
    take_id: raw.take_id,
    grant_id: raw.grant_id,
    account: account.account,
    user: raw.user.trim().toLowerCase(),
    expires_at: raw.expires_at ?? null,
    ready: raw.ready === true,
  };
}

/**
 * The board has no lease to close (it answered "no such borrow" and the like). For a session that
 * is already erased here that is final: waiting for an `ok` would keep the marker, and with it
 * every later grant of this account, out for good. A busy or absent board (503, timeout) is not.
 */
export function boardClosed(answer: { kind: string; status?: number; code?: string }): boolean {
  return (
    answer.kind === 'ok' ||
    (answer.kind === 'error' &&
      (answer.status === 410 || (answer.status === 404 && answer.code === 'none')))
  );
}

/** The generation goes into a report only when it is known: the board refuses `gen: null` (400). */
function genOf(gen: unknown): { gen?: number } {
  const n = typeof gen === 'string' && gen.trim() !== '' ? Number(gen) : gen;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 ? { gen: n } : {};
}

export class ShareImport {
  /** Takes handed to the extension once: a repeat poll must not fetch the entry again. */
  private readonly fetched = new Set<string>();
  private readonly quietUntil = new Map<string, number>();

  constructor(private readonly deps: ShareImportDeps) {}

  private allowed(profile: string, account: string): boolean {
    const policy = this.deps.policy();
    return isProfileAllowed(policy, profile) && isAccountAllowed(policy, account);
  }

  /** The takes waiting for this profile, without key or code. */
  async pending(profile: string): Promise<PendingTake[]> {
    return (await this.fetchPending(profile)).takes;
  }

  private async fetchPending(profile: string): Promise<{ ok: boolean; takes: PendingTake[] }> {
    const answer = await this.deps.store.request('GET', '/shared/pending', {
      query: { profile },
      profile,
    });
    const list = Array.isArray(bodyOf(answer)?.pending) ? bodyOf(answer).pending : [];
    const takes = list
      .map(cleanPending)
      .filter((t: PendingTake | null): t is PendingTake => !!t && this.allowed(profile, t.account));
    return { ok: answer.kind === 'ok', takes };
  }

  /** The extension's one-time public key for a take, to the board. */
  async sendKey(profile: string, payload: { take_id?: unknown; pub?: unknown }): Promise<boolean> {
    if (!ID.test(String(payload?.take_id)) || typeof payload?.pub !== 'string') return false;
    const answer = await this.deps.store.request('POST', '/shared/key', {
      body: { take_id: payload.take_id, pub: payload.pub },
      profile,
    });
    return answer.kind === 'ok';
  }

  /** Fetch and import every confirmed take of this profile; returns how many were tried. */
  async pollOnce(profile: string): Promise<number> {
    const now = (this.deps.now ?? Date.now)();
    if (now < (this.quietUntil.get(profile) ?? 0)) return 0;
    const { ok, takes } = await this.fetchPending(profile);
    // A board without the route (or not answering) is not asked again for a minute.
    if (!ok) this.quietUntil.set(profile, now + 60_000);
    let tried = 0;
    for (const take of takes) {
      if (!take.ready || this.fetched.has(take.take_id)) continue;
      this.fetched.add(take.take_id);
      tried += 1;
      await this.importOne(profile, take);
    }
    return tried;
  }

  private async importOne(profile: string, take: PendingTake): Promise<void> {
    const host = normalizeAccountOrHost(take.account)?.host;
    if (!host) return;
    const entry = await this.deps.store.request('POST', '/shared/entry', {
      body: { take_id: take.take_id },
      profile,
    });
    const cipher = bodyOf(entry)?.cipher;
    let result: any;
    try {
      const send = () =>
        this.deps.importEntry(profile, {
          host,
          take_id: take.take_id,
          grant_id: take.grant_id,
          account: take.account,
          user: take.user,
          cipher,
        });
      result = cipher ? await send() : await this.noEntry(profile, take, entry);
      if (cipher && result?.reason === 'older_lease_open' && result?.older_erased === true) {
        // An older lease that is already erased only waits for its report: send it, then try once
        // more (the extension looked at the marker before it opened the entry, so the key is intact).
        // A lease still in use is not ended by a new offer: the take is refused as it is.
        await this.returnShared(profile, take.account);
        result = await send();
      }
    } catch {
      // The extension may have written before it failed: that is not known.
      result = { imported: false, reason: 'failed', erased: 'unknown' };
    }
    if (result?.imported === true) return;
    const erased: ErasedAnswer = ERASED.has(result?.erased) ? result.erased : 'unknown';
    // A `yes` closes every take id of the lease that reached an import, not only this one.
    const takeIds: string[] =
      erased === 'yes' && Array.isArray(result?.take_ids) ? result.take_ids.map(String) : [];
    const grantId = typeof result?.grant_id === 'string' ? result.grant_id : take.grant_id;
    const answer = await this.deps.store.request('POST', '/shared/return', {
      body: {
        grant_id: grantId,
        take_id: take.take_id,
        ...(takeIds.length ? { take_ids: takeIds } : {}),
        ...genOf(result?.gen ?? bodyOf(entry)?.gen),
        reason: 'not_imported',
        erased,
      },
      profile,
    });
    // The marker goes only once the board has a `yes` for it.
    if (erased === 'yes' && boardClosed(answer))
      await this.acknowledge(profile, host, grantId, takeIds);
  }

  /**
   * No cipher came back. `not_written` closes the take at the board, so it is said only when the
   * extension has no trace of this take (a bridge restart forgets what it fetched, and a take
   * that was already imported must not be reported as nothing written). A take the extension
   * knows, or markers that cannot be read, are `unknown`, as is an answer that never arrived.
   */
  private async noEntry(profile: string, take: PendingTake, entry: { kind: string }) {
    const lost = entry.kind === 'no_store' || entry.kind === 'unconfigured';
    let erased: ErasedAnswer = lost ? 'unknown' : 'not_written';
    if (!lost) {
      try {
        if (!this.deps.markers) {
          erased = 'unknown';
        } else {
          const markers = await this.deps.markers(profile);
          const traced = markers.some(
            (m) => Array.isArray(m?.take_ids) && (m.take_ids as unknown[]).includes(take.take_id),
          );
          if (traced) erased = 'unknown';
        }
      } catch {
        erased = 'unknown';
      }
    }
    return { imported: false, reason: 'no_entry', erased };
  }

  /** Tell the extension the report arrived (never throws). */
  async acknowledge(
    profile: string,
    host: string,
    grantId: string,
    takeIds: string[],
  ): Promise<void> {
    try {
      await this.deps.ack?.(profile, host, grantId, takeIds);
    } catch {
      /* the marker stays, the next return sends the report again */
    }
  }

  /** End a borrowed session in this profile: the extension erases and the board is told. */
  async returnShared(
    profile: string,
    accountInput: unknown,
    reason: 'returned' | 'expired' | 'revoked' | 'dead_at_recipient' = 'returned',
  ): Promise<{ erased: ErasedAnswer; reported: boolean }> {
    const account = normalizeAccountOrHost(accountInput);
    if (!account) return { erased: 'unknown', reported: false };
    const out = await this.eraseOnly(profile, account.host);
    if (!out.grant_id) return { erased: out.erased, reported: false };
    const answer = await this.deps.store.request('POST', '/shared/return', {
      body: {
        grant_id: out.grant_id,
        // The board looks a lease up by one take id: the newest one.
        ...(out.take_ids?.length ? { take_id: out.take_ids[out.take_ids.length - 1] } : {}),
        take_ids: out.take_ids,
        ...genOf(out.gen),
        reason,
        erased: out.erased,
      },
      profile,
    });
    const reported = answer.kind === 'ok';
    if (out.erased === 'yes' && boardClosed(answer)) {
      await this.acknowledge(profile, account.host, out.grant_id, out.take_ids ?? []);
    }
    return { erased: out.erased, reported };
  }

  /** What is borrowed into this profile: account, user and grant, never a value. */
  async borrowed(
    profile: string,
  ): Promise<Array<{ account: string; user: string; grant_id: string }>> {
    try {
      const list = (await this.deps.markers?.(profile)) ?? [];
      return list
        .filter((m) => typeof m?.account === 'string' && typeof m?.user === 'string')
        .map((m) => ({
          account: String(m.account),
          user: String(m.user),
          grant_id: String(m.grant_id ?? ''),
        }));
    } catch {
      return [];
    }
  }

  /** The extension's erase for one host; never throws (a failure is `unknown`). */
  async eraseOnly(
    profile: string,
    host: string,
    grantId?: string,
  ): Promise<{ erased: ErasedAnswer; grant_id?: string; take_ids?: string[]; gen?: unknown }> {
    try {
      const data = await this.deps.erase(profile, host, grantId);
      const erased: ErasedAnswer = ERASED.has(data?.erased) ? data.erased : 'unknown';
      return {
        erased,
        ...(typeof data?.grant_id === 'string' ? { grant_id: data.grant_id } : {}),
        ...(Array.isArray(data?.take_ids) ? { take_ids: data.take_ids.map(String) } : {}),
        ...(data?.gen !== undefined ? { gen: data.gen } : {}),
      };
    } catch {
      return { erased: 'unknown' };
    }
  }
}
