import { describe, expect, jest, test } from '@jest/globals';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { accountFromHost, fingerprint, normalizeAccount, normalizeAccountOrHost } from './account';
import {
  DEFAULT_NS_POLICY,
  NsConfigReader,
  isAccountAllowed,
  isProfileAllowed,
  type NsPolicy,
} from './config';
import { ExpectedUsers, mergeExpectedUsers } from './expected-users';
import { ModuleSwitch } from '../../mcp/module-switch';
import { logged } from './index';
import {
  NsSessionTools,
  untilMs,
  vaultItemIsFor,
  type NsCookie,
  type NsDeps,
  type SessionStateAnswer,
  type TabIdentity,
} from './session-tools';
import { NsStoreClient, parseTokenFile, type StoreIo } from './store-client';
import { IMPORT_GUARD_MS, NsTransparent, TOUCH_EVERY_MS, targetUrl } from './transparent';

const SECRET = 'JSESS-VALUE-0123456789abcdef';
const OTHER = 'OTHER-COOKIE-VALUE-zyxw9876';
const HOST = '1234567-sb2.app.netsuite.com';

const cookie = (name: string, value: string, domain = HOST): NsCookie => ({
  name,
  value,
  domain,
  path: '/',
  secure: true,
  httpOnly: true,
  sameSite: 'no_restriction',
});

describe('account ids and hosts', () => {
  test('normalises ids and hosts both ways', () => {
    expect(normalizeAccount('1234567_sb2')).toEqual({ account: '1234567_SB2', host: HOST });
    expect(normalizeAccount('1234567-SB2')).toEqual({ account: '1234567_SB2', host: HOST });
    expect(normalizeAccount('td3125712')).toEqual({
      account: 'TD3125712',
      host: 'td3125712.app.netsuite.com',
    });
    expect(normalizeAccount('7654321')?.host).toBe('7654321.app.netsuite.com');
    expect(normalizeAccount('system')).toBeNull();
    expect(normalizeAccount('1;rm')).toBeNull();
    expect(accountFromHost(HOST)?.account).toBe('1234567_SB2');
    expect(accountFromHost('system.netsuite.com')).toBeNull();
  });

  test('fp is the first 8 hex chars of sha256', () => {
    expect(fingerprint('abc')).toBe('ba7816bf');
    expect(fingerprint(SECRET)).toMatch(/^[0-9a-f]{8}$/);
  });
});

