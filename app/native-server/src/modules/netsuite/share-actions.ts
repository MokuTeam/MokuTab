/**
 * Jobs the board gives this bridge for team sharing (design 2.3 step 3 and
 * 2.6): who owns the session of an account in a profile (`whoami`), and a
 * logout that is confirmed only when the server rejects the copy that was
 * handed out. `whoami` runs only for a profile and account the local policy
 * (`netsuite.team_share`) allows; a logout always may run. No answer carries a cookie value: the copy
 * the logout check uses lives in memory for that one call.
 */

import { isProfileAllowed } from '../../server/profile-policy';
import { fingerprint, normalizeAccountOrHost } from './account';
import { openTakesOf } from './share-import';
import { shareDecision, type SharePolicy } from './share-policy';
import { sessionCookie, type NsCookie, type SessionStateAnswer } from './session-tools';
import type { NsStoreClient } from './store-client';

/** The page the copy is tried against; the exact address is fixed by the live check (7.1, item 1). */
export const COPY_CHECK_PATH = '/app/center/card.nl';
/**
 * Whether the rejection sign has been checked against real NetSuite (design 7.1, item 1). Until
 * then a logout is never reported `confirmed`: the hold stays and the answer is `unknown`.
 */
export const COPY_CHECK_VERIFIED = false;
export const COPY_CHECK_TIMEOUT_MS = 10_000;
/** The role chooser: the session is alive and only needs a role, so it is never a rejection. */
const CHOOSER_PATH = /\/chooserole\.nl$/i;
/** A redirect to a login page of the account, not to the role chooser, rejects the copy. */
const LOGIN_REDIRECT =
  /\/app\/login\/(?:login|loginrouter|nllogin|enterpriselogin)|\/pages\/customerlogin|loginchallenge/i;
