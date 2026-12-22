import { fingerprint } from './account';
import {
  COPY_CHECK_PATH,
  POLL_BACKOFF_MS,
  ShareActions,
  tryCopyAgainstNetSuite,
  type ShareActionDeps,
} from './share-actions';
import type { SharePolicy } from './share-policy';
import type { NsCookie } from './session-tools';

const HOST = '1234567.app.netsuite.com';
const SECRET = 'JSESSION-secret-value-1';
const OTHER = 'JSESSION-secret-value-2';

const cookie = (value: string): NsCookie => ({
  name: 'JSESSIONID',
  value,
  domain: HOST,
  path: '/',
  secure: true,
  httpOnly: true,
});

const policy = (over: Partial<SharePolicy> = {}): SharePolicy => ({
  allow: [{ profile: 'work', account: '1234567' }],
  denyAccounts: [],
  moduleDenyAccounts: [],
  moduleAllowAccounts: null,
  moduleProfiles: null,
  problem: null,
  ...over,
});

function build(over: Partial<ShareActionDeps> = {}, entry: any = null) {
  const requests: Array<{ method: string; route: string; body?: unknown }> = [];
  const logouts: string[] = [];
  const deps: ShareActionDeps = {
    store: {
      request: async (method: string, route: string, options: any = {}) => {
        requests.push({ method, route, body: options.body });
        if (route === '/shared/actions') return { kind: 'ok', status: 200, body: entry };
        if (route === '/entry') {
          return {
            kind: 'ok',
            status: 200,
            body: { cookies: [cookie(SECRET)], generation: 3, user: 'user@example.com' },
          };
        }
        return { kind: 'ok', status: 200, body: {} };
      },
    } as any,
    policy: () => policy(),
    readCookies: async () => [cookie(SECRET)],
    sessionState: async () => ({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: null },
    }),
    logout: async (_profile, host) => {
      logouts.push(host);
      return { requested: true, cleared: true };
    },
    tryCopy: async () => 'rejected',
    connectedProfiles: () => ['work'],
    ...over,
  };
  return { actions: new ShareActions(deps), requests, logouts };
}

const logoutJob = {
  id: 'a1',
  type: 'logout',
  account: '1234567',
  user: 'user@example.com',
  fp: fingerprint(SECRET),
  gen: 3,
};

