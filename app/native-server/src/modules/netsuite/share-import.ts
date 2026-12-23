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

import type { ReportStore } from './share-reports';
import { isProfileAllowed as agentProfileAllowed } from '../../server/profile-policy';
import { isAccountAllowed, isProfileAllowed, type NsPolicy } from './config';
import { normalizeAccountOrHost } from './account';
import type { NsStoreClient } from './store-client';

export interface PendingTake {
  take_id: string;
  grant_id: string;
  account: string;
  user: string;
  expires_at?: number | string | null;
  /** Milliseconds this take still lives, counted from the answer; the extension drops its key by it. */
  expires_in_ms?: number;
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
  /** Where unsent reports are kept across a restart (none: memory only). */
  reports?: ReportStore;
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
    ...(typeof raw.expires_in_ms === 'number' &&
    Number.isFinite(raw.expires_in_ms) &&
    raw.expires_in_ms >= 0
      ? { expires_in_ms: Math.floor(raw.expires_in_ms) }
      : {}),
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

/**
 * The session store counts takes of this borrow the report did not name: a 409 `open_takes` with
 * their ids. Anything else is not that (a 409 `share_off` is temporary, and is handled as such).
 */
export function openTakesOf(answer: {
  kind: string;
  status?: number;
  code?: string;
  body?: any;
}): string[] | null {
  if (answer.kind !== 'error' || answer.status !== 409 || answer.code !== 'open_takes') return null;
  // `open_take_ids` is the store's name for it; `open` is read too.
  const open = answer.body?.open_take_ids ?? answer.body?.open;
  if (!Array.isArray(open)) return null;
  const ids = open.filter((id: unknown): id is string => typeof id === 'string' && ID.test(id));
  return ids.length > 0 ? ids : null;
}

/** The generation goes into a report only when it is known: the board refuses `gen: null` (400). */
function genOf(gen: unknown): { gen?: number } {
  const n = typeof gen === 'string' && gen.trim() !== '' ? Number(gen) : gen;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 ? { gen: n } : {};
}

/** How long a profile is polled every 5 s after its popup looked or a key was sent. */
export const WATCH_MS = 10 * 60_000;
/** Without that, once a minute. */
export const IDLE_POLL_MS = 60_000;

export class ShareImport {
  private readonly retry = new Map<string, { delay: number; after: number }>();
  /** Takes handed to the extension once: a repeat poll must not fetch the entry again. */
  private readonly fetched = new Set<string>();
  private readonly quietUntil = new Map<string, number>();
  /** Until when a profile is polled every 5 s: after its popup looked, or a key was sent. */
  private readonly watchUntil = new Map<string, number>();
  private readonly idleUntil = new Map<string, number>();
  /** Takes named in a `yes` we sent: their entry is never written, even if it arrives later. */
  private readonly closed = new Set<string>();
  /** Takes whose entry is being imported now: a report must not name them as open. */
  private readonly importing = new Set<string>();
  /** `not_imported` reports the board has not taken yet, sent again on the next poll. */
  private readonly unreported = new Map<
    string,
    {
      profile: string;
      host: string;
      grantId: string;
      takeIds: string[];
      erased: ErasedAnswer;
      body: Record<string, unknown>;
    }
  >();

  constructor(private readonly deps: ShareImportDeps) {
    for (const r of deps.reports?.load() ?? []) {
      this.unreported.set(r.take_id, {
        profile: r.profile,
        host: r.host,
        grantId: r.grantId,
        takeIds: r.takeIds,
        erased: r.erased as ErasedAnswer,
        // A pre-upgrade retry may have optimistically included another profile's ids.
        body:
          r.erased === 'yes' && r.takeIds.length
            ? { ...r.body, take_ids: r.takeIds, take_id: r.takeIds.at(-1) }
            : r.body,
      });
    }
  }

  private persistReports(): void {
    this.deps.reports?.save(
      [...this.unreported].map(([take_id, r]) => ({ take_id, ...r, erased: r.erased })),
    );
  }

  private allowed(profile: string, account: string): boolean {
    const policy = this.deps.policy();
    return isProfileAllowed(policy, profile) && isAccountAllowed(policy, account);
  }

  /** The takes waiting for this profile, without key or code. */
  async pending(profile: string): Promise<PendingTake[]> {
    if (!agentProfileAllowed(profile)) return [];
    this.watch(profile);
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
    // The bridge's timer cannot reach a profile MOKUTAB_AGENT_PROFILES excludes, so a key made
    // there would be spent on an import that is refused.
    if (!agentProfileAllowed(profile)) return false;
    if (!ID.test(String(payload?.take_id)) || typeof payload?.pub !== 'string') return false;
    const answer = await this.deps.store.request('POST', '/shared/key', {
      body: { take_id: payload.take_id, pub: payload.pub },
      profile,
    });
    if (answer.kind === 'ok') this.watch(profile);
    return answer.kind === 'ok';
  }