/** A login form in a 200 answer: a form that posts to a login page, with a password field. */
const LOGIN_FORM_ACTION = /<form[^>]+action=["'][^"']*(?:nllogin|login\.nl|loginrouter)/i;
const PASSWORD_FIELD = /<input[^>]+type=["']?password/i;
const BODY_LIMIT = 65_536;

/** accepted: the page works with the copy; rejected: sent to a login; unknown: not told. */
export type CopyVerdict = 'accepted' | 'rejected' | 'unknown';

export interface ShareActionDeps {
  store: NsStoreClient;
  policy(): SharePolicy;
  readCookies(profile: string, host: string): Promise<NsCookie[]>;
  sessionState(profile: string, host: string): Promise<SessionStateAnswer>;
  /** ns_logout to the profile's extension. */
  logout(
    profile: string,
    host: string,
    fp: string,
  ): Promise<{ requested: boolean; cleared: boolean; changed?: boolean }>;
  /** One GET with the copy to a page that needs a login, no redirects followed. */
  tryCopy(host: string, cookies: NsCookie[]): Promise<CopyVerdict>;
  connectedProfiles(): string[];
  /** Erase a borrowed session (recipient side, share-import.ts); the extension decides what is ours. */
  erase?(profile: string, host: string, grantId?: string): Promise<Record<string, unknown>>;
  now?(): number;
  /** The board has the result of an erase job: the extension may drop its marker. */
  ack?(profile: string, host: string, grantId: string, takeIds: string[]): Promise<unknown>;
  /** These takes are named in a `yes` just sent: none of them is imported afterwards. */
  close?(ids: readonly string[]): void;
  /** Whether any of these takes is being imported by this bridge now. */
  importing?(ids: readonly string[]): boolean;
  /** Check every connected profile before closing ids absent from the erase reply. */
  closeMissing?(profile: string, ids: readonly string[]): Promise<boolean>;
  /** Test seam: whether the rejection sign is verified (COPY_CHECK_VERIFIED). */
  copyCheckVerified?: boolean;
}

/** After the board did not answer a poll (an older board has no such route) this profile waits a while. */
export const POLL_BACKOFF_MS = 60_000;
/** A profile with no opt-in has no job to wait for but an erase: it is asked less often. */
export const IDLE_POLL_MS = 20_000;

export interface ShareJob {
  id: string;
  type: string;
  account?: string;
  user?: string;
  fp?: string;
  gen?: number | string;
  /** An erase job may name the lease it is for; a newer lease is then left alone. */
  grant_id?: string;
}

export interface ShareResult {
  id: string;
  type: string;
  [key: string]: unknown;
}

function bodyOf(answer: { kind: string; body?: any }): any {
  return answer.kind === 'ok' ? answer.body : null;
}

export class ShareActions {
  private readonly quietUntil = new Map<string, number>();
  private readonly idleUntil = new Map<string, number>();
  private readonly answered = new Map<string, ShareResult>();

  constructor(private readonly deps: ShareActionDeps) {}

  /** One poll for one profile: fetch its jobs, run them, post each result. Returns how many ran. */
  async pollOnce(profile: string): Promise<number> {
    const now = (this.deps.now ?? Date.now)();
    if (now < (this.quietUntil.get(profile) ?? 0)) return 0;
    if (this.deps.policy().allow.every((pair) => pair.profile !== profile)) {
      if (now < (this.idleUntil.get(profile) ?? 0)) return 0;
      this.idleUntil.set(profile, now + IDLE_POLL_MS);
    }
    // The bridge's timer is not an agent, but it cannot reach a profile the allowlist excludes.
    if (!isProfileAllowed(profile)) return 0;
    const answer = await this.deps.store.request('GET', '/shared/actions', {
      query: { profile },
      profile,
    });
    if (answer.kind !== 'ok') {
      this.quietUntil.set(profile, now + POLL_BACKOFF_MS);
      return 0;
    }
    const jobs: ShareJob[] = Array.isArray(bodyOf(answer)?.actions) ? bodyOf(answer).actions : [];
    let ran = 0;
    for (const job of jobs.slice(0, 8)) {
      if (!job || typeof job.id !== 'string' || typeof job.type !== 'string') continue;
      // A logout whose answer was lost comes again: it is answered with what it found the first
      // time, not run once more (the session it ended is gone, which would read as "changed").
      const result = this.answered.get(job.id) ?? (await this.run(profile, job));
      let posted = await this.deps.store.request('POST', '/shared/actions/result', {
        body: result,
        profile,
      });
      // The store counts takes of this borrow the answer did not name (a 409 `open_takes`): once
      // more, erased again, naming ours and theirs, unless one of them is being imported now.
      const open = job.type === 'erase' && result.erased === 'yes' ? openTakesOf(posted) : null;
      if (open && !this.deps.importing?.(open)) {
        const again = await this.run(profile, job);
        if (again.erased === 'yes' && (await this.deps.closeMissing?.(profile, open))) {
          const ours = Array.isArray(result.take_ids) ? result.take_ids.map(String) : [];
          const ids = [...new Set([...ours, ...open])];
          this.deps.close?.(ids);
          // The job is spent at the store: the repeat goes to the report route, which names the borrow.
          posted = await this.deps.store.request('POST', '/shared/return', {
            body: {
              grant_id: again.grant_id,
              take_id: ids[ids.length - 1],
              take_ids: ids,
              erased: 'yes',
              reason: 'returned',
            },
            profile,
          });
        }
      }
      // An erase the board has a `yes` for is done (a refused result post says nothing about the lease): the marker can go.
      if (
        job.type === 'erase' &&
        posted.kind === 'ok' &&
        result.erased === 'yes' &&
        typeof result.grant_id === 'string'
      ) {
        const host = normalizeAccountOrHost(job.account)?.host;
        if (host) {
          const takeIds = Array.isArray(result.take_ids) ? result.take_ids.map(String) : [];
          await this.deps.ack?.(profile, host, result.grant_id, takeIds).catch(() => undefined);
        }
      }
      // A late answer for one spent job must not delay the rest of the profile.
      if (posted.kind === 'error' && posted.status === 404 && posted.code === 'none') {
        this.answered.delete(job.id);
        continue;
      }
      if (job.type === 'logout' && posted.kind !== 'ok') {
        this.answered.set(job.id, result);
        if (this.answered.size > 32) this.answered.delete(this.answered.keys().next().value!);
      } else {
        this.answered.delete(job.id);
      }
      if (posted.kind !== 'ok') {
        // The board did not take the result: leave it alone for a while, the job comes again.
        this.quietUntil.set(profile, now + POLL_BACKOFF_MS);
        break;
      }
      ran += 1;
    }
    return ran;
  }

  async run(profile: string, job: ShareJob): Promise<ShareResult> {
    const base = { id: job.id, type: job.type };
    const account = normalizeAccountOrHost(job.account);
    if (!account) return { ...base, error: 'failed', reason: 'not_an_account' };
    // Erasing a borrowed session is the recipient's own business: the offer policy does not apply.
    if (job.type === 'erase') {
      if (!this.deps.erase) return { ...base, error: 'failed', reason: 'unknown_type' };
      try {
        return {
          ...base,
          ...(await this.deps.erase(
            profile,
            account.host,
            typeof job.grant_id === 'string' ? job.grant_id : undefined,
          )),
        };
      } catch {
        return { ...base, erased: 'unknown' };
      }
    }
    try {
      // Ending access is always allowed: a deny added after the grant must not keep a copy alive.
      if (job.type === 'logout') return { ...base, ...(await this.logout(profile, account, job)) };
      if (job.type === 'whoami') {
        const decision = shareDecision(this.deps.policy(), profile, account.account);
        if (!decision.allowed) return { ...base, error: 'policy', reason: decision.reason };
        return { ...base, ...(await this.whoami(profile, account)) };
      }
    } catch {
      return job.type === 'logout'
        ? { ...base, logout: 'unknown', reason: 'failed' }
        : { ...base, error: 'failed' };
    }
    return { ...base, error: 'failed', reason: 'unknown_type' };
  }

  /** Who this profile is logged in as, and the fp of its current session cookie. */
  async whoami(profile: string, account: { account: string; host: string }) {
    const cookies = await this.deps.readCookies(profile, account.host);
    const session = sessionCookie(cookies, account.host);
    if (!session || typeof session.value !== 'string' || session.value === '') {
      return { error: 'no_session' };
    }
    const probe = await this.deps.sessionState(profile, account.host);
    const identity = typeof probe === 'string' ? undefined : probe.identity;
    const state = typeof probe === 'string' ? probe : probe.state;
    if (state === 'dead') return { error: 'no_session' };
    const fp = fingerprint(session.value);
    // No user means "not known": the board treats that as a mismatch.
    if (state !== 'alive' || !identity?.user) return { account: account.account, fp };
    return { account: account.account, user: identity.user, fp };
  }

  /**
   * Log out and say whether the copy handed to the recipient is dead. Confirmed
   * only when the live session still was the one handed out (same fp and
   * generation) and the server then rejected the copy; anything else leaves the
   * hold in place (`unknown`).
   */
  async logout(profile: string, account: { account: string; host: string }, job: ShareJob) {
    const unknown = (reason: string) => ({ logout: 'unknown', reason });
    if (!job.user || !job.fp || job.gen === undefined || job.gen === null) {
      return unknown('bad_job');
    }
    const local = sessionCookie(await this.deps.readCookies(profile, account.host), account.host);
    if (!local || fingerprint(local.value) !== job.fp) return unknown('session_changed');
    const entry = await this.deps.store.request('GET', '/entry', {
      query: { account: account.account, user: job.user },
      profile,
    });
    const body = bodyOf(entry);
    const cookies: NsCookie[] = Array.isArray(body?.cookies) ? body.cookies : [];
    const copySession = sessionCookie(cookies, account.host);
    if (!copySession || fingerprint(copySession.value) !== job.fp) return unknown('copy_changed');
    if (String(body?.generation ?? '') !== String(job.gen)) return unknown('generation_changed');
    // A control first: the copy must be accepted before the logout, or its refusal afterwards means nothing.
    const before = await this.deps.tryCopy(account.host, cookies);
    const out = await this.deps.logout(profile, account.host, job.fp);
    if (out.changed) return unknown('session_changed');
    if (!out.requested) return { logout: 'failed', reason: 'request_failed' };
    const after = await this.deps.tryCopy(account.host, cookies);
    if (before !== 'accepted') return unknown('control_failed');
    if (after !== 'rejected') return unknown('not_recognised');
    if (!(this.deps.copyCheckVerified ?? COPY_CHECK_VERIFIED)) return unknown('sign_not_verified');
    return { logout: 'confirmed' };
  }
}

/** The path of a redirect target on the account host, or null for anything else (another host, bad URL). */
function redirectPath(location: string, host: string): string | null {
  try {
    const url = new URL(location, `https://${host}`);
    return url.hostname === host ? url.pathname : null;
  } catch {
    return null;
  }
}

/**
 * The real copy check: one GET with the copy as its only cookies, redirects not
 * followed, through this process (not a browser tool that would write a network
 * log). Rejected = a redirect to a login page, or a login form in the answer.
 */
export async function tryCopyAgainstNetSuite(
  host: string,
  cookies: NsCookie[],
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = COPY_CHECK_TIMEOUT_MS,
): Promise<CopyVerdict> {
  const header = cookies
    .filter((c) => c.domain === host || c.domain === `.${host}`)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
  if (!header) return 'unknown';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`https://${host}${COPY_CHECK_PATH}`, {
      method: 'GET',
      headers: { Cookie: header },
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location') ?? '';
      const path = redirectPath(location, host);
      if (path === null) return 'unknown';
      if (CHOOSER_PATH.test(path)) return 'accepted';
      return LOGIN_REDIRECT.test(path) ? 'rejected' : 'unknown';
    }
    if (response.status !== 200) return 'unknown';
    const text = (await response.text()).slice(0, BODY_LIMIT);
    if (LOGIN_FORM_ACTION.test(text) && PASSWORD_FIELD.test(text)) return 'rejected';
    return text.trim() === '' ? 'unknown' : 'accepted';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}