describe('whoami', () => {
  test('answers account, user and the fp of the current session, no value', async () => {
    const { actions } = build();
    const out = await actions.run('work', { id: 'w1', type: 'whoami', account: '1234567' });
    expect(out).toEqual({
      id: 'w1',
      type: 'whoami',
      account: '1234567',
      user: 'user@example.com',
      fp: fingerprint(SECRET),
    });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  test('leaves the user out when it is not known', async () => {
    const { actions } = build({ sessionState: async () => ({ state: 'unknown' }) });
    const out: any = await actions.run('work', { id: 'w1', type: 'whoami', account: '1234567' });
    expect(out.user).toBeUndefined();
    expect(out.fp).toBe(fingerprint(SECRET));
  });

  test('says no_session without a session cookie or on a dead session', async () => {
    const none = build({ readCookies: async () => [] });
    expect(
      await none.actions.run('work', { id: 'w', type: 'whoami', account: '1234567' }),
    ).toMatchObject({
      error: 'no_session',
    });
    const empty = build({ readCookies: async () => [cookie('')] });
    expect(
      await empty.actions.run('work', { id: 'w', type: 'whoami', account: '1234567' }),
    ).toMatchObject({ error: 'no_session' });
    const dead = build({ sessionState: async () => ({ state: 'dead' }) });
    expect(
      await dead.actions.run('work', { id: 'w', type: 'whoami', account: '1234567' }),
    ).toMatchObject({
      error: 'no_session',
    });
  });

  test.each([
    ['not opted in', policy({ allow: [] })],
    ['a deny list entry', policy({ denyAccounts: ['1234567'] })],
    ['another profile', policy({ allow: [{ profile: 'home', account: '1234567' }] })],
    ['an unreadable config', policy({ problem: 'bad json' })],
  ])('refuses with policy: %s', async (_name, p) => {
    const { actions, logouts } = build({ policy: () => p });
    const out = await actions.run('work', { id: 'w', type: 'whoami', account: '1234567' });
    expect(out).toMatchObject({ error: 'policy' });
    expect(logouts).toEqual([]);
  });

  test('a read failure is a plain failure, not a thrown error', async () => {
    const { actions } = build({
      readCookies: async () => {
        throw new Error(`boom ${SECRET}`);
      },
    });
    const out = await actions.run('work', { id: 'w', type: 'whoami', account: '1234567' });
    expect(out).toEqual({ id: 'w', type: 'whoami', error: 'failed' });
  });
});

describe('logout', () => {
  test('confirmed only after the server rejected the copy', async () => {
    const { actions, logouts } = build();
    expect(await actions.run('work', logoutJob)).toEqual({
      id: 'a1',
      type: 'logout',
      logout: 'confirmed',
    });
    expect(logouts).toEqual([HOST]);
  });

  test('a copy the server still accepts or cannot judge stays unknown', async () => {
    const { actions } = build({ tryCopy: async () => 'unknown' });
    expect(await actions.run('work', logoutJob)).toMatchObject({
      logout: 'unknown',
      reason: 'not_recognised',
    });
  });

  test('does not log out when the live session is not the one handed out', async () => {
    const { actions, logouts } = build({ readCookies: async () => [cookie(OTHER)] });
    expect(await actions.run('work', logoutJob)).toMatchObject({
      logout: 'unknown',
      reason: 'session_changed',
    });
    expect(logouts).toEqual([]);
  });

  test('does not log out when the store copy or its generation differs', async () => {
    const moved = build();
    expect(await moved.actions.run('work', { ...logoutJob, gen: 4 })).toMatchObject({
      logout: 'unknown',
      reason: 'generation_changed',
    });
    expect(moved.logouts).toEqual([]);
    const other = build({
      store: {
        request: async () => ({ kind: 'ok', status: 200, body: { cookies: [cookie(OTHER)] } }),
      } as any,
    });
    expect(await other.actions.run('work', logoutJob)).toMatchObject({
      logout: 'unknown',
      reason: 'copy_changed',
    });
    expect(other.logouts).toEqual([]);
  });

  test('a job without user or fp is not run', async () => {
    const { actions, logouts } = build();
    expect(await actions.run('work', { ...logoutJob, user: undefined })).toMatchObject({
      logout: 'unknown',
      reason: 'bad_job',
    });
    expect(await actions.run('work', { ...logoutJob, fp: undefined })).toMatchObject({
      reason: 'bad_job',
    });
    expect(logouts).toEqual([]);
  });

  test('a logout request that did not go out is failed', async () => {
    const { actions } = build({ logout: async () => ({ requested: false, cleared: false }) });
    expect(await actions.run('work', logoutJob)).toMatchObject({ logout: 'failed' });
  });

  test('policy refuses before anything is read or sent', async () => {
    const { actions, logouts, requests } = build({ policy: () => policy({ allow: [] }) });
    expect(await actions.run('work', logoutJob)).toMatchObject({ error: 'policy' });
    expect(logouts).toEqual([]);
    expect(requests).toEqual([]);
  });

  test('no answer carries a cookie value', async () => {
    const { actions } = build();
    for (const result of [
      await actions.run('work', logoutJob),
      await actions.run('work', { ...logoutJob, fp: 'ffffffff' }),
      await actions.run('work', { id: 'w', type: 'whoami', account: '1234567' }),
    ]) {
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
  });
});

describe('pollOnce', () => {
  test('runs each job and posts its result', async () => {
    const { actions, requests } = build(
      {},
      { actions: [{ id: 'w1', type: 'whoami', account: '1234567' }, logoutJob, { nope: true }] },
    );
    expect(await actions.pollOnce('work')).toBe(2);
    const posts = requests.filter((r) => r.route === '/shared/actions/result');
    expect(posts.map((p) => (p.body as any).id)).toEqual(['w1', 'a1']);
  });

  test('a board without the route is not asked again for a minute', async () => {
    let clock = 1000;
    const asked: string[] = [];
    const { actions } = build({
      now: () => clock,
      store: {
        request: async (_method: string, route: string) => {
          asked.push(route);
          return { kind: 'error', status: 404, code: 'http_404', body: null };
        },
      } as any,
    });
    expect(await actions.pollOnce('work')).toBe(0);
    expect(await actions.pollOnce('work')).toBe(0);
    expect(asked).toHaveLength(1);
    clock += POLL_BACKOFF_MS + 1;
    await actions.pollOnce('work');
    expect(asked).toHaveLength(2);
  });

  test("an erase job runs without an opt-in, because the offer policy is not the recipient's", async () => {
    const erased: string[] = [];
    const { actions } = build({
      policy: () => policy({ allow: [] }),
      erase: async (_profile, host) => {
        erased.push(host);
        return { erased: 'yes', grant_id: 'g', take_ids: ['t1'], gen: 3 };
      },
    });
    expect(await actions.run('work', { id: 'e1', type: 'erase', account: '1234567' })).toEqual({
      id: 'e1',
      type: 'erase',
      erased: 'yes',
      grant_id: 'g',
      take_ids: ['t1'],
      gen: 3,
    });
    expect(erased).toEqual([HOST]);
  });

  test('an erase that throws is unknown, and without the dependency it is refused', async () => {
    const thrower = build({
      erase: async () => {
        throw new Error('no extension');
      },
    });
    expect(
      await thrower.actions.run('work', { id: 'e', type: 'erase', account: '1234567' }),
    ).toEqual({
      id: 'e',
      type: 'erase',
      erased: 'unknown',
    });
    const none = build();
    expect(
      await none.actions.run('work', { id: 'e', type: 'erase', account: '1234567' }),
    ).toMatchObject({
      error: 'failed',
    });
  });

  test('an unknown job type is answered, not run', async () => {
    const { actions } = build();
    expect(await actions.run('work', { id: 'x', type: 'format_disk', account: '1234567' })).toEqual(
      {
        id: 'x',
        type: 'format_disk',
        error: 'failed',
        reason: 'unknown_type',
      },
    );
  });
});

describe('tryCopyAgainstNetSuite', () => {
  const answer = (status: number, init: { location?: string; body?: string } = {}) =>
    (async () =>
      new Response(init.body ?? '', {
        status,
        headers: init.location ? { location: init.location } : {},
      })) as unknown as typeof fetch;

  test('a redirect to the login page is a rejection', async () => {
    expect(
      await tryCopyAgainstNetSuite(
        HOST,
        [cookie(SECRET)],
        answer(302, { location: '/app/login/login.nl' }),
      ),
    ).toBe('rejected');
  });

  test('a 200 with a login form is a rejection', async () => {
    const body = '<form action="/app/login/nllogin.nl"><input name="password"></form>';
    expect(await tryCopyAgainstNetSuite(HOST, [cookie(SECRET)], answer(200, { body }))).toBe(
      'rejected',
    );
  });

  test('anything not recognised is unknown, including a page that works', async () => {
    expect(
      await tryCopyAgainstNetSuite(
        HOST,
        [cookie(SECRET)],
        answer(200, { body: '<html>Home</html>' }),
      ),
    ).toBe('unknown');
    expect(
      await tryCopyAgainstNetSuite(HOST, [cookie(SECRET)], answer(302, { location: '/somewhere' })),
    ).toBe('unknown');
    expect(await tryCopyAgainstNetSuite(HOST, [cookie(SECRET)], answer(500))).toBe('unknown');
    expect(await tryCopyAgainstNetSuite(HOST, [], answer(302, { location: '/app/login/x' }))).toBe(
      'unknown',
    );
    const boom = (async () => {
      throw new Error('net');
    }) as unknown as typeof fetch;
    expect(await tryCopyAgainstNetSuite(HOST, [cookie(SECRET)], boom)).toBe('unknown');
  });

  test('sends only the account host cookies, no redirect following, to the fixed page', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const spy = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response('', { status: 302, headers: { location: '/app/login/x' } });
    }) as unknown as typeof fetch;
    await tryCopyAgainstNetSuite(
      HOST,
      [cookie(SECRET), { ...cookie('x'), name: 'other', domain: 'evil.example.com' }],
      spy,
    );
    expect(seen!.url).toBe(`https://${HOST}${COPY_CHECK_PATH}`);
    expect(seen!.init.redirect).toBe('manual');
    expect((seen!.init.headers as any).Cookie).toBe(`JSESSIONID=${SECRET}`);
  });
});