  /** Poll this profile every 5 s for a while: a person is dealing with an offer. */
  private watch(profile: string): void {
    this.watchUntil.set(profile, (this.deps.now ?? Date.now)() + WATCH_MS);
  }

  /** Fetch and import every confirmed take of this profile; returns how many were tried. */
  async pollOnce(profile: string): Promise<number> {
    if (!agentProfileAllowed(profile)) return 0;
    const now = (this.deps.now ?? Date.now)();
    if (now < (this.quietUntil.get(profile) ?? 0)) return 0;
    // Nobody is dealing with an offer: once a minute is enough to find one.
    const busy =
      now < (this.watchUntil.get(profile) ?? 0) ||
      [...this.unreported.values()].some((r) => r.profile === profile);
    if (!busy) {
      if (now < (this.idleUntil.get(profile) ?? 0)) return 0;
      this.idleUntil.set(profile, now + IDLE_POLL_MS);
    }
    await this.resendReports(profile);
    const { ok, takes } = await this.fetchPending(profile);
    // A board without the route (or not answering) is not asked again for a minute.
    if (!ok) this.quietUntil.set(profile, now + 60_000);
    let tried = 0;
    for (const take of takes) {
      if (!take.ready || this.fetched.has(take.take_id) || this.closed.has(take.take_id)) continue;
      this.fetched.add(take.take_id);
      tried += 1;
      await this.importOne(profile, take);
    }
    return tried;
  }

  /** These takes are in a `yes`: whatever of them arrives later is not imported. */
  closeTakes(ids: readonly string[]): void {
    for (const id of ids) this.closed.add(id);
  }

  /** Whether any of these takes is being imported by this bridge now. */
  isImporting(ids: readonly string[]): boolean {
    return ids.some((id) => this.importing.has(id));
  }

  /** Reserve missing ids only after every connected extension has accounted for its markers.
   * Check imports and membership again after the asynchronous reads, before sealing the ids. */
  async closeMissing(profile: string, ids: readonly string[]): Promise<boolean> {
    const read = this.deps.markers;
    const profiles = new Set(this.deps.connectedProfiles());
    if (!read || !profiles.has(profile) || this.isImporting(ids)) return false;
    try {
      const lists = await Promise.all([...profiles].map((p) => read(p)));
      for (const list of lists) {
        if (!Array.isArray(list)) return false;
        for (const marker of list) {
          if (
            !Array.isArray(marker?.take_ids) ||
            !marker.take_ids.every((id) => typeof id === 'string')
          )
            return false;
          if (marker.erased !== true && marker.take_ids.some((id) => ids.includes(id)))
            return false;
        }
      }
    } catch {
      return false;
    }
    const current = this.deps.connectedProfiles();
    if (
      current.length !== profiles.size ||
      current.some((p) => !profiles.has(p)) ||
      this.isImporting(ids)
    )
      return false;
    this.closeTakes(ids);
    return true;
  }

  private async importOne(profile: string, take: PendingTake): Promise<void> {
    if (this.closed.has(take.take_id)) return;
    this.importing.add(take.take_id);
    try {
      await this.importOneNow(profile, take);
    } finally {
      this.importing.delete(take.take_id);
    }
  }

  private async importOneNow(profile: string, take: PendingTake): Promise<void> {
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
    const body = {
      grant_id: grantId,
      take_id: take.take_id,
      ...(takeIds.length ? { take_ids: takeIds } : {}),
      ...genOf(result?.gen ?? bodyOf(entry)?.gen),
      reason: 'not_imported',
      erased,
    };
    const sent = await this.postReport(profile, host, grantId, body, erased);
    if (sent.superseded) return;
    // The marker goes only once the board has a `yes` for it (for the ids it was sent for).
    if (erased === 'yes' && boardClosed(sent.answer))
      await this.acknowledge(profile, host, grantId, takeIds);
    // A report that did not get through is sent again: this take is not asked for twice.
    if (!boardClosed(sent.answer)) {
      this.unreported.set(take.take_id, {
        profile,
        host,
        grantId,
        takeIds,
        erased,
        body: sent.body,
      });
      this.persistReports();
    }
  }