/** A store answering from a route table; records calls (bodies kept in memory only). */
function fakeStore(
  routes: Record<
    string,
    (body: any, query: URLSearchParams) => { status: number; body?: any; raw?: string }
  >,
) {
  const calls: Array<{
    method: string;
    route: string;
    headers: Record<string, string>;
    body: any;
  }> = [];
  const fetchFn = (async (url: string, init: any) => {
    const u = new URL(url);
    const route = u.pathname.replace(/^\/api\/ns-sessions/, '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, route, headers: init.headers, body });
    const handler = routes[`${init.method} ${route}`];
    const answer = handler
      ? handler(body, u.searchParams)
      : { status: 404, body: { ok: false, code: 'none' } };
    const text = answer.raw ?? (answer.body === undefined ? '' : JSON.stringify(answer.body));
    return { status: answer.status, text: async () => text } as any;
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

function clientWith(fetchFn: typeof fetch, extra: Partial<StoreIo> = {}) {
  const logs: string[] = [];
  let clock = 1_000_000;
  const io: Partial<StoreIo> = {
    readFile: () => 'tok-123\n',
    mtime: () => 1,
    fetch: fetchFn,
    now: () => clock,
    log: (line) => logs.push(line),
    env: {},
    ...extra,
  };
  const client = new NsStoreClient(() => '/state/ns-store-token', io, {
    version: '9.9.9',
    machine: 'laptop',
  });
  return { client, logs, advance: (ms: number) => (clock += ms) };
}

describe('store client', () => {
  test('token file: line 1 token, optional line 2 base URL', () => {
    expect(parseTokenFile('abc\n')).toEqual({ token: 'abc' });
    expect(parseTokenFile('abc\r\nhttp://127.0.0.1:12423/api/ns-sessions/\n')).toEqual({
      token: 'abc',
      base: 'http://127.0.0.1:12423/api/ns-sessions',
    });
    // A base URL off this machine is ignored.
    expect(parseTokenFile('abc\nhttp://10.0.0.2:12422/api/ns-sessions\n')).toEqual({
      token: 'abc',
    });
    expect(parseTokenFile('abc\nhttps://localhost.evil.net/x\n')).toEqual({ token: 'abc' });
    expect(parseTokenFile('')).toBeNull();
    expect(parseTokenFile('two words')).toBeNull();
  });

  test('no file: unconfigured; the file is re-read when its mtime changes', async () => {
    let mtime: number | null = null;
    let text = 'first\n';
    const { fetchFn, calls } = fakeStore({
      'GET /list': () => ({ status: 200, body: { ok: true, entries: [] } }),
    });
    const { client } = clientWith(fetchFn, { mtime: () => mtime, readFile: () => text });
    expect((await client.request('GET', '/list')).kind).toBe('unconfigured');
    mtime = 1;
    await client.request('GET', '/list');
    text = 'second\n';
    await client.request('GET', '/list');
    mtime = 2;
    await client.request('GET', '/list');
    expect(calls.map((c) => c.headers['X-NS-Store-Token'])).toEqual(['first', 'first', 'second']);
    expect(calls[0].headers['X-Board']).toBe('1');
    expect(calls[0].headers['X-NS-Store-Caps']).toBe(
      'share-policy,whoami,logout-confirm,erase,import',
    );
    expect(calls[0].headers['X-NS-Store-Client']).toBe('mokutab/9.9.9 laptop/-');
  });

  test('MOKUTAB_NS_STORE_URL overrides the base URL', async () => {
    const seen: string[] = [];
    const fetchFn = (async (url: string) => {
      seen.push(url);
      return { status: 200, text: async () => '{"ok":true}' } as any;
    }) as unknown as typeof fetch;
    const { client } = clientWith(fetchFn, {
      env: { MOKUTAB_NS_STORE_URL: 'http://127.0.0.1:9999/api/ns-sessions/' },
    });
    await client.request('GET', '/list', { query: { account: '1234567_SB2' } });
    expect(seen).toEqual(['http://127.0.0.1:9999/api/ns-sessions/list?account=1234567_SB2']);
  });

  test('503, 5xx, bad JSON and a dead socket are "no store", and back off for 30 s', async () => {
    for (const answer of [
      { status: 503, body: { code: 'node-master-offline' } },
      { status: 500 },
      { status: 200, raw: 'nope' },
    ]) {
      const { fetchFn, calls } = fakeStore({ 'GET /list': () => answer });
      const { client, advance } = clientWith(fetchFn);
      expect((await client.request('GET', '/list')).kind).toBe('no_store');
      expect((await client.request('GET', '/list')).kind).toBe('no_store');
      expect(calls).toHaveLength(1);
      advance(30_001);
      await client.request('GET', '/list');
      expect(calls).toHaveLength(2);
    }
    const dead = (async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }) as unknown as typeof fetch;
    const { client } = clientWith(dead);
    const answer = await client.request('GET', '/list');
    expect(answer).toEqual({ kind: 'no_store', reason: 'the store did not answer in 4 s' });
  });

  test('a team sharing route that answers 503 does not pause the rest of the store', async () => {
    for (const answer of [{ status: 503, body: { code: 'store_unavailable' } }, { status: 500 }]) {
      const { fetchFn, calls } = fakeStore({
        'GET /shared/actions': () => answer,
        'POST /shared/actions/result': () => answer,
        'GET /list': () => ({ status: 200, body: { ok: true, entries: [] } }),
      });
      const { client } = clientWith(fetchFn);
      expect((await client.request('GET', '/shared/actions')).kind).toBe('no_store');
      expect((await client.request('POST', '/shared/actions/result', { body: {} })).kind).toBe(
        'no_store',
      );
      // Every other call still goes out, and each shared call is tried again at once.
      expect((await client.request('GET', '/list')).kind).toBe('ok');
      await client.request('GET', '/shared/actions');
      expect(calls.map((c) => `${c.method} ${c.route}`)).toEqual([
        'GET /shared/actions',
        'POST /shared/actions/result',
        'GET /list',
        'GET /shared/actions',
      ]);
    }
  });

  test('a borrowed session is never published back, written over or touched', async () => {
    const { tools, store, browser, touched } = toolsWith(
      {
        'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 5 } }),
        'GET /entry': () => ({ status: 404, body: { ok: false, code: 'none' } }),
        'POST /touch': () => ({ status: 200, body: { ok: true, matched: true } }),
      },
      { cookies: [{ ...cookie('JSESSIONID', SECRET), hostOnly: true }] },
      { borrowed: true },
    );
    const account = { account: '1234567_SB2', host: HOST } as any;
    for (const name of ['netsuite_session_publish', 'netsuite_session_ensure']) {
      const out = parse(await tools.call(name, { account: '1234567_SB2' }, 'work'));
      expect(out.state).toBe('borrowed');
      expect(JSON.stringify(out)).not.toContain(SECRET);
    }
    expect(await tools.publishChanged(account, 'work', false)).toMatchObject({ state: 'borrowed' });
    expect(await tools.touch(account, 'work')).toBeNull();
    expect(store.calls).toEqual([]);
    expect(browser.written).toEqual([]);
    expect(touched).not.toContain('writeCookies');
  });

  test('a borrowed check that does not answer is not "not borrowed": nothing is published', async () => {
    const { tools, store, browser } = toolsWith(
      {
        'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 5 } }),
      },
      { cookies: [{ ...cookie('JSESSIONID', SECRET), hostOnly: true }] },
      { borrowed: 'timeout' },
    );
    const account = { account: '1234567_SB2', host: HOST } as any;
    expect(await tools.publishChanged(account, 'work', false)).toMatchObject({ state: 'borrowed' });
    expect(store.calls).toEqual([]);
    expect(browser.written).toEqual([]);
  });

  test('an extension that does not know the question holds no borrow, and a missing profile is an error', async () => {
    const old = toolsWith(
      { 'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 5 } }) },
      { cookies: [{ ...cookie('JSESSIONID', SECRET), hostOnly: true }] },
      { borrowed: 'unknown request type ns_share_markers' },
    );
    const account = { account: '1234567_SB2', host: HOST } as any;
    expect(await old.tools.publishChanged(account, 'work', false)).not.toMatchObject({
      state: 'borrowed',
    });
    const away = toolsWith(
      {},
      { cookies: [{ ...cookie('JSESSIONID', SECRET), hostOnly: true }] },
      { borrowed: 'Profile "work" is not connected' },
    );
    await expect(away.tools.touch(account, 'work')).rejects.toThrow(/not connected/);
  });

  test('the two polls log only when they fail', async () => {
    const { fetchFn } = fakeStore({
      'GET /shared/actions': () => ({ status: 200, body: { actions: [] } }),
      'GET /shared/pending': () => ({ status: 503, body: {} }),
      'GET /list': () => ({ status: 200, body: { ok: true, entries: [] } }),
    });
    const { client, logs } = clientWith(fetchFn);
    await client.request('GET', '/shared/actions');
    await client.request('GET', '/list');
    expect(logs).toEqual([expect.stringMatching(/^\[ns-store\] GET \/list 200 /)]);
    await client.request('GET', '/shared/pending');
    expect(logs[1]).toMatch(/GET \/shared\/pending 503/);
  });

  test('4xx answers keep their code; logs carry method, path, status and time only', async () => {
    const { fetchFn } = fakeStore({
      'POST /entry': () => ({ status: 409, body: { ok: false, code: 'dead_fp', message: 'x' } }),
    });
    const { client, logs } = clientWith(fetchFn);
    const answer = await client.request('POST', '/entry', {
      body: { cookies: [cookie('JSESSIONID', SECRET)] },
    });
    expect(answer.kind).toBe('error');
    expect((answer as any).code).toBe('dead_fp');
    expect(logs).toEqual([expect.stringMatching(/^\[ns-store\] POST \/entry 409 \d+ms$/)]);
    expect(logs.join('\n')).not.toContain(SECRET);
  });
});

interface FakeBrowser {
  cookies: NsCookie[];
  written: NsCookie[][];
  identity: TabIdentity | null;
  probe: SessionStateAnswer;
}

const ITEM = '081555dc-d350-485b-99ae-b4ed017046b4';

function toolsWith(
  routes: Parameters<typeof fakeStore>[0],
  browser: Partial<FakeBrowser> = {},
  opts: {
    tokenMissing?: boolean;
    failWrite?: boolean;
    partialWrite?: boolean;
    profiles?: string[];
    vaultUris?: string[];
    totp?: boolean | 'throw';
    policy?: NsPolicy;
    borrowed?: boolean | string;
  } = {},
) {
  const store = fakeStore(routes);
  const { client, logs } = clientWith(
    store.fetchFn,
    opts.tokenMissing ? { mtime: () => null } : {},
  );
  const b: FakeBrowser = { cookies: [], written: [], identity: null, probe: 'alive', ...browser };
  const usersFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-users-')), 'u.json');
  let clock = Date.parse('2026-11-26T15:00:00Z');
  const sleeps: number[] = [];
  const touched: string[] = [];
  const deps: NsDeps = {
    store: client,
    users: new ExpectedUsers(
      () => usersFile,
      () => clock,
      () => [],
    ),
    ...(opts.policy ? { config: () => opts.policy! } : {}),
    ...(opts.borrowed
      ? {
          borrowed: async () => {
            if (typeof opts.borrowed === 'string') throw new Error(opts.borrowed);
            return true;
          },
        }
      : {}),
    readCookies: async () => {
      touched.push('readCookies');
      return b.cookies;
    },
    writeCookies: async (_p, _h, cookies) => {
      touched.push('writeCookies');
      if (opts.failWrite) throw new Error(`chrome refused ${cookies[0]?.value}`);
      b.written.push(cookies);
      b.cookies = cookies;
      return opts.partialWrite ? cookies.length - 1 : cookies.length;
    },
    tabIdentity: async () => {
      touched.push('tabIdentity');
      return b.identity;
    },
    sessionState: async () => {
      touched.push('sessionState');
      return b.probe;
    },
    vaultUris: async () => {
      touched.push('vaultUris');
      return (opts.vaultUris ?? ['https://system.netsuite.com']).map((uri) => ({
        uri,
        match: null,
      }));
    },
    vaultUsername: async () => {
      touched.push('vaultUsername');
      return 'Support_User@example.com';
    },
    ...(opts.totp === undefined
      ? {}
      : {
          vaultHasTotp: async () => {
            touched.push('vaultHasTotp');
            if (opts.totp === 'throw') throw new Error('bw failed');
            return opts.totp as boolean;
          },
        }),
    connectedProfiles: () => opts.profiles ?? ['work'],
    machine: 'laptop',
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
  };
  return {
    tools: new NsSessionTools(deps),
    store,
    browser: b,
    logs,
    sleeps,
    users: deps.users,
    touched,
  };
}

const parse = (result: any) => JSON.parse(result.content[0].text);
const entryBody = (over: any = {}) => ({
  ok: true,
  account: '1234567_SB2',
  user: 'support_user@example.com',
  role: '3',
  generation: 4,
  state: 'live',
  cookies: [cookie('JSESSIONID', SECRET), cookie('NS_ROUTING', OTHER, '.' + HOST)],
  ...over,
});
const ALL = [
  'netsuite_session_status',
  'netsuite_session_ensure',
  'netsuite_session_publish',
  'netsuite_session_lock',
  'netsuite_session_unlock',
];

describe('netsuite_session_* tools', () => {
  test('without a token every tool says store_unconfigured and touches nothing', async () => {
    const { tools, touched, store } = toolsWith(
      {},
      {},
      { tokenMissing: true, profiles: ['a', 'b'] },
    );
    for (const name of ALL) {
      const out = parse(await tools.call(name, { account: '1234567_SB2', vault_item: ITEM }, null));
      expect(out.state).toBe('store_unconfigured');
    }
    expect(touched).toEqual([]);
    expect(store.calls).toEqual([]);
  });

  test('while backing off after a failure, tools answer no_store without reading anything', async () => {
    const { tools, touched, store } = toolsWith({ 'GET /entry': () => ({ status: 503 }) });
    expect(
      parse(await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work')).state,
    ).toBe('no_store');
    touched.length = 0;
    for (const name of ALL) {
      expect(
        parse(await tools.call(name, { account: '1234567_SB2', user: 'a@b.c' }, 'work')).state,
      ).toBe('no_store');
    }
    expect(touched).toEqual([]);
    expect(store.calls).toHaveLength(1);
  });

  test('status lists metadata and drops anything value-shaped', async () => {
    const { tools } = toolsWith({
      'GET /list': () => ({
        status: 200,
        body: {
          ok: true,
          entries: [
            { account: '1234567_SB2', fp: 'abcd1234', cookies: [cookie('JSESSIONID', SECRET)] },
          ],
        },
      }),
    });
    const out = parse(
      await tools.call('netsuite_session_status', { account: '1234567-sb2' }, null),
    );
    expect(out).toEqual({
      state: 'ok',
      account: '1234567_SB2',
      entries: [{ account: '1234567_SB2', fp: 'abcd1234' }],
      // The only connected profile, and the users it expects (none yet).
      profile: 'work',
      expected_users: {},
    });
  });

  test('several profiles connected and none named: ProfileRequired, nothing imported', async () => {
    const { tools, browser } = toolsWith(
      { 'GET /entry': () => ({ status: 200, body: entryBody() }) },
      {},
      { profiles: ['personal', 'work'] },
    );
    const out = await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, null);
    expect(out.isError).toBe(true);
    expect(parse(out).error.code).toBe('ProfileRequired');
    expect(browser.written).toEqual([]);
    expect(
      parse(await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work')).state,
    ).toBe('imported');
  });

  test('ensure imports the live session; already_live only when the local session is logged in', async () => {
    const { tools, browser, users, store } = toolsWith({
      'GET /entry': () => ({ status: 200, body: entryBody() }),
      'POST /dead': () => ({ status: 200, body: { ok: true, matched: true } }),
    });
    const result = await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work');
    const out = parse(result);
    expect(out).toMatchObject({
      state: 'imported',
      fp: fingerprint(SECRET),
      cookies_set: 2,
      user: 'support_user@example.com',
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(OTHER);
    expect(users.get('work', '1234567_SB2')).toBe('support_user@example.com');

    expect(
      parse(await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work')).state,
    ).toBe('already_live');
    browser.probe = 'unknown';
    const unsure = parse(
      await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work'),
    );
    expect(unsure.state).toBe('already_live_unverified');
    expect(store.calls.some((c) => c.route === '/dead')).toBe(false);
    browser.probe = 'dead';
    const dead = parse(
      await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work'),
    );
    expect(dead.state).toBe('none');
    expect(store.calls.find((c) => c.route === '/dead')?.body).toMatchObject({
      fp: fingerprint(SECRET),
      reason: 'login_redirect',
    });
    expect(browser.written).toHaveLength(1);
  });

  test('a partial import is partial_import and the user is not remembered', async () => {
    const { tools, users } = toolsWith(
      { 'GET /entry': () => ({ status: 200, body: entryBody() }) },
      {},
      { partialWrite: true },
    );
    const out = parse(
      await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work'),
    );
    expect(out).toMatchObject({ state: 'partial_import', cookies_set: 1, cookies_total: 2 });
    expect(users.get('work', '1234567_SB2')).toBeNull();
  });

  test('a vault user is read only for an item of this account, and never echoed', async () => {
    const asked: Array<string | null> = [];
    const { tools, touched } = toolsWith({
      'GET /entry': (_b, q) => {
        asked.push(q.get('user'));
        return { status: 200, body: entryBody() };
      },
    });
    const result = await tools.call(
      'netsuite_session_ensure',
      { account: '1234567_SB2', vault_item: ITEM },
      'work',
    );
    const out = parse(result);
    expect(asked).toEqual(['support_user@example.com']);
    expect(out.user_source).toBe('vault');
    expect(out.user).toBeUndefined();
    expect(JSON.stringify(result).toLowerCase()).not.toContain('support_user');

    const other = toolsWith({}, {}, { vaultUris: ['https://mail.example.com'] });
    const refused = await other.tools.call(
      'netsuite_session_lock',
      { account: '1234567_SB2', vault_item: ITEM },
      'work',
    );
    expect(parse(refused).error.code).toBe('VaultItemMismatch');
    expect(other.touched).toEqual(['vaultUris']);
    expect(touched).toContain('vaultUris');
  });

  test('ensure: locked_by another machine; wait_for_lock polls every 3 s with an epoch-ms until', async () => {
    let polls = 0;
    const lockUntil = Date.parse('2026-11-26T15:00:00Z') + 9_000;
    const { tools, sleeps, touched } = toolsWith({
      'GET /entry': () =>
        polls++ < 3
          ? { status: 404, body: { ok: false, code: 'none' } }
          : { status: 200, body: entryBody() },
      'GET /list': () => ({
        status: 200,
        body: {
          ok: true,
          entries: [
            {
              account: '1234567_SB2',
              user: 'support_user@example.com',
              lock: { holder: { machine: 'server-2', profile: 'other' }, until: lockUntil },
            },
          ],
        },
      }),
    });
    const first = parse(
      await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work'),
    );
    expect(first).toMatchObject({
      state: 'locked_by',
      holder: { machine: 'server-2' },
      until: lockUntil,
    });
    touched.length = 0;
    const waited = parse(
      await tools.call(
        'netsuite_session_ensure',
        { account: '1234567_SB2', vault_item: ITEM, wait_for_lock: true },
        'work',
      ),
    );
    expect(waited.state).toBe('imported');
    expect(sleeps).toEqual([3_000, 3_000]);
    // The vault is read once per call, not once per poll.
    expect(touched.filter((t) => t === 'vaultUsername')).toHaveLength(1);
  });

  test('ensure: two live users, the most recently active one is taken and remembered', async () => {
    const { tools, users } = toolsWith({
      'GET /entry': (_b, q) =>
        q.get('user')
          ? { status: 200, body: entryBody({ user: q.get('user') }) }
          : {
              status: 409,
              body: {
                ok: false,
                code: 'ambiguous_user',
                users: [
                  { user: 'old@example.com', last_activity: 1000 },
                  { user: 'new@example.com', last_activity: 5000 },
                ],
              },
            },
    });
    const out = parse(await tools.call('netsuite_session_ensure', { account: '9089979' }, 'work'));
    expect(out).toMatchObject({ state: 'imported', user: 'new@example.com' });
    expect(out.note).toMatch(/most recently active/);
    expect(users.get('work', '9089979')).toBe('new@example.com');
  });

  test('publish: no session, a logged-out session (nothing sent), published, unchanged, dead, full', async () => {
    const answers = [
      { status: 200, body: { ok: true, stored: true, generation: 5 } },
      { status: 200, body: { ok: true, stored: false, generation: 5 } },
      { status: 409, body: { ok: false, code: 'dead_fp' } },
      { status: 409, body: { ok: false, code: 'store_full' } },
    ];
    const { tools, store, browser } = toolsWith({ 'POST /entry': () => answers.shift()! });
    expect(
      parse(await tools.call('netsuite_session_publish', { account: '1234567_SB2' }, 'work')).state,
    ).toBe('no_session');
    browser.cookies = [
      { ...cookie('JSESSIONID', SECRET), hostOnly: true },
      cookie('NS_ROUTING', OTHER, '.' + HOST),
    ];
    browser.probe = 'dead';
    expect(
      parse(await tools.call('netsuite_session_publish', { account: '1234567_SB2' }, 'work')).state,
    ).toBe('no_session');
    browser.probe = 'unknown';
    expect(
      parse(await tools.call('netsuite_session_publish', { account: '1234567_SB2' }, 'work')).state,
    ).toBe('probe_unknown');
    expect(store.calls).toEqual([]);
    browser.probe = 'alive';
    browser.identity = { user: 'Tab.User@example.com', role: '3', role_id: 'administrator' };
    const published = await tools.call(
      'netsuite_session_publish',
      { account: '1234567_SB2', login_at: true },
      'work',
    );
    expect(parse(published)).toMatchObject({
      state: 'published',
      user: 'tab.user@example.com',
      user_source: 'tab',
      fp: fingerprint(SECRET),
      generation: 5,
    });
    expect(JSON.stringify(published)).not.toContain(SECRET);
    const sent = store.calls[0].body;
    expect(sent).toMatchObject({
      account: '1234567_SB2',
      host: HOST,
      origin: { machine: 'laptop', profile: 'work' },
    });
    expect(sent.cookies.every((c: any) => !('hostOnly' in c))).toBe(true);
    expect(store.calls[0].headers['X-NS-Store-Client']).toBe('mokutab/9.9.9 laptop/work');
    // The tab's user and the vault item's user must agree.
    const mismatch = await tools.call(
      'netsuite_session_publish',
      { account: '1234567_SB2', vault_item: ITEM },
      'work',
    );
    expect(parse(mismatch).error.code).toBe('UserMismatch');
    expect(JSON.stringify(mismatch).toLowerCase()).not.toContain('support_user');
    // No tab open: the publish is keyed by the vault user, as ensure and lock are.
    browser.identity = null;
    const viaVault = parse(
      await tools.call(
        'netsuite_session_publish',
        { account: '1234567_SB2', vault_item: ITEM },
        'work',
      ),
    );
    expect(viaVault).toMatchObject({ state: 'unchanged', user_source: 'vault' });
    expect(store.calls[1].body.user).toBe('support_user@example.com');
    expect(
      parse(await tools.call('netsuite_session_publish', { account: '1234567_SB2' }, 'work')).state,
    ).toBe('dead_session');
    expect(
      parse(await tools.call('netsuite_session_publish', { account: '1234567_SB2' }, 'work')).state,
    ).toBe('no_store');
  });

  test('a cookie value equal to a state word never rewrites the state', async () => {
    const { tools } = toolsWith({
      'GET /entry': () => ({
        status: 200,
        body: entryBody({ cookies: [cookie('JSESSIONID', 'imported'), cookie('X', 'none')] }),
      }),
    });
    const out = parse(
      await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work'),
    );
    expect(out.state).toBe('imported');
  });

  test('lock and unlock carry the holder; a held lock is locked_by', async () => {
    const answers = [
      { status: 200, body: { ok: true, lock_id: 'L1', until: 'T1' } },
      {
        status: 409,
        body: {
          ok: false,
          code: 'locked',
          holder: { machine: 'server-2', profile: 'other' },
          until: 'T2',
        },
      },
      { status: 200, body: { ok: true, lock_id: 'L3', until: 'T3' } },
    ];
    const { tools, store } = toolsWith({
      'POST /lock': () => answers.shift()!,
      'POST /unlock': () => ({ status: 204 }),
    });
    const locked = parse(
      await tools.call(
        'netsuite_session_lock',
        { account: '1234567_SB2', vault_item: ITEM, run_id: 'R1', ttl_s: 500 },
        'work',
      ),
    );
    expect(locked).toEqual({
      state: 'locked',
      account: '1234567_SB2',
      user_source: 'vault',
      until: 'T1',
    });
    expect(store.calls[0].body).toEqual({
      account: '1234567_SB2',
      user: 'support_user@example.com',
      holder: { machine: 'laptop', profile: 'work', run_id: 'R1' },
      ttl_s: 120,
    });
    // The unlock sends back the lock_id the lock got, and the holder.
    await tools.call(
      'netsuite_session_unlock',
      { account: '1234567_SB2', vault_item: ITEM, run_id: 'R1' },
      'work',
    );
    expect(store.calls[1].body).toEqual({
      account: '1234567_SB2',
      user: 'support_user@example.com',
      lock_id: 'L1',
      holder: { machine: 'laptop', profile: 'work', run_id: 'R1' },
    });
    expect(
      parse(
        await tools.call(
          'netsuite_session_lock',
          { account: '1234567_SB2', user: 'a@b.c' },
          'work',
        ),
      ),
    ).toMatchObject({ state: 'locked_by', until: 'T2' });
    expect(
      parse(
        await tools.call(
          'netsuite_session_unlock',
          { account: '1234567_SB2', user: 'a@b.c' },
          'work',
        ),
      ).state,
    ).toBe('unlocked');
    // A lock without a run_id gets one (the store needs it in every holder),
    // and the unlock sends the same one back.
    const before = store.calls.length;
    await tools.call('netsuite_session_lock', { account: '1234567_SB2', user: 'c@d.e' }, 'work');
    await tools.call('netsuite_session_unlock', { account: '1234567_SB2', user: 'c@d.e' }, 'work');
    const autoLock = store.calls[before].body.holder;
    expect(autoLock.run_id).toMatch(/^auto-/);
    expect(store.calls[before + 1].body.holder).toEqual(autoLock);
    const noUser = await tools.call('netsuite_session_lock', { account: '1234567' }, 'work');
    expect(parse(noUser).error.code).toBe('UserRequired');
  });

  test('a bad account is refused; no cookie value reaches an error or a log line', async () => {
    const { tools, logs } = toolsWith(
      { 'GET /entry': () => ({ status: 200, body: entryBody() }) },
      {},
      { failWrite: true },
    );
    expect(
      parse(await tools.call('netsuite_session_ensure', { account: 'system' }, null)).error.code,
    ).toBe('InvalidAccount');
    const failed = await tools.call('netsuite_session_ensure', { account: '1234567_SB2' }, 'work');
    expect(failed.isError).toBe(true);
    const text = JSON.stringify(failed);
    expect(text).toContain('chrome refused');
    expect(text).not.toContain(SECRET);
    expect(logs.join('\n')).not.toContain(SECRET);
  });
});

describe('vault checks', () => {
  test('an item counts only with a URI on the account host or system.netsuite.com', () => {
    const u = (uri: string, match: number | null = null) => [{ uri, match }];
    expect(vaultItemIsFor(u('https://system.netsuite.com'), HOST)).toBe(true);
    expect(vaultItemIsFor(u(`https://${HOST}/app/login`), HOST)).toBe(true);
    expect(vaultItemIsFor(u('https://7654321.app.netsuite.com'), HOST)).toBe(false);
    expect(vaultItemIsFor(u('netsuite.com'), HOST)).toBe(false);
    expect(vaultItemIsFor(u('https://system.netsuite.com', 4), HOST)).toBe(false);
    expect(vaultItemIsFor(u('androidapp://system.netsuite.com'), HOST)).toBe(false);
  });

  test('the checked vault user is read once per item and host for 10 minutes', async () => {
    const { tools, touched } = toolsWith({
      'POST /lock': () => ({ status: 200, body: { ok: true, until: 1 } }),
      'POST /unlock': () => ({ status: 204 }),
    });
    await tools.call('netsuite_session_lock', { account: '1234567_SB2', vault_item: ITEM }, 'work');
    await tools.call(
      'netsuite_session_unlock',
      { account: '1234567_SB2', vault_item: ITEM },
      'work',
    );
    expect(touched.filter((x) => x === 'vaultUsername')).toHaveLength(1);
    expect(touched.filter((x) => x === 'vaultUris')).toHaveLength(1);

    const other = toolsWith({}, {}, { vaultUris: ['https://7654321.app.netsuite.com'] });
    const refused = await other.tools.call(
      'netsuite_session_lock',
      { account: '1234567_SB2', vault_item: ITEM },
      'work',
    );
    expect(parse(refused).error.code).toBe('VaultItemMismatch');
    expect(other.touched).not.toContain('vaultUsername');
  });
});

describe('until and Test Drive ids', () => {
  test('untilMs takes epoch ms, numeric strings and ISO dates', () => {
    expect(untilMs(1795700000000)).toBe(1795700000000);
    expect(untilMs('1795700000000')).toBe(1795700000000);
    expect(untilMs('2026-11-26T15:00:09.000Z')).toBe(Date.parse('2026-11-26T15:00:09.000Z'));
    expect(untilMs(undefined)).toBeNaN();
  });

  test('tstdrv accounts', () => {
    expect(normalizeAccount('TSTDRV1234567')).toEqual({
      account: 'TSTDRV1234567',
      host: 'tstdrv1234567.app.netsuite.com',
    });
    expect(accountFromHost('tstdrv1234567.app.netsuite.com')?.account).toBe('TSTDRV1234567');
  });
});

describe('transparent mode (bridge)', () => {
  const NEW = 'JSESS-NEWER-SESSION-5555aaaa';
  const LOGIN_COOKIE = 'LOGIN-PAGE-COOKIE-111';
  const USER = 'support_user@example.com';

  /** A store that keeps one entry per account and applies /dead (dead_fp on a republish). */
  function statefulStore() {
    const s = {
      entry: null as null | {
        user: string | null;
        value: string;
        generation: number;
        origin: any;
        live: boolean;
      },
      dead: new Set<string>(),
      entries: [] as any[],
    };
    const routes: Parameters<typeof fakeStore>[0] = {
      'GET /entry': (_body, query) =>
        s.entry && s.entry.live && (!query.get('user') || query.get('user') === s.entry.user)
          ? {
              status: 200,
              body: entryBody({
                user: s.entry.user,
                generation: s.entry.generation,
                cookies: [cookie('JSESSIONID', s.entry.value)],
              }),
            }
          : { status: 404, body: { ok: false, code: 'none' } },
      'POST /dead': (body) => {
        const matched = !!s.entry && s.entry.live && fingerprint(s.entry.value) === body.fp;
        if (matched) {
          s.entry!.live = false;
          s.dead.add(body.fp);
        }
        return { status: 200, body: { ok: true, matched } };
      },
      'POST /entry': (body) => {
        if (s.dead.has(body.fp)) return { status: 409, body: { ok: false, code: 'dead_fp' } };
        const value = body.cookies.find((c: any) => c.name === 'JSESSIONID').value;
        const same = s.entry?.live && fingerprint(s.entry.value) === body.fp;
        s.entry = {
          user: body.user,
          value,
          generation: (s.entry?.generation ?? 0) + (same ? 0 : 1),
          origin: body.origin,
          live: true,
        };
        return { status: 200, body: { ok: true, stored: !same, generation: s.entry.generation } };
      },
      'POST /touch': (body) => ({
        status: 200,
        body: { ok: true, matched: !!s.entry?.live && fingerprint(s.entry.value) === body.fp },
      }),
      'GET /list': () => ({
        status: 200,
        body: {
          ok: true,
          entries: s.entry?.live
            ? [
                {
                  account: '1234567_SB2',
                  user: s.entry.user,
                  state: 'live',
                  origin: s.entry.origin,
                  fp: fingerprint(s.entry.value),
                },
              ]
            : [],
        },
      }),
    };
    return { s, routes };
  }

  function setup(
    browser: Partial<FakeBrowser> = {},
    opts: { off?: boolean; tokenMissing?: boolean; remembered?: string | null } = {},
  ) {
    const { s, routes } = statefulStore();
    const t = toolsWith(routes, browser, { tokenMissing: opts.tokenMissing });
    /** What another machine asking for this user would get. */
    const byUser = (user: string) =>
      routes['GET /entry'](undefined, new URLSearchParams({ account: '1234567_SB2', user })).status;
    if (opts.remembered !== null) t.users.set('work', '1234567_SB2', opts.remembered ?? USER);
    let now = Date.parse('2026-11-26T15:00:00Z');
    const tr = new NsTransparent(t.tools, { isOn: () => !opts.off, now: () => now });
    // Another machine's live session in the store.
    const remote = (value = SECRET, user: string | null = USER) => {
      s.entry = {
        user,
        value,
        generation: (s.entry?.generation ?? 0) + 1,
        origin: { machine: 'server-2', profile: 'other' },
        live: true,
      };
    };
    return { ...t, tr, s, remote, byUser, advance: (ms: number) => (now += ms) };
  }
  const leak = (values: unknown[]) => {
    const text = JSON.stringify(values);
    for (const v of [SECRET, OTHER, NEW, LOGIN_COOKIE]) expect(text).not.toContain(v);
  };
  const routesOf = (calls: Array<{ method: string; route: string }>) =>
    calls.map((c) => `${c.method} ${c.route}`);

  test('targetUrl keeps a plain path and refuses login pages and other hosts', () => {
    expect(targetUrl(HOST, '/app/crm/support/supportcase.nl?id=5')).toBe(
      `https://${HOST}/app/crm/support/supportcase.nl?id=5`,
    );
    for (const bad of [
      undefined,
      '',
      '//evil.example/x',
      'https://evil.example',
      '/app/login/secure/enterpriselogin.nl',
    ]) {
      expect(targetUrl(HOST, bad)).toBe(`https://${HOST}/app/center/card.nl`);
    }
  });

  test('a profile that never took the account takes the only live user on its own, and remembers it', async () => {
    const t = setup({ cookies: [] }, { remembered: null });
    t.remote();
    expect((await t.tr.onLanding({ host: HOST, kind: 'tab' }, 'work')).action).toBe('navigate');
    expect(t.browser.written).toHaveLength(1);
    expect(t.users.get('work', '1234567_SB2')).toBe(USER);
  });

  test('a dead or missing local session: a tab imports and goes to its target, a fetch only imports', async () => {
    const t = setup({ cookies: [cookie('JSESSIONID', LOGIN_COOKIE)], probe: 'dead' });
    t.remote();
    const tab = await t.tr.onLanding(
      { host: HOST, kind: 'tab', target: '/app/center/card.nl?x=1' },
      'work',
    );
    expect(tab).toEqual({
      action: 'navigate',
      url: `https://${HOST}/app/center/card.nl?x=1`,
      fp: fingerprint(SECRET),
    });
    expect(t.browser.written).toHaveLength(1);
    const f = setup({ cookies: [] });
    f.remote();
    expect(await f.tr.onLanding({ host: HOST, kind: 'fetch' }, 'work')).toEqual({
      action: 'imported',
      fp: fingerprint(SECRET),
    });
    leak([tab, t.store.calls.map((c) => c.route)]);
  });

  test('a landing after a good import (second tab, stale page): probe alive, no dead report, the tab goes on', async () => {
    const t = setup({ cookies: [], probe: 'alive' });
    t.remote();
    await t.tr.onLanding({ host: HOST, kind: 'tab' }, 'work');
    const second = await t.tr.onLanding(
      { host: HOST, kind: 'tab', target: '/app/center/card.nl' },
      'work',
    );
    expect(second).toEqual({
      action: 'navigate',
      url: `https://${HOST}/app/center/card.nl`,
      reason: 'already_live',
    });
    expect(routesOf(t.store.calls)).not.toContain('POST /dead');
    expect(t.s.entry?.live).toBe(true);
    expect(t.browser.written).toHaveLength(1);
  });

  test('a live local session is never overwritten; an unknown one is left alone', async () => {
    const live = setup({ cookies: [cookie('JSESSIONID', LOGIN_COOKIE)], probe: 'alive' });
    live.remote();
    expect((await live.tr.onLanding({ host: HOST, kind: 'tab' }, 'work')).reason).toBe(
      'already_live',
    );
    expect(await live.tr.onLanding({ host: HOST, kind: 'fetch' }, 'work')).toEqual({
      action: 'none',
      reason: 'already_live',
    });
    expect(live.browser.written).toEqual([]);
    const unknown = setup({ cookies: [cookie('JSESSIONID', LOGIN_COOKIE)], probe: 'unknown' });
    unknown.remote();
    expect(await unknown.tr.onLanding({ host: HOST, kind: 'tab' }, 'work')).toEqual({
      action: 'none',
      reason: 'probe_unknown',
    });
    expect(unknown.browser.written).toEqual([]);
    expect(routesOf(unknown.store.calls)).not.toContain('POST /dead');
  });

  test('a real bounce (probe dead) reports import_bounced once and takes a newer session if there is one', async () => {
    const t = setup({ cookies: [], probe: 'alive' });
    t.remote();
    await t.tr.onLanding({ host: HOST, kind: 'tab' }, 'work');
    // The imported session is dead after all; another machine logged in meanwhile.
    t.browser.probe = 'dead';
    const dead = await t.tr.onLanding({ host: HOST, kind: 'tab' }, 'work');
    const report = t.store.calls.find((c) => c.route === '/dead');
    expect(report?.body).toMatchObject({ fp: fingerprint(SECRET), reason: 'import_bounced' });
    expect(t.s.dead.has(fingerprint(SECRET))).toBe(true);
    expect(dead).toEqual({ action: 'none', reason: 'none' });

    const n = setup({ cookies: [], probe: 'alive' });
    n.remote();
    await n.tr.onLanding({ host: HOST, kind: 'tab' }, 'work');
    n.browser.probe = 'dead';
    // A newer session from another machine is in the store once the old one is reported.
    n.remote(NEW);
    n.s.entry!.value = NEW;
    // the browser still has the imported (old) cookie
    n.browser.cookies = [cookie('JSESSIONID', SECRET)];
    const again = await n.tr.onLanding({ host: HOST, kind: 'tab' }, 'work');
    expect(again).toMatchObject({ action: 'navigate', fp: fingerprint(NEW) });
    n.browser.probe = 'dead';
    expect(await n.tr.onLanding({ host: HOST, kind: 'tab' }, 'work')).toEqual({
      action: 'none',
      reason: 'loop_guard',
    });
    leak([report, again]);
  });

  test('module off, no store or not an account host: nothing is read or sent', async () => {
    const off = setup({}, { off: true });
    expect(await off.tr.onLanding({ host: HOST, kind: 'tab' }, 'work')).toEqual({
      action: 'none',
      reason: 'module_off',
    });
    const none = setup({}, { tokenMissing: true });
    expect(await none.tr.onChanged({ host: HOST }, 'work')).toEqual({
      state: 'skipped',
      reason: 'no_store',
    });
    expect(await none.tr.onActivity({ host: 'system.netsuite.com' }, 'work')).toEqual({
      state: 'skipped',
      reason: 'not_an_account_host',
    });
    expect(off.touched).toEqual([]);
    expect(none.touched).toEqual([]);
    expect(off.store.calls).toEqual([]);
  });

  test('a changed session: user from the tab only (null after 15 s without one, never the remembered user); login_at only after a login', async () => {
    const t = setup(
      { cookies: [cookie('JSESSIONID', SECRET)], identity: null },
      { remembered: 'someone.else@example.com' },
    );
    expect(await t.tr.onChanged({ host: HOST }, 'work')).toEqual({ state: 'published' });
    // It waited for a tab: 15 polls of 1 s.
    expect(t.sleeps).toEqual(Array(15).fill(1_000));
    const first = t.store.calls.find((c) => c.route === '/entry')!;
    expect(first.body.user).toBeNull();
    expect(first.body.login_at).toBeNull();
    t.browser.identity = { user: 'Tab.User@example.com', role: '3', role_id: 'x' };
    t.browser.cookies = [cookie('JSESSIONID', NEW)];
    await t.tr.onChanged({ host: HOST, after_login: true }, 'work');
    const second = t.store.calls.filter((c) => c.route === '/entry')[1];
    expect(second.body.user).toBe('tab.user@example.com');
    expect(typeof second.body.login_at).toBe('number');
  });

  test('a tab that tells the user while the publish waits: the session is stored with it', async () => {
    const t = setup({ cookies: [cookie('JSESSIONID', SECRET)], identity: null });
    let polls = 0;
    const real = (t.tools as any).deps.tabIdentity;
    (t.tools as any).deps.tabIdentity = async (...a: any[]) =>
      ++polls >= 3 ? { user: USER, role: '3', role_id: 'x' } : real(...a);
    await t.tr.onChanged({ host: HOST }, 'work');
    expect(t.sleeps).toEqual([1_000, 1_000]);
    expect(t.s.entry?.user).toBe(USER);
  });

  test('a session stored without its user is completed on activity once a tab tells who', async () => {
    const t = setup(
      { cookies: [cookie('JSESSIONID', SECRET)], identity: null },
      { remembered: null },
    );
    await t.tr.onChanged({ host: HOST }, 'work');
    expect(t.s.entry?.user).toBeNull();
    // Another machine asking for this user finds nothing yet.
    expect(t.byUser(USER)).toBe(404);
    t.browser.identity = { user: USER, role: '3', role_id: 'x' };
    expect(await t.tr.onActivity({ host: HOST }, 'work')).toEqual({
      state: 'touched',
      completed_user: true,
    });
    expect(t.s.entry?.user).toBe(USER);
    expect(t.byUser(USER)).toBe(200);
    expect(t.users.get('work', '1234567_SB2')).toBe(USER);
    // Done once: the next touch does not publish again.
    t.advance(TOUCH_EVERY_MS + 1);
    const before = t.store.calls.filter((c) => c.route === '/entry').length;
    expect(await t.tr.onActivity({ host: HOST }, 'work')).toEqual({ state: 'touched' });
    expect(t.store.calls.filter((c) => c.route === '/entry')).toHaveLength(before);
  });

  test('already_live sends a tab on once a minute; a second time is the loop guard, another tab still goes', async () => {
    const t = setup({ cookies: [cookie('JSESSIONID', SECRET)], probe: 'alive' });
    t.remote();
    const first = await t.tr.onLanding({ host: HOST, kind: 'tab', tab_id: 7 }, 'work');
    expect(first.action).toBe('navigate');
    expect(await t.tr.onLanding({ host: HOST, kind: 'tab', tab_id: 7 }, 'work')).toEqual({
      action: 'none',
      reason: 'loop_guard',
    });
    expect((await t.tr.onLanding({ host: HOST, kind: 'tab', tab_id: 8 }, 'work')).action).toBe(
      'navigate',
    );
    t.advance(IMPORT_GUARD_MS + 1);
    expect((await t.tr.onLanding({ host: HOST, kind: 'tab', tab_id: 7 }, 'work')).action).toBe(
      'navigate',
    );
  });

  test('activity: one touch per 2 minutes; a miss publishes only when no other machine has a live entry', async () => {
    const t = setup({
      cookies: [cookie('JSESSIONID', SECRET)],
      identity: { user: USER, role: '3', role_id: 'x' },
    });
    t.remote(SECRET);
    expect(await t.tr.onActivity({ host: HOST }, 'work')).toEqual({ state: 'touched' });
    expect(await t.tr.onActivity({ host: HOST }, 'work')).toEqual({ state: 'throttled' });
    t.advance(TOUCH_EVERY_MS + 1);
    // Another machine holds a different live session for the same user: no ping-pong.
    t.remote(NEW);
    expect(await t.tr.onActivity({ host: HOST }, 'work')).toEqual({
      state: 'skipped',
      reason: 'live_elsewhere',
    });
    expect(routesOf(t.store.calls)).not.toContain('POST /entry');
    // Nobody else has one: publish.
    const alone = setup({
      cookies: [cookie('JSESSIONID', SECRET)],
      identity: { user: USER, role: '3', role_id: 'x' },
    });
    expect(await alone.tr.onActivity({ host: HOST }, 'work')).toEqual({
      state: 'published',
      publish: 'published',
    });
  });

  test('a role or account switch leaves the live session alone; a logout reports it dead', async () => {
    const t = setup({ cookies: [cookie('JSESSIONID', SECRET)] });
    t.remote(SECRET);
    expect(await t.tr.onEnding({ host: HOST, reason: 'switch' }, 'work')).toEqual({
      state: 'ignored',
      reason: 'switch',
    });
    expect(t.store.calls).toEqual([]);
    expect(t.s.entry?.live).toBe(true);
    expect(await t.tr.onEnding({ host: HOST, reason: 'logout' }, 'work')).toEqual({
      state: 'reported',
      reason: 'logout',
    });
    expect(t.s.entry?.live).toBe(false);
    // The store refuses to take that session back.
    t.browser.identity = { user: USER, role: '3', role_id: 'x' };
    expect((await t.tr.onChanged({ host: HOST }, 'work')).state).toBe('dead_session');
    const empty = setup({ cookies: [] });
    expect(await empty.tr.onEnding({ host: HOST, reason: 'logout' }, 'work')).toEqual({
      state: 'no_session',
    });
  });

  test('status names the users this profile expects', async () => {
    const t = setup({}, { remembered: 'a@b.c' });
    const out = parse(await t.tools.call('netsuite_session_status', {}, 'work'));
    expect(out).toMatchObject({ profile: 'work', expected_users: { '1234567_SB2': 'a@b.c' } });
  });
});

describe('popup sessions section', () => {
  const row = (over: any = {}) => ({
    account: '1234567_SB2',
    user: 'support_user@example.com',
    role: '3',
    state: 'live',
    fp: 'aaaaaaaa',
    abs_expiry: 5,
    idle_expiry: 6,
    last_activity: 7,
    last_where: { machine: 'server-2', profile: 'other' },
    ...over,
  });
  const listed =
    (
      entries: any[] = [
        row({ cookies: [cookie('JSESSIONID', SECRET)] }),
        { account: '7654321', user: 'old@example.com', role: '3', state: 'dead', fp: 'bbbbbbbb' },
        row({
          account: '2345678',
          user: 'x@example.com',
          state: 'dying',
          fp: 'cccccccc',
          abs_expiry: '1970-01-01T00:00:00.009Z',
          idle_expiry: null,
          last_activity: 8,
          last_where: { machine: 'm', profile: 'p', token: 'nope' },
        }),
      ],
    ) =>
    () => ({ status: 200, body: { ok: true, entries } });
  const URL_OK = `https://${HOST}/app/center/card.nl`;
  const sameTab = { user: 'support_user@example.com', role: '3', role_id: 'customrole3' };
  const liveLocal = (over: any = {}) => ({
    cookies: [cookie('JSESSIONID', OTHER)],
    probe: 'alive' as const,
    ...over,
  });

  test('list: live and dying entries as metadata only; times are numbers, last_where two fields', async () => {
    const { tools } = toolsWith({ 'GET /list': listed() });
    const out = await tools.popupList();
    expect(out).toEqual({
      ok: true,
      entries: [
        {
          account: '1234567_SB2',
          user: 'support_user@example.com',
          role: '3',
          state: 'live',
          abs_expiry: 5,
          idle_expiry: 6,
          last_activity: 7,
          last_where: { machine: 'server-2', profile: 'other' },
        },
        {
          account: '2345678',
          user: 'x@example.com',
          role: '3',
          state: 'dying',
          abs_expiry: 9,
          idle_expiry: null,
          last_activity: 8,
          last_where: { machine: 'm', profile: 'p' },
        },
      ],
    });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  test('list: no store and no token answer store_unreachable', async () => {
    const down = toolsWith({ 'GET /list': () => ({ status: 503 }) });
    expect(await down.tools.popupList()).toEqual({ ok: false, code: 'store_unreachable' });
    const none = toolsWith({}, {}, { tokenMissing: true });
    expect(await none.tools.popupList()).toEqual({ ok: false, code: 'store_unreachable' });
  });

  test('open: imports the live user into a profile that remembers nobody, and remembers it', async () => {
    const { tools, browser, users } = toolsWith({
      'GET /list': listed(),
      'GET /entry': () => ({ status: 200, body: entryBody() }),
    });
    expect(users.get('work', '1234567_SB2')).toBeNull();
    const out = await tools.popupOpen({ account: '1234567_SB2' }, 'work');
    expect(out).toEqual({ ok: true, url: URL_OK, action: 'imported' });
    expect(browser.written).toHaveLength(1);
    expect(users.get('work', '1234567_SB2')).toBe('support_user@example.com');
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  test('open: a live local session of the same user is only opened, never replaced', async () => {
    const { tools, browser, store } = toolsWith(
      { 'GET /list': listed(), 'GET /entry': () => ({ status: 200, body: entryBody() }) },
      liveLocal({ identity: sameTab }),
    );
    expect(await tools.popupOpen({ account: '1234567_SB2' }, 'work')).toEqual({
      ok: true,
      url: URL_OK,
      action: 'opened',
    });
    expect(browser.written).toHaveLength(0);
    expect(store.calls.some((c) => c.route === '/entry')).toBe(false);
  });

  test('open: alive with no tab uses the remembered user; unknown or other user changes nothing', async () => {
    const same = toolsWith({ 'GET /list': listed() }, liveLocal());
    same.users.set('work', '1234567_SB2', 'support_user@example.com');
    expect(await same.tools.popupOpen({ account: '1234567_SB2' }, 'work')).toMatchObject({
      ok: true,
      action: 'opened',
    });
    const other = toolsWith({ 'GET /list': listed() }, liveLocal());
    other.users.set('work', '1234567_SB2', 'someone.else@example.com');
    expect(await other.tools.popupOpen({ account: '1234567_SB2' }, 'work')).toEqual({
      ok: false,
      code: 'other_user',
    });
    const unknown = toolsWith({ 'GET /list': listed() }, liveLocal());
    expect(await unknown.tools.popupOpen({ account: '1234567_SB2' }, 'work')).toEqual({
      ok: false,
      code: 'could_not_check',
    });
    for (const h of [same, other, unknown]) expect(h.browser.written).toHaveLength(0);
  });

  test('open: a live local session of another user (tab) is refused', async () => {
    const { tools, browser } = toolsWith(
      { 'GET /list': listed() },
      liveLocal({ identity: { user: 'someone.else@example.com', role: '3', role_id: 'r' } }),
    );
    expect(await tools.popupOpen({ account: '1234567_SB2' }, 'work')).toEqual({
      ok: false,
      code: 'other_user',
    });
    expect(browser.written).toHaveLength(0);
  });

  test('open: a probe that cannot tell changes nothing', async () => {
    const unknown = toolsWith(
      { 'GET /list': listed(), 'GET /entry': () => ({ status: 200, body: entryBody() }) },
      liveLocal({ probe: 'unknown' }),
    );
    expect(await unknown.tools.popupOpen({ account: '1234567_SB2' }, 'work')).toEqual({
      ok: false,
      code: 'could_not_check',
    });
    expect(unknown.browser.written).toHaveLength(0);
  });

  test('open: a dead local session is replaced by the store copy', async () => {
    const { tools, browser } = toolsWith(
      { 'GET /list': listed(), 'GET /entry': () => ({ status: 200, body: entryBody() }) },
      liveLocal({ probe: 'dead' }),
    );
    expect(await tools.popupOpen({ account: '1234567_SB2' }, 'work')).toMatchObject({
      ok: true,
      action: 'imported',
    });
    expect(browser.written).toHaveLength(1);
  });

  test('open: two live users on one account, the user named in the click is taken', async () => {
    const entries = [
      row({ user: 'first@example.com', last_activity: 9 }),
      row({ user: 'support_user@example.com', last_activity: 1 }),
    ];
    const asked: Array<string | null> = [];
    const { tools } = toolsWith({
      'GET /list': listed(entries),
      'GET /entry': (_body, query) => {
        asked.push(query.get('user'));
        return { status: 200, body: entryBody() };
      },
    });
    await tools.popupOpen({ account: '1234567_SB2', user: 'Support_User@example.com' }, 'work');
    expect(asked).toEqual(['support_user@example.com']);
    const missing = toolsWith({ 'GET /list': listed(entries) });
    expect(
      await missing.tools.popupOpen({ account: '1234567_SB2', user: 'nobody@example.com' }, 'work'),
    ).toEqual({ ok: false, code: 'open_failed' });
  });

  test('open: no live entry, a bad account and a failed write answer open_failed without values', async () => {
    const empty = toolsWith({ 'GET /list': listed([]) });
    expect(await empty.tools.popupOpen({ account: '1234567_SB2' }, 'work')).toEqual({
      ok: false,
      code: 'open_failed',
    });
    expect(await empty.tools.popupOpen({ account: 'system' }, 'work')).toEqual({
      ok: false,
      code: 'open_failed',
    });
    const failing = toolsWith(
      { 'GET /list': listed(), 'GET /entry': () => ({ status: 200, body: entryBody() }) },
      {},
      { failWrite: true },
    );
    const out = await failing.tools.popupOpen({ account: '1234567_SB2' }, 'work');
    expect(out).toEqual({ ok: false, code: 'open_failed' });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
});

describe('auto_renew on publish', () => {
  const live = { cookies: [cookie('JSESSIONID', SECRET)], probe: 'alive' as const };

  test('an explicit publish with a checked vault item sends whether it has a TOTP', async () => {
    for (const totp of [true, false]) {
      const { tools, store } = toolsWith(
        { 'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } }) },
        live,
        { totp },
      );
      await tools.call(
        'netsuite_session_publish',
        { account: '1234567_SB2', vault_item: ITEM },
        'work',
      );
      const sent = store.calls.find((c) => c.route === '/entry')!.body;
      expect(sent.auto_renew).toBe(totp);
    }
  });

  test('left out without a vault item, on a transparent publish, or when bw fails', async () => {
    const ok = () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } });
    const plain = toolsWith({ 'POST /entry': ok }, live, { totp: true });
    await plain.tools.call(
      'netsuite_session_publish',
      { account: '1234567_SB2', user: 'a@b.c' },
      'work',
    );
    expect('auto_renew' in plain.store.calls.find((c) => c.route === '/entry')!.body).toBe(false);
    expect(plain.touched).not.toContain('vaultHasTotp');

    const failing = toolsWith({ 'POST /entry': ok }, live, { totp: 'throw' });
    await failing.tools.call(
      'netsuite_session_publish',
      { account: '1234567_SB2', vault_item: ITEM },
      'work',
    );
    expect('auto_renew' in failing.store.calls.find((c) => c.route === '/entry')!.body).toBe(false);

    const transparent = toolsWith(
      { 'POST /entry': ok },
      {
        ...live,
        identity: { user: 'a@b.c', role: '3', role_id: 'customrole3' },
      },
      { totp: true },
    );
    await transparent.tools.publishChanged(normalizeAccount('1234567_SB2')!, 'work', false);
    expect('auto_renew' in transparent.store.calls.find((c) => c.route === '/entry')!.body).toBe(
      false,
    );
    expect(transparent.touched).not.toContain('vaultHasTotp');
  });
});

describe('phase 2 acceptance fixes', () => {
  test('expected users live in one file per machine; old state-dir files are merged in, newest wins', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-eu-'));
    const data = path.join(root, 'data', 'ns-expected-users.json');
    const oldA = path.join(root, 'state-work', 'ns-expected-users.json');
    const oldB = path.join(root, 'state-personal', 'ns-expected-users.json');
    fs.mkdirSync(path.dirname(oldA), { recursive: true });
    fs.mkdirSync(path.dirname(oldB), { recursive: true });
    fs.writeFileSync(
      oldA,
      JSON.stringify({ work: { '1234567': { user: 'old@x.y', at: '2026-11-20T00:00:00Z' } } }),
    );
    fs.writeFileSync(
      oldB,
      JSON.stringify({
        work: { '1234567': { user: 'new@x.y', at: '2026-11-25T00:00:00Z' } },
        personal: { '7654321': { user: 'b@x.y', at: '2026-11-21T00:00:00Z' } },
      }),
    );
    const users = new ExpectedUsers(
      () => data,
      () => Date.parse('2026-11-26T00:00:00Z'),
      () => [oldA, oldB],
    );
    expect(users.get('work', '1234567')).toBe('new@x.y');
    expect(users.get('personal', '7654321')).toBe('b@x.y');
    expect(fs.existsSync(data)).toBe(true);
    // Another bridge owner on the same machine reads the same file.
    const other = new ExpectedUsers(
      () => data,
      Date.now,
      () => [],
    );
    expect(other.get('work', '1234567')).toBe('new@x.y');
    // A newer entry already in the data file is not replaced by an older one.
    const into: any = { work: { '1234567': { user: 'z@x.y', at: '2026-11-26T00:00:00Z' } } };
    expect(
      mergeExpectedUsers(into, {
        work: { '1234567': { user: 'q@x.y', at: '2026-11-01T00:00:00Z' } },
      }),
    ).toBe(false);
    expect(into.work['1234567'].user).toBe('z@x.y');
  });

  test('default ExpectedUsers uses MOKUTAB_DATA_DIR and survives bridge state-dir switches', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-eu-env-'));
    const data = path.join(root, 'shared-data');
    const state1 = path.join(root, 'state-1');
    const state2 = path.join(root, 'state-2');
    fs.mkdirSync(state1, { recursive: true });
    fs.mkdirSync(state2, { recursive: true });
    fs.writeFileSync(
      path.join(state1, 'ns-expected-users.json'),
      JSON.stringify({ work: { '1234567': { user: 'a@x.y', at: '2026-11-26T00:00:00Z' } } }),
    );
    const prevData = process.env.MOKUTAB_DATA_DIR;
    const prevState = process.env.MOKUTAB_UPDATE_STATE_DIR;
    try {
      process.env.MOKUTAB_DATA_DIR = data;
      process.env.MOKUTAB_UPDATE_STATE_DIR = state1;
      const first = new ExpectedUsers();
      expect(first.get('work', '1234567')).toBe('a@x.y');
      expect(fs.existsSync(path.join(data, 'ns-expected-users.json'))).toBe(true);
      process.env.MOKUTAB_UPDATE_STATE_DIR = state2;
      const second = new ExpectedUsers();
      expect(second.get('work', '1234567')).toBe('a@x.y');
    } finally {
      if (prevData === undefined) delete process.env.MOKUTAB_DATA_DIR;
      else process.env.MOKUTAB_DATA_DIR = prevData;
      if (prevState === undefined) delete process.env.MOKUTAB_UPDATE_STATE_DIR;
      else process.env.MOKUTAB_UPDATE_STATE_DIR = prevState;
    }
  });

  function store1(entry: { user: string | null; value: string } | null) {
    const s = {
      entry: entry ? { ...entry, live: true, generation: 1 } : (null as any),
      dead: new Set<string>(),
    };
    const routes: Parameters<typeof fakeStore>[0] = {
      'GET /list': () => ({
        status: 200,
        body: {
          ok: true,
          entries: s.entry?.live
            ? [
                {
                  account: '1234567_SB2',
                  user: s.entry.user,
                  state: 'live',
                  fp: fingerprint(s.entry.value),
                  generation: s.entry.generation,
                  origin: { machine: 'server-2', profile: 'other' },
                },
              ]
            : [],
        },
      }),
      'GET /entry': (_b, q) =>
        s.entry?.live && (!q.get('user') || q.get('user') === s.entry.user)
          ? {
              status: 200,
              body: entryBody({
                user: s.entry.user,
                generation: s.entry.generation,
                cookies: [cookie('JSESSIONID', s.entry.value)],
              }),
            }
          : { status: 404, body: { ok: false, code: 'none' } },
      'POST /dead': (b) => {
        const matched = !!s.entry?.live && fingerprint(s.entry.value) === b.fp;
        if (matched) {
          s.entry.live = false;
          s.dead.add(b.fp);
        }
        return { status: 200, body: { ok: true, matched } };
      },
    };
    return { s, routes };
  }
  const tr = (t: ReturnType<typeof toolsWith>) =>
    new NsTransparent(t.tools, { isOn: () => true, now: () => Date.parse('2026-11-26T15:00:00Z') });

  test('a landing whose dead local session matches a live store entry (any user) reports login_redirect and ensures once more', async () => {
    for (const user of [null, 'support_user@example.com']) {
      const { s, routes } = store1({ user, value: SECRET });
      const t = toolsWith(routes, { cookies: [cookie('JSESSIONID', SECRET)], probe: 'dead' });
      t.users.set('work', '1234567_SB2', 'support_user@example.com');
      const out = await tr(t).onLanding({ host: HOST, kind: 'tab' }, 'work');
      const dead = t.store.calls.find((c) => c.route === '/dead');
      expect(dead?.body).toMatchObject({ fp: fingerprint(SECRET), reason: 'login_redirect' });
      expect(s.entry.live).toBe(false);
      expect(s.dead.has(fingerprint(SECRET))).toBe(true);
      expect(out).toEqual({ action: 'none', reason: 'none' });
    }

    // When a newer generation is available after reporting dead, ensure imports it.
    const { s, routes } = store1({ user: 'support_user@example.com', value: SECRET });
    const baseDead = routes['POST /dead'];
    routes['POST /dead'] = (b, q) => {
      const res = baseDead(b, q);
      s.entry = { user: 'support_user@example.com', value: OTHER, live: true, generation: 2 };
      return res;
    };
    const newer = toolsWith(routes, { cookies: [cookie('JSESSIONID', SECRET)], probe: 'dead' });
    newer.users.set('work', '1234567_SB2', 'support_user@example.com');
    const imported = await tr(newer).onLanding({ host: HOST, kind: 'tab' }, 'work');
    expect(newer.store.calls.find((c) => c.route === '/dead')?.body).toMatchObject({
      fp: fingerprint(SECRET),
      reason: 'login_redirect',
    });
    expect(imported).toMatchObject({ action: 'navigate', fp: fingerprint(OTHER) });
    expect(newer.browser.written).toHaveLength(1);

    for (const probe of ['alive', 'unknown'] as const) {
      const other = store1({ user: null, value: SECRET });
      const u = toolsWith(other.routes, { cookies: [cookie('JSESSIONID', SECRET)], probe });
      u.users.set('work', '1234567_SB2', 'support_user@example.com');
      await tr(u).onLanding({ host: HOST, kind: 'tab' }, 'work');
      expect(u.store.calls.filter((c) => c.route === '/dead')).toEqual([]);
      expect(other.s.entry.live).toBe(true);
    }
  });

  test('first import is automatic with exactly one live user (and remembered); with two or ambiguous, nothing', async () => {
    const one = store1({ user: 'support_user@example.com', value: SECRET });
    const t = toolsWith(one.routes, { cookies: [], probe: 'dead' });
    const out = await tr(t).onLanding({ host: HOST, kind: 'tab' }, 'work');
    expect(out).toMatchObject({ action: 'navigate', fp: fingerprint(SECRET) });
    expect(t.users.get('work', '1234567_SB2')).toBe('support_user@example.com');

    const two = toolsWith(
      {
        'GET /list': () => ({
          status: 200,
          body: {
            ok: true,
            entries: [
              { account: '1234567_SB2', user: 'a@x.y', state: 'live', fp: 'aaaaaaaa' },
              { account: '1234567_SB2', user: 'b@x.y', state: 'live', fp: 'bbbbbbbb' },
            ],
          },
        }),
      },
      { cookies: [] },
    );
    expect(await tr(two).onLanding({ host: HOST, kind: 'tab' }, 'work')).toEqual({
      action: 'none',
      reason: 'several_users',
    });
    expect(two.browser.written).toEqual([]);
    expect(two.users.get('work', '1234567_SB2')).toBeNull();

    // Never over a live or unknown local session, first time or not.
    const liveLocal = toolsWith(store1({ user: 'a@x.y', value: SECRET }).routes, {
      cookies: [cookie('JSESSIONID', OTHER)],
      probe: 'alive',
    });
    expect((await tr(liveLocal).onLanding({ host: HOST, kind: 'tab' }, 'work')).reason).toBe(
      'already_live',
    );
    expect(liveLocal.browser.written).toEqual([]);

    const unknownLocal = toolsWith(store1({ user: 'a@x.y', value: SECRET }).routes, {
      cookies: [cookie('JSESSIONID', OTHER)],
      probe: 'unknown',
    });
    expect((await tr(unknownLocal).onLanding({ host: HOST, kind: 'tab' }, 'work')).reason).toBe(
      'probe_unknown',
    );
    expect(unknownLocal.browser.written).toEqual([]);

    // Racing into ambiguous_user on GET /entry still does not import.
    const race = toolsWith(
      {
        'GET /list': () => ({
          status: 200,
          body: {
            ok: true,
            entries: [{ account: '1234567_SB2', user: 'a@x.y', state: 'live', fp: 'aaaaaaaa' }],
          },
        }),
        'GET /entry': () => ({
          status: 409,
          body: {
            ok: false,
            code: 'ambiguous_user',
            users: [
              { user: 'a@x.y', last_activity: 1 },
              { user: 'b@x.y', last_activity: 2 },
            ],
          },
        }),
      },
      { cookies: [] },
    );
    expect(await tr(race).onLanding({ host: HOST, kind: 'tab' }, 'work')).toEqual({
      action: 'none',
      reason: 'several_users',
    });
    expect(race.browser.written).toEqual([]);
  });

  test('one log line per transparent event, never a value', async () => {
    const lines: string[] = [];
    const spy = jest
      .spyOn(console, 'error')
      .mockImplementation((line: any) => void lines.push(String(line)));
    try {
      const handler = logged('landing', async () => ({
        action: 'navigate',
        fp: 'abcd1234',
        url: `https://${HOST}/x?${SECRET}`,
      }));
      await handler({ host: HOST, target: '/x?' + SECRET }, 'work');
      const failing = logged('changed', async () => {
        throw Object.assign(new Error(SECRET), { code: 'NetSuiteSessionError' });
      });
      await expect(failing({ host: HOST }, 'work')).rejects.toThrow();
      const unsafe = logged('activity', async () => {
        throw Object.assign(new Error(SECRET), { code: SECRET });
      });
      await expect(unsafe({ host: HOST }, 'work')).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(lines[0]).toMatch(
      /^\[ns-transparent\] landing 1234567_SB2 profile=work -> navigate abcd1234 \d+ms$/,
    );
    expect(lines[1]).toMatch(
      /^\[ns-transparent\] changed 1234567_SB2 profile=work -> error NetSuiteSessionError \d+ms$/,
    );
    expect(lines[2]).toMatch(
      /^\[ns-transparent\] activity 1234567_SB2 profile=work -> error Error \d+ms$/,
    );
    expect(lines.join('\n')).not.toContain(SECRET);
  });
});

describe('phase 2 follow-ups', () => {
  const NEW = 'JSESS-FOLLOWUP-9999bbbb';
  const USER = 'support_user@example.com';

  function statefulStore() {
    const s = {
      entries: [] as Array<{
        user: string | null;
        value: string;
        generation: number;
        origin: any;
        live: boolean;
      }>,
      dead: new Set<string>(),
    };
    const routes: Parameters<typeof fakeStore>[0] = {
      'GET /list': () => ({
        status: 200,
        body: {
          ok: true,
          entries: s.entries
            .filter((e) => e.live)
            .map((e) => ({
              account: '1234567_SB2',
              user: e.user,
              state: 'live',
              fp: fingerprint(e.value),
              generation: e.generation,
              origin: e.origin,
            })),
        },
      }),
      'GET /entry': (_b, q) => {
        const live = s.entries.filter((e) => e.live);
        const wanted = q.get('user');
        if (wanted) {
          const hit = live.find((e) => e.user === wanted);
          return hit
            ? {
                status: 200,
                body: entryBody({
                  user: hit.user,
                  generation: hit.generation,
                  cookies: [cookie('JSESSIONID', hit.value)],
                }),
              }
            : { status: 404, body: { ok: false, code: 'none' } };
        }
        if (live.length === 0) return { status: 404, body: { ok: false, code: 'none' } };
        if (live.length > 1) {
          return {
            status: 409,
            body: {
              ok: false,
              code: 'ambiguous_user',
              users: live.map((e, i) => ({ user: e.user, last_activity: 1000 + i })),
            },
          };
        }
        const only = live[0];
        return {
          status: 200,
          body: entryBody({
            user: only.user,
            generation: only.generation,
            cookies: [cookie('JSESSIONID', only.value)],
          }),
        };
      },
      'POST /dead': (b) => {
        const hit = s.entries.find((e) => e.live && fingerprint(e.value) === b.fp);
        if (hit) {
          hit.live = false;
          s.dead.add(b.fp);
        }
        return { status: 200, body: { ok: true, matched: !!hit } };
      },
    };
    return { s, routes };
  }

  test('publish runs probe and tab identity wait in parallel', async () => {
    let clock = Date.parse('2026-11-26T15:00:00Z');
    const store = fakeStore({
      'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } }),
    });
    const { client } = clientWith(store.fetchFn);
    const usersFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-par-')), 'u.json');
    let resolveProbe: (v: 'alive' | 'dead' | 'unknown') => void = () => undefined;
    let idPolls = 0;
    const tools = new NsSessionTools({
      store: client,
      users: new ExpectedUsers(
        () => usersFile,
        () => clock,
        () => [],
      ),
      readCookies: async () => [cookie('JSESSIONID', SECRET)],
      writeCookies: async () => 1,
      tabIdentity: async () => {
        idPolls += 1;
        return idPolls >= 2 ? { user: USER, role: '3', role_id: 'x' } : null;
      },
      sessionState: () =>
        new Promise<'alive' | 'dead' | 'unknown'>((resolve) => {
          resolveProbe = resolve;
        }),
      vaultUris: async () => [],
      vaultUsername: async () => USER,
      connectedProfiles: () => ['work'],
      machine: 'laptop',
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    const start = clock;
    const pending = tools.publishChanged(normalizeAccount('1234567_SB2')!, 'work', true);
    await Promise.resolve();
    await Promise.resolve();
    // Both sessionState and tabIdentity started before either completed.
    expect(idPolls).toBeGreaterThanOrEqual(1);
    resolveProbe('alive');
    const res = await pending;
    expect(res).toMatchObject({ state: 'published', user: USER });
    expect(clock - start).toBe(1_000);
  });

  test('dead or unknown probe cancels the transparent identity wait immediately', async () => {
    for (const probeState of ['dead', 'unknown'] as const) {
      const clock = Date.parse('2026-11-26T15:00:00Z');
      const store = fakeStore({
        'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } }),
      });
      const { client } = clientWith(store.fetchFn);
      const usersFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-abort-')), 'u.json');
      const sleeps: number[] = [];
      let resolveProbe: (v: 'alive' | 'dead' | 'unknown') => void = () => undefined;
      const tools = new NsSessionTools({
        store: client,
        users: new ExpectedUsers(
          () => usersFile,
          () => clock,
          () => [],
        ),
        readCookies: async () => [cookie('JSESSIONID', SECRET)],
        writeCookies: async () => 1,
        tabIdentity: async () => null,
        sessionState: () =>
          new Promise<'alive' | 'dead' | 'unknown'>((resolve) => {
            resolveProbe = resolve;
          }),
        vaultUris: async () => [],
        vaultUsername: async () => USER,
        connectedProfiles: () => ['work'],
        machine: 'laptop',
        sleep: async (ms) => {
          sleeps.push(ms);
          return new Promise<void>(() => undefined);
        },
        now: () => clock,
      });
      const pending = tools.publishChanged(normalizeAccount('1234567_SB2')!, 'work', true);
      await Promise.resolve();
      await Promise.resolve();
      resolveProbe(probeState);
      const res = await pending;
      expect(res.state).toBe(probeState === 'dead' ? 'no_session' : 'probe_unknown');
      expect(sleeps).toHaveLength(1);
      expect(store.calls).toEqual([]);
    }
  });

  test('heal poll: cheap GET /list when empty, imports expected user when it appears', async () => {
    const { s, routes } = statefulStore();
    const t = toolsWith(routes, { cookies: [], probe: 'dead' });
    t.users.set('work', '1234567_SB2', USER);
    let now = Date.parse('2026-11-26T15:00:00Z');
    const tr = new NsTransparent(t.tools, { isOn: () => true, now: () => now });

    expect(await tr.onLanding({ host: HOST, kind: 'tab', tab_id: 7, poll: true }, 'work')).toEqual({
      action: 'none',
      reason: 'none',
    });
    // Empty store: only GET /list ran; no cookie read, no probe, no GET /entry.
    expect(t.store.calls.map((c) => `${c.method} ${c.route}`)).toEqual(['GET /list']);
    expect(t.touched).toEqual([]);

    // Another user logs in while we expect USER: still none, nothing written.
    s.entries.push({
      user: 'other@example.com',
      value: OTHER,
      generation: 1,
      origin: { machine: 'server-2', profile: 'other' },
      live: true,
    });
    expect(await tr.onLanding({ host: HOST, kind: 'tab', tab_id: 7, poll: true }, 'work')).toEqual({
      action: 'none',
      reason: 'none',
    });
    expect(t.browser.written).toEqual([]);

    // Expected user appears: imports and navigates without leaking cookie values.
    now += 3_000;
    s.entries.push({
      user: USER,
      value: SECRET,
      generation: 2,
      origin: { machine: 'server-2', profile: 'other' },
      live: true,
    });
    const healed = await tr.onLanding(
      { host: HOST, kind: 'tab', tab_id: 7, target: '/app/center/card.nl?x=1', poll: true },
      'work',
    );
    expect(healed).toEqual({
      action: 'navigate',
      url: `https://${HOST}/app/center/card.nl?x=1`,
      fp: fingerprint(SECRET),
    });
    expect(t.browser.written).toHaveLength(1);
    expect(JSON.stringify(healed)).not.toContain(SECRET);
  });

  test('heal poll without remembered user: single live user imports and remembers; two live users stops', async () => {
    const single = statefulStore();
    single.s.entries.push({
      user: USER,
      value: SECRET,
      generation: 1,
      origin: { machine: 'server-2', profile: 'other' },
      live: true,
    });
    const t1 = toolsWith(single.routes, { cookies: [], probe: 'dead' });
    const tr1 = new NsTransparent(t1.tools, { isOn: () => true, now: () => 1_000_000 });
    expect(
      await tr1.onLanding({ host: HOST, kind: 'tab', tab_id: 5, poll: true }, 'work'),
    ).toMatchObject({ action: 'navigate', fp: fingerprint(SECRET) });
    expect(t1.users.get('work', '1234567_SB2')).toBe(USER);

    const two = statefulStore();
    two.s.entries.push(
      {
        user: 'a@example.com',
        value: SECRET,
        generation: 1,
        origin: { machine: 'server-2', profile: 'p1' },
        live: true,
      },
      {
        user: 'b@example.com',
        value: OTHER,
        generation: 1,
        origin: { machine: 'server-2', profile: 'p2' },
        live: true,
      },
    );
    const t2 = toolsWith(two.routes, { cookies: [], probe: 'dead' });
    const tr2 = new NsTransparent(t2.tools, { isOn: () => true, now: () => 1_000_000 });
    expect(await tr2.onLanding({ host: HOST, kind: 'tab', tab_id: 5, poll: true }, 'work')).toEqual(
      { action: 'none', reason: 'several_users' },
    );
    expect(t2.browser.written).toEqual([]);
  });

  test('heal poll never overwrites a live or unknown local session and respects bounce loop guard', async () => {
    const live = statefulStore();
    live.s.entries.push({
      user: USER,
      value: SECRET,
      generation: 2,
      origin: { machine: 'server-2', profile: 'other' },
      live: true,
    });
    const tLive = toolsWith(live.routes, {
      cookies: [cookie('JSESSIONID', OTHER)],
      probe: 'alive',
    });
    tLive.users.set('work', '1234567_SB2', USER);
    const trLive = new NsTransparent(tLive.tools, { isOn: () => true, now: () => 1_000_000 });
    expect(
      await trLive.onLanding({ host: HOST, kind: 'tab', tab_id: 7, poll: true }, 'work'),
    ).toMatchObject({ action: 'navigate', reason: 'already_live' });
    expect(tLive.browser.written).toEqual([]);

    const tUnknown = toolsWith(live.routes, {
      cookies: [cookie('JSESSIONID', OTHER)],
      probe: 'unknown',
    });
    tUnknown.users.set('work', '1234567_SB2', USER);
    const trUnknown = new NsTransparent(tUnknown.tools, { isOn: () => true, now: () => 1_000_000 });
    expect(
      await trUnknown.onLanding({ host: HOST, kind: 'tab', tab_id: 7, poll: true }, 'work'),
    ).toEqual({ action: 'none', reason: 'probe_unknown' });
    expect(tUnknown.browser.written).toEqual([]);

    // Bounce guard: after import + bounce, polling the same fp hits loop_guard; newer fp imports.
    const bounce = statefulStore();
    bounce.s.entries.push({
      user: USER,
      value: SECRET,
      generation: 1,
      origin: { machine: 'server-2', profile: 'other' },
      live: true,
    });
    const tBounce = toolsWith(bounce.routes, { cookies: [], probe: 'alive' });
    tBounce.users.set('work', '1234567_SB2', USER);
    const trBounce = new NsTransparent(tBounce.tools, { isOn: () => true, now: () => 1_000_000 });
    await trBounce.onLanding({ host: HOST, kind: 'tab', tab_id: 7 }, 'work');
    tBounce.browser.probe = 'dead';
    // Re-publish same SECRET as if not dropped, then bounce on landing.
    await trBounce.onLanding({ host: HOST, kind: 'tab', tab_id: 7 }, 'work');
    bounce.s.entries.push({
      user: USER,
      value: SECRET,
      generation: 2,
      origin: { machine: 'server-2', profile: 'other' },
      live: true,
    });
    expect(
      await trBounce.onLanding({ host: HOST, kind: 'tab', tab_id: 7, poll: true }, 'work'),
    ).toEqual({ action: 'none', reason: 'loop_guard' });
    bounce.s.entries.forEach((e) => (e.live = false));
    bounce.s.entries.push({
      user: USER,
      value: NEW,
      generation: 3,
      origin: { machine: 'server-2', profile: 'other' },
      live: true,
    });
    expect(
      await trBounce.onLanding({ host: HOST, kind: 'tab', tab_id: 7, poll: true }, 'work'),
    ).toMatchObject({ action: 'navigate', fp: fingerprint(NEW) });
  });
});

describe('operator config controls', () => {
  test('normalizeAccountOrHost accepts account ids and account hosts', () => {
    expect(normalizeAccountOrHost('1234567_sb1')?.account).toBe('1234567_SB1');
    expect(normalizeAccountOrHost('1234567-sb1.app.netsuite.com')?.account).toBe('1234567_SB1');
    expect(normalizeAccountOrHost('td3125712.app.netsuite.com')?.account).toBe('TD3125712');
    expect(normalizeAccountOrHost('system.netsuite.com')).toBeNull();
  });

  test('NsConfigReader reads defaults, reloads on mtime/size change, keeps last good on malformed JSON, and preserves keys on ModuleSwitch.set', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cfg-'));
    const file = path.join(dir, 'config.json');
    const logs: string[] = [];
    const reader = new NsConfigReader(
      () => file,
      (msg) => logs.push(msg),
    );

    expect(reader.read()).toEqual(DEFAULT_NS_POLICY);

    fs.writeFileSync(
      file,
      '\uFEFF' +
        JSON.stringify({
          modules: { netsuite: true },
          netsuite: {
            deny_accounts: ['1234567-sb1.app.netsuite.com', 'bad-entry'],
            allow_accounts: ['1234567', '1234567_sb1', 'td3125712'],
            profiles: ['work', ''],
            transparent_default: false,
          },
        }),
    );
    const first = reader.read();
    expect(first.transparentDefault).toBe(false);
    expect([...first.denyAccounts]).toEqual(['1234567_SB1']);
    expect([...(first.allowAccounts ?? [])]).toEqual(['1234567', '1234567_SB1', 'TD3125712']);
    expect([...(first.profiles ?? [])]).toEqual(['work']);
    expect(isAccountAllowed(first, '1234567')).toBe(true);
    // deny_accounts wins over allow_accounts.
    expect(isAccountAllowed(first, '1234567_SB1')).toBe(false);
    expect(isAccountAllowed(first, '7654321')).toBe(false);
    expect(isProfileAllowed(first, 'work')).toBe(true);
    expect(isProfileAllowed(first, 'personal')).toBe(false);

    // Malformed edit keeps the last good policy and logs once per file signature.
    fs.writeFileSync(file, '{not valid json');
    const mtimePlus = new Date(Date.now() + 2000);
    fs.utimesSync(file, mtimePlus, mtimePlus);
    const countBefore = logs.length;
    expect(reader.read()).toEqual(first);
    expect(reader.read()).toEqual(first);
    expect(logs.length - countBefore).toBe(1);

    // Empty allow_accounts or profiles excludes all; ModuleSwitch.set preserves netsuite config.
    fs.writeFileSync(
      file,
      JSON.stringify({
        modules: { netsuite: true },
        netsuite: { allow_accounts: [], profiles: [], transparent_default: false },
      }),
    );
    const mtime2 = new Date(Date.now() + 4000);
    fs.utimesSync(file, mtime2, mtime2);
    const sw = new ModuleSwitch(
      () => file,
      () => undefined,
    );
    sw.set('netsuite', false);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.modules.netsuite).toBe(false);
    expect(saved.netsuite).toEqual({
      allow_accounts: [],
      profiles: [],
      transparent_default: false,
    });
    const emptyPolicy = reader.read();
    expect(isAccountAllowed(emptyPolicy, '1234567')).toBe(false);
    expect(isProfileAllowed(emptyPolicy, 'work')).toBe(false);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('excluded accounts return account_excluded across all netsuite_session_* tools with zero side effects', async () => {
    const policy: NsPolicy = {
      denyAccounts: new Set(['1234567_SB2']),
      allowAccounts: new Set(['1234567', '1234567_SB2']),
      profiles: null,
      transparentDefault: true,
    };
    const h = toolsWith(
      {
        'GET /list': () => ({
          status: 200,
          body: {
            ok: true,
            entries: [
              { account: '1234567', user: 'a@example.com', state: 'live', fp: '11111111' },
              { account: '1234567_SB2', user: 'b@example.com', state: 'live', fp: '22222222' },
              { account: '7654321', user: 'c@example.com', state: 'live', fp: '33333333' },
            ],
          },
        }),
      },
      { cookies: [cookie('JSESSIONID', SECRET)] },
      { policy },
    );
    h.users.set('work', '1234567', 'a@example.com');
    h.users.set('work', '1234567_SB2', 'b@example.com');
    h.users.set('work', '7654321', 'c@example.com');

    for (const excluded of ['1234567_SB2', '7654321']) {
      for (const tool of [
        'netsuite_session_status',
        'netsuite_session_ensure',
        'netsuite_session_publish',
        'netsuite_session_lock',
        'netsuite_session_unlock',
      ]) {
        const res = parse(await h.tools.call(tool, { account: excluded }, 'work'));
        expect(res).toMatchObject({ state: 'account_excluded', account: excluded });
        expect(JSON.stringify(res)).not.toContain(SECRET);
      }
    }
    expect(h.store.calls).toEqual([]);
    expect(h.touched).toEqual([]);

    // Status without account filters out denied and not-allowed entries and expected_users.
    const status = parse(await h.tools.call('netsuite_session_status', {}, 'work'));
    expect(status.state).toBe('ok');
    expect(status.entries.map((e: any) => e.account)).toEqual(['1234567']);
    expect(status.expected_users).toEqual({ '1234567': 'a@example.com' });
  });

  test('excluded profiles return profile_excluded from tools and popup, and drop transparent events', async () => {
    const policy: NsPolicy = {
      denyAccounts: new Set(),
      allowAccounts: null,
      profiles: new Set(['work']),
      transparentDefault: true,
    };
    const h = toolsWith(
      {
        'GET /list': () => ({
          status: 200,
          body: {
            ok: true,
            entries: [
              { account: '1234567_SB2', user: 'a@example.com', state: 'live', fp: '11111111' },
            ],
          },
        }),
      },
      { cookies: [cookie('JSESSIONID', SECRET)] },
      { policy, profiles: ['personal'] },
    );
    for (const tool of [
      'netsuite_session_status',
      'netsuite_session_ensure',
      'netsuite_session_publish',
      'netsuite_session_lock',
      'netsuite_session_unlock',
    ]) {
      const args = tool === 'netsuite_session_status' ? {} : { account: '1234567_SB2' };
      const res = parse(await h.tools.call(tool, args, 'personal'));
      expect(res).toMatchObject({ state: 'profile_excluded', profile: 'personal' });
    }
    expect(await h.tools.popupList('personal')).toEqual({ ok: false, code: 'profile_excluded' });
    expect(await h.tools.popupOpen({ account: '1234567_SB2' }, 'personal')).toEqual({
      ok: false,
      code: 'profile_excluded',
    });

    const tr = new NsTransparent(h.tools, {
      isOn: () => true,
      policy: () => policy,
      now: () => 1_000_000,
    });
    expect(await tr.onChanged({ host: HOST }, 'personal')).toEqual({
      state: 'skipped',
      reason: 'profile_excluded',
    });
    expect(await tr.onLanding({ host: HOST, kind: 'tab' }, 'personal')).toEqual({
      action: 'none',
      reason: 'profile_excluded',
    });
    expect(await tr.onActivity({ host: HOST }, 'personal')).toEqual({
      state: 'skipped',
      reason: 'profile_excluded',
    });
    expect(await tr.onEnding({ host: HOST, reason: 'logout' }, 'personal')).toEqual({
      state: 'skipped',
      reason: 'profile_excluded',
    });
    expect(h.store.calls).toEqual([]);
    expect(h.touched).toEqual([]);
  });

  test('popupList filters excluded accounts, popupOpen refuses them, and transparent_default controls transparent events', async () => {
    const policy: NsPolicy = {
      denyAccounts: new Set(['1234567_SB2']),
      allowAccounts: null,
      profiles: new Set(['work']),
      transparentDefault: false,
    };
    const h = toolsWith(
      {
        'GET /list': () => ({
          status: 200,
          body: {
            ok: true,
            entries: [
              { account: '1234567', user: 'a@example.com', state: 'live', fp: '11111111' },
              { account: '1234567_SB2', user: 'b@example.com', state: 'live', fp: '22222222' },
            ],
          },
        }),
        'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } }),
      },
      { cookies: [cookie('JSESSIONID', SECRET, '1234567.app.netsuite.com')], probe: 'alive' },
      { policy },
    );

    const list = await h.tools.popupList('work');
    expect(list.ok).toBe(true);
    expect(list.entries.map((e: any) => e.account)).toEqual(['1234567']);
    expect(await h.tools.popupOpen({ account: '1234567_SB2' }, 'work')).toEqual({
      ok: false,
      code: 'account_excluded',
    });

    const tr = new NsTransparent(h.tools, {
      isOn: () => true,
      policy: () => policy,
      now: () => 1_000_000,
    });

    // Denied account is dropped even with transparent_override: true.
    expect(await tr.onChanged({ host: HOST, transparent_override: true }, 'work')).toEqual({
      state: 'skipped',
      reason: 'account_excluded',
    });
    expect(
      await tr.onLanding({ host: HOST, kind: 'tab', transparent_override: true }, 'work'),
    ).toEqual({ action: 'none', reason: 'account_excluded' });

    // transparent_default: false drops events without override, allows with transparent_override: true.
    expect(await tr.onChanged({ host: '1234567.app.netsuite.com' }, 'work')).toEqual({
      state: 'skipped',
      reason: 'transparent_off',
    });
    expect(await tr.onLanding({ host: '1234567.app.netsuite.com', kind: 'tab' }, 'work')).toEqual({
      action: 'none',
      reason: 'transparent_off',
    });
    expect(await tr.onActivity({ host: '1234567.app.netsuite.com' }, 'work')).toEqual({
      state: 'skipped',
      reason: 'transparent_off',
    });
    expect(
      await tr.onEnding({ host: '1234567.app.netsuite.com', reason: 'logout' }, 'work'),
    ).toEqual({ state: 'skipped', reason: 'transparent_off' });

    expect(
      await tr.onChanged({ host: '1234567.app.netsuite.com', transparent_override: true }, 'work'),
    ).toEqual({ state: 'published' });
  });
});

describe('probe identity and no_tab publish', () => {
  const USER = 'user@example.com';

  test('no open tab + probe identity publishes at once with user_source probe and no 15 s wait', async () => {
    const h = toolsWith(
      { 'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 2 } }) },
      {
        cookies: [cookie('JSESSIONID', SECRET)],
        identity: { user: null, role: null, role_id: null, no_tab: true },
        probe: { state: 'alive', identity: { user: 'User@Example.com', role_id: '1009' } },
      },
    );
    const res = await h.tools.publishChanged(normalizeAccount('1234567_SB1')!, 'work', true);
    expect(res).toMatchObject({
      state: 'published',
      account: '1234567_SB1',
      user: USER,
      user_source: 'probe',
      role: null,
      generation: 2,
    });
    expect(h.sleeps).toEqual([]);
    expect(h.store.calls[0].body).toMatchObject({
      account: '1234567_SB1',
      user: USER,
      role: null,
      role_id: '1009',
    });
    expect(h.users.get('work', '1234567_SB1')).toBe(USER);
  });

  test('loading tab + delayed probe identity cancels the 15 s wait as soon as probe settles', async () => {
    const clock = Date.parse('2026-11-30T15:00:00Z');
    const store = fakeStore({
      'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } }),
    });
    const { client } = clientWith(store.fetchFn);
    const usersFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-probe-id-')), 'u.json');
    let resolveProbe: (v: SessionStateAnswer) => void = () => undefined;
    const sleeps: number[] = [];
    const tools = new NsSessionTools({
      store: client,
      users: new ExpectedUsers(
        () => usersFile,
        () => clock,
        () => [],
      ),
      readCookies: async () => [cookie('JSESSIONID', SECRET)],
      writeCookies: async () => 1,
      tabIdentity: async () => null,
      sessionState: () =>
        new Promise<SessionStateAnswer>((resolve) => {
          resolveProbe = resolve;
        }),
      vaultUris: async () => [],
      vaultUsername: async () => USER,
      connectedProfiles: () => ['work'],
      machine: 'laptop',
      sleep: async (ms) => {
        sleeps.push(ms);
        return new Promise<void>(() => undefined);
      },
      now: () => clock,
    });
    const start = clock;
    const pending = tools.publishChanged(normalizeAccount('1234567_SB1')!, 'work', true);
    await Promise.resolve();
    await Promise.resolve();
    resolveProbe({ state: 'alive', identity: { user: USER, role_id: '1009' } });
    const res = await pending;
    expect(res).toMatchObject({ state: 'published', user: USER, user_source: 'probe' });
    expect(sleeps).toHaveLength(1);
    expect(clock - start).toBe(0);
  });

  test('probe wins over a disagreeing tab with role null and role_id from probe', async () => {
    const h = toolsWith(
      { 'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 3 } }) },
      {
        cookies: [cookie('JSESSIONID', SECRET)],
        identity: { user: 'a@example.com', role: 'Administrator', role_id: '3' },
        probe: { state: 'alive', identity: { user: 'b@example.com', role_id: '1009' } },
      },
    );
    const res = await h.tools.publishChanged(normalizeAccount('1234567_SB1')!, 'work', false);
    expect(res).toMatchObject({
      state: 'published',
      user: 'b@example.com',
      user_source: 'probe',
      role: null,
    });
    expect(h.store.calls[0].body).toMatchObject({
      user: 'b@example.com',
      role: null,
      role_id: '1009',
    });

    // UserMismatch compares the vault user against the chosen (probe) user, not the stale tab.
    h.browser.identity = {
      user: 'Support_User@example.com',
      role: 'Administrator',
      role_id: '3',
    };
    const refused = await h.tools.call(
      'netsuite_session_publish',
      { account: '1234567_SB1', vault_item: ITEM },
      'work',
    );
    expect(parse(refused).error.code).toBe('UserMismatch');
    expect(h.store.calls).toHaveLength(1);
  });

  test('matching tab and probe keep role and role_id from tab with user_source tab', async () => {
    const h = toolsWith(
      { 'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 4 } }) },
      {
        cookies: [cookie('JSESSIONID', SECRET)],
        identity: { user: 'A@Example.com', role: 'Administrator', role_id: '3' },
        probe: { state: 'alive', identity: { user: 'a@example.com', role_id: '1009' } },
      },
    );
    const res = await h.tools.publishChanged(normalizeAccount('1234567_SB1')!, 'work', false);
    expect(res).toMatchObject({
      state: 'published',
      user: 'a@example.com',
      user_source: 'tab',
      role: 'Administrator',
    });
    expect(h.store.calls[0].body).toMatchObject({
      user: 'a@example.com',
      role: 'Administrator',
      role_id: '3',
    });
  });

  test('UserMismatch also applies to probe identity when no tab is open', async () => {
    const h = toolsWith(
      { 'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } }) },
      {
        cookies: [cookie('JSESSIONID', SECRET)],
        identity: { user: null, role: null, role_id: null, no_tab: true },
        probe: { state: 'alive', identity: { user: USER, role_id: '1009' } },
      },
      { totp: true },
    );
    const refused = await h.tools.call(
      'netsuite_session_publish',
      { account: '1234567_SB1', vault_item: ITEM },
      'work',
    );
    expect(parse(refused).error.code).toBe('UserMismatch');
    expect(JSON.stringify(refused).toLowerCase()).not.toContain('support_user');
    expect(h.store.calls).toEqual([]);

    // Matching probe user succeeds and still sets auto_renew from the checked vault item.
    h.browser.probe = {
      state: 'alive',
      identity: { user: 'Support_User@example.com', role_id: '1009' },
    };
    const ok = parse(
      await h.tools.call(
        'netsuite_session_publish',
        { account: '1234567_SB1', vault_item: ITEM },
        'work',
      ),
    );
    expect(ok).toMatchObject({
      state: 'published',
      user: 'support_user@example.com',
      user_source: 'probe',
    });
    expect(h.store.calls[0].body).toMatchObject({
      user: 'support_user@example.com',
      role_id: '1009',
      auto_renew: true,
    });
  });

  test('probe without identity keeps the 15 s wait for loading tabs and stops at once on no_tab', async () => {
    const loading = toolsWith(
      { 'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } }) },
      {
        cookies: [cookie('JSESSIONID', SECRET)],
        identity: null,
        probe: { state: 'alive' },
      },
    );
    const loadingRes = await loading.tools.publishChanged(
      normalizeAccount('1234567_SB1')!,
      'work',
      false,
    );
    expect(loadingRes).toMatchObject({ state: 'published', user: null });
    expect(loading.sleeps).toEqual(Array(15).fill(1_000));

    const noTab = toolsWith(
      { 'POST /entry': () => ({ status: 200, body: { ok: true, stored: true, generation: 1 } }) },
      {
        cookies: [cookie('JSESSIONID', SECRET)],
        identity: { user: null, role: null, role_id: null, no_tab: true },
        probe: { state: 'alive' },
      },
    );
    const noTabRes = await noTab.tools.publishChanged(
      normalizeAccount('1234567_SB1')!,
      'work',
      false,
    );
    expect(noTabRes).toMatchObject({ state: 'published', user: null });
    expect(noTab.sleeps).toEqual([]);
  });

  test('popupOpen prefers probe identity over tab and remembered user', async () => {
    const h = toolsWith(
      {
        'GET /list': () => ({
          status: 200,
          body: {
            ok: true,
            entries: [
              { account: '1234567', user: 'a@example.com', state: 'live', fp: '11111111' },
              { account: '1234567', user: 'b@example.com', state: 'live', fp: '22222222' },
            ],
          },
        }),
      },
      {
        cookies: [cookie('JSESSIONID', SECRET, '1234567.app.netsuite.com')],
        identity: { user: 'a@example.com', role: 'Administrator', role_id: '3' },
        probe: { state: 'alive', identity: { user: 'b@example.com', role_id: '1009' } },
      },
    );
    h.users.set('work', '1234567', 'a@example.com');
    expect(await h.tools.popupOpen({ account: '1234567', user: 'b@example.com' }, 'work')).toEqual({
      ok: true,
      url: 'https://1234567.app.netsuite.com/app/center/card.nl',
      action: 'opened',
    });
    expect(await h.tools.popupOpen({ account: '1234567', user: 'a@example.com' }, 'work')).toEqual({
      ok: false,
      code: 'other_user',
    });
  });
});
