import { fingerprint } from './account';
import {
  COPY_CHECK_PATH,
  IDLE_POLL_MS,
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
  const logoutFps: string[] = [];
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
    logout: async (_profile, host, fp) => {
      logouts.push(host);
      logoutFps.push(fp);
      return { requested: true, cleared: true };
    },
    tryCopy: async () => (logouts.length ? 'rejected' : 'accepted'),
    copyCheckVerified: true,
    connectedProfiles: () => ['work'],
    ...over,
  };
  return { actions: new ShareActions(deps), requests, logouts, logoutFps };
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

  test('a copy that still works after the logout stays unknown', async () => {
    const { actions } = build({ tryCopy: async () => 'accepted' });
    expect(await actions.run('work', logoutJob)).toMatchObject({
      logout: 'unknown',
      reason: 'not_recognised',
    });
  });

  test('without a control (the copy was not accepted before the logout) nothing is confirmed, but the logout still ran', async () => {
    const { actions, logouts } = build({ tryCopy: async () => 'rejected' });
    expect(await actions.run('work', logoutJob)).toMatchObject({
      logout: 'unknown',
      reason: 'control_failed',
    });
    expect(logouts).toEqual([HOST]);
  });

  test('until the rejection sign is verified against NetSuite, the answer is unknown', async () => {
    const { actions } = build({ copyCheckVerified: undefined });
    expect(await actions.run('work', logoutJob)).toMatchObject({
      logout: 'unknown',
      reason: 'sign_not_verified',
    });
  });

  test('a logout whose answer was lost is answered again with the first result, not run twice', async () => {
    let posts = 0;
    let clock = 1000;
    const jobs = { actions: [logoutJob] };
    const { actions, logouts } = build({
      now: () => clock,
      store: {
        request: async (_m: string, route: string) => {
          if (route === '/shared/actions') return { kind: 'ok', status: 200, body: jobs };
          if (route === '/entry')
            return {
              kind: 'ok',
              status: 200,
              body: { cookies: [cookie(SECRET)], generation: 3, user: 'user@example.com' },
            };
          if (route === '/shared/actions/result') {
            posts += 1;
            return posts === 1
              ? { kind: 'no_store', reason: 'lost' }
              : { kind: 'ok', status: 200, body: {} };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
    });
    await actions.pollOnce('work');
    clock += POLL_BACKOFF_MS + 1;
    await actions.pollOnce('work');
    expect(posts).toBe(2);
    expect(logouts).toHaveLength(1);
  });

  test('a profile with no opt-in is asked every 20 s, one with an opt-in every time', async () => {
    let clock = 1000;
    const idle = build({ now: () => clock, policy: () => policy({ allow: [] }) });
    await idle.actions.pollOnce('work');
    clock += 5_000;
    await idle.actions.pollOnce('work');
    expect(idle.requests.filter((r) => r.route === '/shared/actions')).toHaveLength(1);
    clock += IDLE_POLL_MS;
    await idle.actions.pollOnce('work');
    expect(idle.requests.filter((r) => r.route === '/shared/actions')).toHaveLength(2);
    const opted = build({ now: () => clock });
    await opted.actions.pollOnce('work');
    clock += 5_000;
    await opted.actions.pollOnce('work');
    expect(opted.requests.filter((r) => r.route === '/shared/actions')).toHaveLength(2);
  });

  test('a profile outside MOKUTAB_AGENT_PROFILES is not polled at all', async () => {
    const before = process.env.MOKUTAB_AGENT_PROFILES;
    try {
      process.env.MOKUTAB_AGENT_PROFILES = 'agent';
      const { actions, requests } = build();
      expect(await actions.pollOnce('work')).toBe(0);
      expect(requests).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.MOKUTAB_AGENT_PROFILES;
      else process.env.MOKUTAB_AGENT_PROFILES = before;
    }
  });

  test('the logout names the session it checked, and a changed session is not logged out or confirmed', async () => {
    const named = build();
    await named.actions.run('work', logoutJob);
    expect(named.logoutFps).toEqual([fingerprint(SECRET)]);
    const changed = build({
      logout: async () => ({ requested: false, cleared: false, changed: true }),
    });
    expect(await changed.actions.run('work', logoutJob)).toEqual({
      id: 'a1',
      type: 'logout',
      logout: 'unknown',
      reason: 'session_changed',
    });
  });

  test('a deny added after the grant does not stop the logout, but still stops whoami', async () => {
    const { actions, logouts } = build({ policy: () => policy({ denyAccounts: ['1234567'] }) });
    expect(await actions.run('work', logoutJob)).toMatchObject({ logout: 'confirmed' });
    expect(logouts).toEqual([HOST]);
    expect(
      await actions.run('work', { id: 'w', type: 'whoami', account: '1234567' }),
    ).toMatchObject({ error: 'policy' });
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
    expect(await actions.run('work', { ...logoutJob, gen: undefined })).toMatchObject({
      reason: 'bad_job',
    });
    expect(logouts).toEqual([]);
  });

  test('a logout request that did not go out is failed', async () => {
    const { actions } = build({ logout: async () => ({ requested: false, cleared: false }) });
    expect(await actions.run('work', logoutJob)).toMatchObject({ logout: 'failed' });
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

  test('a result the board did not take pauses the profile and leaves the other jobs for later', async () => {
    let clock = 1000;
    const posts: string[] = [];
    const jobs = {
      actions: [
        { id: 'w1', type: 'whoami', account: '1234567' },
        { id: 'w2', type: 'whoami', account: '1234567' },
      ],
    };
    const { actions } = build({
      now: () => clock,
      store: {
        request: async (method: string, route: string, options: any = {}) => {
          if (route === '/shared/actions') return { kind: 'ok', status: 200, body: jobs };
          if (route === '/shared/actions/result') {
            posts.push(options.body.id);
            return { kind: 'no_store', reason: 'down' };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
    });
    await actions.pollOnce('work');
    expect(posts).toEqual(['w1']);
    await actions.pollOnce('work');
    expect(posts).toEqual(['w1']);
    clock += POLL_BACKOFF_MS + 1;
    await actions.pollOnce('work');
    expect(posts).toEqual(['w1', 'w1']);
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

  test('an erase the board has a yes for is acknowledged, one it did not get is not', async () => {
    const acks: string[] = [];
    const erase = async () => ({ erased: 'yes', grant_id: 'g1', take_ids: ['t1'], gen: 3 });
    const ok = build(
      {
        erase,
        ack: async (_p, host, grant, ids) => void acks.push(`${host} ${grant} ${ids.join(',')}`),
      },
      { actions: [{ id: 'e1', type: 'erase', account: '1234567' }] },
    );
    await ok.actions.pollOnce('work');
    expect(acks).toEqual([`${HOST} g1 t1`]);

    acks.length = 0;
    const lost = build({
      erase,
      ack: async (_p, host, grant, ids) => void acks.push(`${host} ${grant} ${ids.join(',')}`),
      store: {
        request: async (_m: string, route: string) =>
          route === '/shared/actions'
            ? {
                kind: 'ok',
                status: 200,
                body: { actions: [{ id: 'e1', type: 'erase', account: '1234567' }] },
              }
            : { kind: 'no_store', reason: 'x' },
      } as any,
    });
    await lost.actions.pollOnce('work');
    expect(acks).toEqual([]);
  });

  test('a late 404 does not delay a second erase job', async () => {
    const jobs = ['late', 'current'].map((id) => ({ id, type: 'erase', account: '1234567' }));
    const posts: string[] = [];
    const { actions } = build({
      erase: async () => ({ erased: 'not_written' }),
      store: {
        request: async (_m: string, route: string, options: any) => {
          if (route === '/shared/actions') return { kind: 'ok', body: { actions: jobs } };
          posts.push(options.body.id);
          return { kind: 'error', status: 404, code: 'none' };
        },
      } as any,
    });
    await actions.pollOnce('work');
    expect(posts).toEqual(['late', 'current']);
  });

  test('an erase result answered with open takes is sent once more naming them, and acknowledged for ours', async () => {
    const posts: any[] = [];
    const results: any[] = [];
    const closed: string[] = [];
    const acks: any[] = [];
    const open = 'take-0000000009';
    const { actions } = build({
      erase: async () => ({ erased: 'yes', grant_id: 'g1', take_ids: ['t1'], gen: 3 }),
      ack: async (_p, _h, grant, ids) => void acks.push([grant, ids]),
      closeMissing: async () => true,
      close: (ids) => void closed.push(...ids),
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/actions')
            return {
              kind: 'ok',
              status: 200,
              body: { actions: [{ id: 'e1', type: 'erase', account: '1234567' }] },
            };
          if (route === '/shared/actions/result') {
            results.push(options.body);
            return {
              kind: 'error',
              status: 409,
              code: 'open_takes',
              body: { open_take_ids: [open] },
            };
          }
          if (route === '/shared/return') {
            posts.push(options.body);
            return { kind: 'ok', status: 200, body: {} };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
    });
    await actions.pollOnce('work');
    // The spent job is not answered twice: the repeat goes to the report route.
    expect(results).toHaveLength(1);
    expect(posts).toEqual([
      { grant_id: 'g1', take_id: open, take_ids: ['t1', open], erased: 'yes', reason: 'returned' },
    ]);
    expect(acks).toEqual([['g1', ['t1']]]);
    // What the yes names is closed: its entry is never written later.
    expect(closed).toEqual(['t1', open]);
  });

  test('a refused result post says nothing about the lease: 404 none keeps the marker', async () => {
    const acks: string[] = [];
    const refused = build({
      erase: async () => ({ erased: 'yes', grant_id: 'g1', take_ids: ['t1'], gen: 3 }),
      ack: async (_p, _host, grant) => void acks.push(grant),
      store: {
        request: async (_m: string, route: string) =>
          route === '/shared/actions'
            ? {
                kind: 'ok',
                status: 200,
                body: { actions: [{ id: 'e1', type: 'erase', account: '1234567' }] },
              }
            : { kind: 'error', status: 404, code: 'none', body: {} },
      } as any,
    });
    await refused.actions.pollOnce('work');
    expect(acks).toEqual([]);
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
  const verdict = (f: typeof fetch) => tryCopyAgainstNetSuite(HOST, [cookie(SECRET)], f);

  test('a redirect to a login page is a rejection', async () => {
    expect(await verdict(answer(302, { location: '/app/login/login.nl' }))).toBe('rejected');
    expect(await verdict(answer(302, { location: '/pages/customerlogin.jsp' }))).toBe('rejected');
  });

  test('the role chooser is a live session, never a rejection', async () => {
    expect(await verdict(answer(302, { location: '/app/login/secure/chooserole.nl' }))).toBe(
      'accepted',
    );
    expect(await verdict(answer(302, { location: '/app/center/chooserole.nl' }))).toBe('accepted');
  });

  test('only the path of a redirect on the account host counts, not its query or another host', async () => {
    // A login page that merely mentions the chooser in a query is still a rejection.
    expect(
      await verdict(
        answer(302, { location: '/app/login/login.nl?next=/app/login/secure/chooserole.nl' }),
      ),
    ).toBe('rejected');
    // A chooser path on another host is nobody's session.
    expect(await verdict(answer(302, { location: 'https://evil.example.com/chooserole.nl' }))).toBe(
      'unknown',
    );
    expect(
      await verdict(answer(302, { location: `https://evil.example.com/app/login/login.nl` })),
    ).toBe('unknown');
    expect(
      await verdict(answer(302, { location: `https://${HOST}/app/login/secure/chooserole.nl` })),
    ).toBe('accepted');
  });

  test('a 200 rejects only with a login form that has a password field', async () => {
    const form =
      '<form action="/app/login/nllogin.nl"><input type="password" name="password"></form>';
    expect(await verdict(answer(200, { body: form }))).toBe('rejected');
    const noPassword = '<form action="/app/login/nllogin.nl"><input name="q"></form>';
    expect(await verdict(answer(200, { body: noPassword }))).toBe('accepted');
    // A page that merely has a form with "login" in it is not a login page.
    expect(
      await verdict(
        answer(200, { body: '<form class="search-login-help"><input name="q"></form>' }),
      ),
    ).toBe('accepted');
  });

  test('a working page is accepted; anything not recognised is unknown', async () => {
    expect(await verdict(answer(200, { body: '<html>Home</html>' }))).toBe('accepted');
    expect(await verdict(answer(200, { body: '   ' }))).toBe('unknown');
    expect(await verdict(answer(302, { location: '/somewhere' }))).toBe('unknown');
    expect(await verdict(answer(500))).toBe('unknown');
    expect(
      await tryCopyAgainstNetSuite(HOST, [], answer(302, { location: '/app/login/login.nl' })),
    ).toBe('unknown');
    const boom = (async () => {
      throw new Error('net');
    }) as unknown as typeof fetch;
    expect(await verdict(boom)).toBe('unknown');
  });

  test('a request that never answers ends after the timeout, as unknown', async () => {
    let signal: AbortSignal | undefined;
    const hang = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        signal = init.signal ?? undefined;
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    expect(await tryCopyAgainstNetSuite(HOST, [cookie(SECRET)], hang, 20)).toBe('unknown');
    expect(signal?.aborted).toBe(true);
  });

  test('sends only the account host cookies, no redirect following, to the fixed page', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const spy = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response('', { status: 302, headers: { location: '/app/login/login.nl' } });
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