  /**
   * One report to the store. Answered with open takes of the borrow (an entry whose answer was
   * lost), a `yes` is erased again and sent once more naming ours and theirs, unless one of them
   * is being imported just now. Persist only the original ids so a retry repeats the checks.
   */
  private async postReport(
    profile: string,
    host: string,
    grantId: string,
    body: Record<string, any>,
    erased: ErasedAnswer,
  ) {
    let answer = await this.deps.store.request('POST', '/shared/return', { body, profile });
    const open = erased === 'yes' ? openTakesOf(answer) : null;
    if (open && !this.isImporting(open)) {
      // A newer take of this grant has been imported meanwhile: its ids are in the live marker, and
      // erasing now would end the session just taken. Its own `yes` closes these ids.
      const newer = await this.supersededBy(profile, host, grantId, body);
      if (newer === 'yes') return { answer, body, superseded: true };
      // The marker could not be read: not erased now, the report stays and is sent again.
      if (newer === 'unknown') return { answer, body, superseded: false };
      const again = await this.eraseOnly(profile, host, grantId);
      if (again.erased === 'yes' && (await this.closeMissing(profile, open))) {
        const ids = [...new Set([...(Array.isArray(body.take_ids) ? body.take_ids : []), ...open])];
        this.closeTakes(ids);
        const extended = { ...body, take_id: ids[ids.length - 1], take_ids: ids };
        answer = await this.deps.store.request('POST', '/shared/return', {
          body: extended,
          profile,
        });
      }
    }
    return { answer, body, superseded: false };
  }

  /** Whether the marker of this grant here holds take ids the report does not name. */
  private async supersededBy(
    profile: string,
    host: string,
    grantId: string,
    body: Record<string, any>,
  ): Promise<'yes' | 'no' | 'unknown'> {
    try {
      if (!this.deps.markers) return 'no';
      const named = new Set<string>(
        (Array.isArray(body.take_ids) ? body.take_ids : []).map(String),
      );
      const markers = (await this.deps.markers?.(profile)) ?? [];
      const newer = markers.some(
        (m) =>
          m?.host === host &&
          m?.grant_id === grantId &&
          m?.erased !== true &&
          Array.isArray(m?.take_ids) &&
          (m.take_ids as unknown[]).some((id) => !named.has(String(id))),
      );
      return newer ? 'yes' : 'no';
    } catch {
      return 'unknown';
    }
  }

  private async resendReports(profile: string): Promise<void> {
    for (const [takeId, report] of [...this.unreported]) {
      if (report.profile !== profile) continue;
      const now = (this.deps.now ?? Date.now)();
      const last = this.retry.get(takeId);
      if (last && last.after > now) continue;
      const sent = await this.postReport(
        profile,
        report.host,
        report.grantId,
        report.body,
        report.erased,
      );
      this.retry.delete(takeId);
      report.body = sent.body;
      if (sent.superseded) {
        this.unreported.delete(takeId);
        this.persistReports();
        continue;
      }
      if (!boardClosed(sent.answer)) {
        this.persistReports();
        // An answer with a status is that report's own trouble: the others still go.
        if (sent.answer.kind === 'error') {
          const delay = Math.min(60_000, (last?.delay ?? 2_500) * 2);
          this.retry.set(takeId, { delay, after: now + delay });
          continue;
        }
        return;
      }
      this.unreported.delete(takeId);
      this.persistReports();
      if (report.erased === 'yes') {
        await this.acknowledge(profile, report.host, report.grantId, report.takeIds);
      }
    }
  }

  /**
   * No cipher came back. `not_written` closes the take at the board, so it is said only when the
   * extension has no trace of this take (a bridge restart forgets what it fetched, and a take
   * that was already imported must not be reported as nothing written). A take the extension
   * knows, or markers that cannot be read, are `unknown`.
   */
  private async noEntry(profile: string, take: PendingTake, _entry: { kind: string }) {
    // Whether the answer was refused or never arrived, no cipher reached the extension, so nothing
    // was written for this take. Said as `unknown`, a take with no marker would be held for good.
    let erased: ErasedAnswer = 'not_written';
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
    const report = (ids: string[] | undefined) => ({
      grant_id: out.grant_id,
      // The board looks a lease up by one take id: the newest one.
      ...(ids?.length ? { take_id: ids[ids.length - 1] } : {}),
      take_ids: ids,
      ...genOf(out.gen),
      reason,
      erased: out.erased,
    });
    let answer = await this.deps.store.request('POST', '/shared/return', {
      body: report(out.take_ids),
      profile,
    });
    // The store counts takes of this borrow that the report did not name (an entry whose answer
    // was lost): once more, erased again, naming ours and theirs, unless one of them is being
    // imported just now.
    const open = out.erased === 'yes' ? openTakesOf(answer) : null;
    if (open && !this.isImporting(open)) {
      const again = await this.eraseOnly(profile, account.host, out.grant_id);
      if (again.erased === 'yes' && (await this.closeMissing(profile, open))) {
        const ids = [...new Set([...(out.take_ids ?? []), ...open])];
        this.closeTakes(ids);
        answer = await this.deps.store.request('POST', '/shared/return', {
          body: report(ids),
          profile,
        });
      }
    }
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
