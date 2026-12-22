/**
 * Jobs the board gives this bridge for team sharing (design 2.3 step 3 and
 * 2.6): who owns the session of an account in a profile (`whoami`), and a
 * logout that is confirmed only when the server rejects the copy that was
 * handed out. Each job runs only for a profile and account the local policy
 * (`netsuite.team_share`) allows. No answer carries a cookie value: the copy
 * the logout check uses lives in memory for that one call.
 */

import { fingerprint, normalizeAccountOrHost } from './account';
import { shareDecision, type SharePolicy } from './share-policy';
import { sessionCookie, type NsCookie, type SessionStateAnswer } from './session-tools';
import type { NsStoreClient } from './store-client';

/** The page the copy is tried against; the exact address is fixed by the live check (7.1, item 1). */
export const COPY_CHECK_PATH = '/app/center/card.nl';
/** A redirect to one of these paths, or a login form in the answer, means the server rejected the copy. */
const LOGIN_PATH = /\/app\/login\/|\/pages\/customerlogin|loginchallenge|\/next\/app\/login\//i;
const LOGIN_FORM = /<form[^>]+(?:login|nllogin)|name=["']?(?:password|ns-login-password)/i;
const BODY_LIMIT = 65_536;

export type CopyVerdict = 'rejected' | 'unknown';

export interface ShareActionDeps {
  store: NsStoreClient;
  policy(): SharePolicy;
  readCookies(profile: string, host: string): Promise<NsCookie[]>;
  sessionState(profile: string, host: string): Promise<SessionStateAnswer>;
  /** ns_logout to the profile's extension. */
  logout(profile: string, host: string): Promise<{ requested: boolean; cleared: boolean }>;
  /** One GET with the copy to a page that needs a login, no redirects followed. */
  tryCopy(host: string, cookies: NsCookie[]): Promise<CopyVerdict>;
  connectedProfiles(): string[];
  /** Erase a borrowed session (recipient side, share-import.ts); the extension decides what is ours. */
  erase?(profile: string, host: string): Promise<Record<string, unknown>>;
  now?(): number;
}

/** After the board did not answer a poll (an older board has no such route) this profile waits a while. */
export const POLL_BACKOFF_MS = 60_000;

export interface ShareJob {
  id: string;
  type: string;
  account?: string;
  user?: string;
  fp?: string;
  gen?: number | string;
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

  constructor(private readonly deps: ShareActionDeps) {}

  /** One poll for one profile: fetch its jobs, run them, post each result. Returns how many ran. */
  async pollOnce(profile: string): Promise<number> {
    const now = (this.deps.now ?? Date.now)();
    if (now < (this.quietUntil.get(profile) ?? 0)) return 0;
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
      const result = await this.run(profile, job);
      await this.deps.store.request('POST', '/shared/actions/result', { body: result, profile });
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
        return { ...base, ...(await this.deps.erase(profile, account.host)) };
      } catch {
        return { ...base, erased: 'unknown' };
      }
    }
    const decision = shareDecision(this.deps.policy(), profile, account.account);
    if (!decision.allowed) return { ...base, error: 'policy', reason: decision.reason };
    try {
      if (job.type === 'whoami') return { ...base, ...(await this.whoami(profile, account)) };
      if (job.type === 'logout') return { ...base, ...(await this.logout(profile, account, job)) };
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
    if (!job.user || !job.fp) return unknown('bad_job');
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
    if (job.gen !== undefined && String(body?.generation ?? '') !== String(job.gen)) {
      return unknown('generation_changed');
    }
    const out = await this.deps.logout(profile, account.host);
    if (!out.requested) return { logout: 'failed', reason: 'request_failed' };
    const verdict = await this.deps.tryCopy(account.host, cookies);
    if (verdict === 'rejected') return { logout: 'confirmed' };
    return unknown('not_recognised');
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
): Promise<CopyVerdict> {
  const header = cookies
    .filter((c) => c.domain === host || c.domain === `.${host}`)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
  if (!header) return 'unknown';
  try {
    const response = await fetchImpl(`https://${host}${COPY_CHECK_PATH}`, {
      method: 'GET',
      headers: { Cookie: header },
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location') ?? '';
      return LOGIN_PATH.test(location) ? 'rejected' : 'unknown';
    }
    if (response.status !== 200) return 'unknown';
    const text = (await response.text()).slice(0, BODY_LIMIT);
    return LOGIN_FORM.test(text) ? 'rejected' : 'unknown';
  } catch {
    return 'unknown';
  }
}
