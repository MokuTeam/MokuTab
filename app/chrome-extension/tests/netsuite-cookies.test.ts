/**
 * The NetSuite module's cookie requests: only one account host, only plain
 * cookies of that host, and only while the bridge says the module is on.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  extractProbeIdentity,
  nsTabIdentity,
  probeNsSession,
  readNsCookies,
  writeNsCookies,
} from '@/entrypoints/background/modules/netsuite/cookies';
import {
  answerModuleBridgeRequest,
  findModuleBridgeRequest,
} from '@/entrypoints/background/module-bridge-requests';
import type { ExtensionModule } from '@/entrypoints/background/extension-module';

const HOST = '1234567-sb2.app.netsuite.com';
const base = { path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction' };

let jar: any[];
let setCalls: any[];

beforeEach(() => {
  jar = [
    { ...base, name: 'JSESSIONID', value: 'v1', domain: HOST, hostOnly: true },
    { ...base, name: 'NS_ROUTING', value: 'v2', domain: `.${HOST}`, hostOnly: false },
    { ...base, name: 'OTHER', value: 'v3', domain: '.netsuite.com', hostOnly: false },
    { ...base, name: 'SUB', value: 'v4', domain: `x.${HOST}`, hostOnly: true },
  ];
  setCalls = [];
  (globalThis as any).chrome = {
    ...(globalThis as any).chrome,
    cookies: {
      getAll: vi.fn(async () => jar),
      set: vi.fn(async (details: any) => {
        setCalls.push(details);
        return details.name === 'REFUSED' ? null : details;
      }),
    },
  };
});

describe('readNsCookies', () => {
  test('returns only the cookies of the account host and its dot-domain', async () => {
    const { cookies } = await readNsCookies({ host: HOST });
    expect(cookies.map((c) => c.name)).toEqual(['JSESSIONID', 'NS_ROUTING']);
  });

  test('refuses anything that is not an account host', async () => {
    for (const host of [
      'system.netsuite.com',
      'evil.com',
      `${HOST}.evil.com`,
      '',
      'a.b.app.netsuite.com',
    ]) {
      await expect(readNsCookies({ host })).rejects.toThrow(/not a NetSuite account host/);
    }
  });
});

describe('writeNsCookies', () => {
  test('sets host-only cookies without a domain and domain cookies with theirs', async () => {
    const { written } = await writeNsCookies({
      host: HOST,
      cookies: [
        { ...base, name: 'JSESSIONID', value: 'v1', domain: HOST },
        { ...base, name: 'NS_ROUTING', value: 'v2', domain: `.${HOST}` },
      ],
    });
    expect(written).toBe(2);
    expect(setCalls[0]).toMatchObject({ url: `https://${HOST}/`, name: 'JSESSIONID' });
    expect('domain' in setCalls[0]).toBe(false);
    expect(setCalls[1].domain).toBe(`.${HOST}`);
  });

  test('refuses the whole write when one cookie is of another host or not plain', async () => {
    for (const bad of [
      { ...base, name: 'X', value: 'v', domain: '.netsuite.com' },
      { ...base, name: 'X', value: 'a;b', domain: HOST },
      { ...base, name: 'X Y', value: 'v', domain: HOST },
      { ...base, name: 'X', value: 'v', domain: HOST, path: 'relative' },
      { ...base, name: 'X', value: 1, domain: HOST },
    ]) {
      await expect(
        writeNsCookies({
          host: HOST,
          cookies: [{ ...base, name: 'OK', value: 'v', domain: HOST }, bad],
        }),
      ).rejects.toThrow(/refused a cookie/);
    }
    expect(setCalls).toEqual([]);
  });

  test('counts only the cookies Chrome accepted', async () => {
    const { written } = await writeNsCookies({
      host: HOST,
      cookies: [
        { ...base, name: 'JSESSIONID', value: 'v1', domain: HOST },
        { ...base, name: 'REFUSED', value: 'v2', domain: HOST },
      ],
    });
    expect(written).toBe(1);
  });
});

describe('probeNsSession', () => {
  const cancel = vi.fn(async () => {});
  const answer = (url: string, ok = true, status = 200) =>
    vi.fn(async () => ({ ok, status, url, body: { cancel } }) as any);

  test('alive on a page of the host that is not a login page, the role chooser included', async () => {
    for (const path of [
      '/app/center/card.nl',
      '/app/setup/mainsetup.nl',
      '/app/login/secure/chooserole.nl',
    ]) {
      (globalThis as any).fetch = answer(`https://${HOST}${path}`);
      expect(await probeNsSession({ host: HOST })).toEqual({ state: 'alive' });
    }
    expect(cancel).toHaveBeenCalled();
  });

  test('dead only on a login page of the account host', async () => {
    (globalThis as any).fetch = answer(
      `https://${HOST}/app/login/secure/enterpriselogin.nl?c=1234567_SB2`,
    );
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'dead' });
  });

  test('unknown on a network error, 429, 5xx, another host or another error status', async () => {
    for (const fetchFn of [
      vi.fn(async () => {
        throw new Error('offline');
      }),
      answer(`https://${HOST}/app/center/card.nl`, false, 429),
      answer(`https://${HOST}/app/center/card.nl`, false, 503),
      answer(`https://${HOST}/app/center/card.nl`, false, 404),
      answer('https://system.netsuite.com/pages/customerlogin.jsp'),
      answer('https://login.microsoftonline.com/x'),
    ]) {
      (globalThis as any).fetch = fetchFn;
      expect(await probeNsSession({ host: HOST })).toEqual({ state: 'unknown' });
    }
  });

  const htmlAnswer = (html: string, path = '/app/center/card.nl') =>
    vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          url: `https://${HOST}${path}`,
          text: async () => html,
          body: { cancel },
        }) as any,
    );

  test('extracts email from HTML comment when alive, with no other page strings kept', async () => {
    const html =
      '<!-- COMPID [ 1234567 ]  EMAIL [ User@Example.com ] URL [ /app/center/card.nl ] -->' +
      '<html><body>Welcome Secret Token</body></html>';
    (globalThis as any).fetch = htmlAnswer(html);
    const res = await probeNsSession({ host: HOST });
    expect(res).toEqual({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: null },
    });
    expect(JSON.stringify(res)).not.toContain('Secret');
  });

  test('extracts user_name and user_role from api.fields.set when comment is absent', async () => {
    const html =
      '<script>NL.call("api.fields.set", {"user_id":"1234567_919423","user_name":"User@Example.com","user_role":1009,"secret":"do-not-keep"});</script>';
    (globalThis as any).fetch = htmlAnswer(html);
    const res = await probeNsSession({ host: HOST });
    expect(res).toEqual({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: '1009' },
    });
    expect(JSON.stringify(res)).not.toContain('919423');
    expect(JSON.stringify(res)).not.toContain('do-not-keep');
  });

  test('prefers comment email over api.fields.set user_name while still taking role_id', async () => {
    const html =
      '<!-- COMPID [ 1234567 ]  EMAIL [ Comment.User@Example.com ] URL [ /app/center/card.nl ] -->' +
      '<script>x("api.fields.set", {"user_name":"api.user@example.com","user_role":1009});</script>';
    (globalThis as any).fetch = htmlAnswer(html);
    expect(await probeNsSession({ host: HOST })).toEqual({
      state: 'alive',
      identity: { user: 'comment.user@example.com', role_id: '1009' },
    });
  });

  test('returns no identity when neither form is present or email is malformed', async () => {
    (globalThis as any).fetch = htmlAnswer('<html><body><div>Logged in</div></body></html>');
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'alive' });

    for (const bad of ['not-an-email', 'user@localhost', 'a b@example.com', '.a@example.com']) {
      expect(extractProbeIdentity(`<!-- EMAIL [ ${bad} ] -->`)).toBeNull();
      expect(
        extractProbeIdentity(
          `<script>f("api.fields.set", {"user_name":"${bad}","user_role":3})</script>`,
        ),
      ).toBeNull();
    }
  });

  test('ignores unrelated emails elsewhere in the page body', async () => {
    const withComment =
      '<div>body@example.com</div>' +
      '<!-- COMPID [ 1234567 ]  EMAIL [ user@example.com ] URL [ /app/center/card.nl ] -->' +
      '<script>var contact = "other@example.com";</script>';
    expect(extractProbeIdentity(withComment)).toEqual({
      user: 'user@example.com',
      role_id: null,
    });

    const bodyOnly = '<div>body@example.com</div><script>var x = "other@example.com";</script>';
    expect(extractProbeIdentity(bodyOnly)).toBeNull();
  });

  test('dead and unknown responses cancel the body and never read HTML', async () => {
    const text = vi.fn(async () => '<!-- EMAIL [ user@example.com ] -->');
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/login/secure/enterpriselogin.nl`,
      text,
      body: { cancel },
    }));
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'dead' });
    expect(text).not.toHaveBeenCalled();

    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      url: `https://${HOST}/app/center/card.nl`,
      text,
      body: { cancel },
    }));
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'unknown' });
    expect(text).not.toHaveBeenCalled();
  });
});

describe('the module gate', () => {
  const handler = vi.fn(async () => ({ cookies: [] }));
  const module: ExtensionModule = {
    id: 'netsuite',
    title: 'NetSuite',
    description: '',
    executors: [],
    bridgeRequests: { ns_cookies_read: handler },
  };

  test('finds a module by its own request types only', () => {
    expect(findModuleBridgeRequest([module], 'ns_cookies_read')?.module.id).toBe('netsuite');
    expect(findModuleBridgeRequest([module], 'toString')).toBeNull();
    expect(findModuleBridgeRequest([module], 'call_tool')).toBeNull();
    expect(findModuleBridgeRequest([module], undefined)).toBeNull();
  });

  test('answers only while the bridge said the module is on', async () => {
    const found = findModuleBridgeRequest([module], 'ns_cookies_read')!;
    expect(await answerModuleBridgeRequest(found, { host: HOST }, async () => true)).toEqual({
      status: 'success',
      data: { cookies: [] },
    });
    handler.mockClear();
    expect(await answerModuleBridgeRequest(found, { host: HOST }, async () => false)).toEqual({
      status: 'error',
      error: 'the NetSuite module is switched off',
    });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('nsTabIdentity', () => {
  test('reads nlapiGetContext from loading or complete non-login tabs, prioritizing active then complete', async () => {
    const queried: number[] = [];
    (globalThis as any).chrome.tabs = {
      query: vi.fn(async () => [
        {
          id: 1,
          active: false,
          status: 'complete',
          url: `https://${HOST}/app/login/secure/enterpriselogin.nl`,
        },
        {
          id: 2,
          active: true,
          status: 'loading',
          url: `https://${HOST}/app/center/card.nl`,
          pendingUrl: `https://${HOST}/app/login/secure/enterpriselogin.nl`,
        },
        {
          id: 3,
          active: false,
          status: 'loading',
          url: `https://${HOST}/app/center/card.nl`,
        },
        {
          id: 4,
          active: false,
          status: 'complete',
          url: `https://${HOST}/app/center/card.nl`,
        },
        {
          id: 5,
          active: true,
          status: 'loading',
          url: `https://${HOST}/app/center/card.nl`,
        },
      ]),
    };
    (globalThis as any).chrome.scripting = {
      executeScript: vi.fn(async ({ target }: any) => {
        queried.push(target.tabId);
        if (target.tabId === 5) return [{ result: null }];
        if (target.tabId === 4) {
          return [{ result: { user: 'a@example.com', role: '3', role_id: 'admin' } }];
        }
        return [{ result: { user: 'b@example.com', role: '3', role_id: 'user' } }];
      }),
    };
    const out = await nsTabIdentity({ host: HOST });
    // Tab 1 (login url) and Tab 2 (login pendingUrl) skipped; Tab 5 (active) tried first, then Tab 4 (complete).
    expect(queried).toEqual([5, 4]);
    expect(out).toEqual({ identity: { user: 'a@example.com', role: '3', role_id: 'admin' } });
  });

  test('reads nlapiGetContext from a loading tab when no complete tab exists and returns null if unavailable', async () => {
    (globalThis as any).chrome.tabs = {
      query: vi.fn(async () => [
        { id: 10, active: true, status: 'loading', url: `https://${HOST}/app/center/card.nl` },
      ]),
    };
    (globalThis as any).chrome.scripting = {
      executeScript: vi.fn(async ({ func }: any) => {
        (globalThis as any).window = {
          nlapiGetContext: () => ({
            getEmail: () => '  user@example.com  ',
            getRole: () => 3,
            getRoleId: () => 'customrole3',
          }),
        };
        try {
          return [{ result: func() }];
        } finally {
          delete (globalThis as any).window;
        }
      }),
    };
    expect(await nsTabIdentity({ host: HOST })).toEqual({
      identity: { user: 'user@example.com', role: '3', role_id: 'customrole3' },
    });

    (globalThis as any).chrome.scripting = {
      executeScript: vi.fn(async () => [{ result: null }]),
    };
    expect(await nsTabIdentity({ host: HOST })).toEqual({ identity: null });

    (globalThis as any).chrome.tabs = {
      query: vi.fn(async () => []),
    };
    expect(await nsTabIdentity({ host: HOST })).toEqual({ identity: null, no_tab: true });
  });
});
