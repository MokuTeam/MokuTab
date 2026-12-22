/**
 * The NetSuite module's cookie requests: only one account host, only plain
 * cookies of that host, and only while the bridge says the module is on.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  extractProbeIdentity,
  LOGOUT_URL_PATH,
  logoutNs,
  forgetOwnCookieActivity,
  nsTabIdentity,
  ownWriteRecent,
  PROBE_QUIET_AFTER_MS,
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
  forgetOwnCookieActivity();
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
      (globalThis as any).fetch = vi.fn(async (url: string) => {
        if (url.endsWith('/app/center/userprefs.nl')) {
          return {
            ok: true,
            status: 200,
            url: `https://${HOST}/app/center/userprefs.nl`,
            text: async () => '<html><body>User Preferences</body></html>',
            body: { cancel },
          } as any;
        }
        return { ok: true, status: 200, url: `https://${HOST}${path}`, body: { cancel } } as any;
      });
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
    (globalThis as any).fetch = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      url: url.endsWith('/app/center/userprefs.nl')
        ? `https://${HOST}/app/center/userprefs.nl`
        : `https://${HOST}/app/center/card.nl`,
      text: async () => '<html><body><div>Logged in</div></body></html>',
      body: { cancel },
    }));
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

  const twoStepFetch = (cardRes: () => Promise<any> | any, prefsRes: () => Promise<any> | any) =>
    vi.fn(async (url: string) => {
      if (url.endsWith('/app/center/card.nl')) return await cardRes();
      if (url.endsWith('/app/center/userprefs.nl')) return await prefsRes();
      throw new Error(`unexpected probe url: ${url}`);
    });

  const NOTICE_HTML =
    '<html><body><div class="uir-alert-box">Notice: Your administrator is currently publishing a dashboard to you. Please log out and log back in.</div><button>Log In Again</button></body></html>';

  test('notice on card.nl confirmed on userprefs.nl login page is dead', async () => {
    for (const cardHtml of [NOTICE_HTML, `<!-- EMAIL [ user@example.com ] -->${NOTICE_HTML}`]) {
      const fetchMock = twoStepFetch(
        () => ({
          ok: true,
          status: 200,
          url: `https://${HOST}/app/center/card.nl`,
          text: async () => cardHtml,
          body: { cancel },
        }),
        () => ({
          ok: true,
          status: 200,
          url: `https://${HOST}/app/login/secure/enterpriselogin.nl?c=1234567_SB2`,
          text: async () => '<html>login</html>',
          body: { cancel },
        }),
      );
      (globalThis as any).fetch = fetchMock;
      expect(await probeNsSession({ host: HOST })).toEqual({ state: 'dead' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenNthCalledWith(2, `https://${HOST}/app/center/userprefs.nl`, {
        credentials: 'include',
        redirect: 'follow',
        cache: 'no-store',
        signal: expect.any(AbortSignal),
      });
    }
  });

  test('every probe and logout request carries a time limit, so a stalled one cannot hold a queue', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    (globalThis as any).fetch = vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(init.signal ?? undefined);
      return { ok: true, status: 200, url: `https://${HOST}/app/login/login.nl`, body: null };
    });
    await probeNsSession({ host: HOST });
    await logoutNs({ host: HOST });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const signal of seen) expect(signal).toBeInstanceOf(AbortSignal);
  });

  test('notice on card.nl confirmed on userprefs.nl: takes prefs identity, overrides card identity, falls back to card identity, or returns chooserole without identity', async () => {
    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => NOTICE_HTML,
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/userprefs.nl`,
        text: async () =>
          '<!-- EMAIL [ User@Example.com ] --><script>NL.call("api.fields.set", {"user_role":1009});</script>',
        body: { cancel },
      }),
    );
    expect(await probeNsSession({ host: HOST })).toEqual({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: '1009' },
    });

    // card.nl had identity A + notice; userprefs.nl is live with identity B -> B wins.
    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => `<!-- EMAIL [ first@example.com ] -->${NOTICE_HTML}`,
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/userprefs.nl`,
        text: async () => '<!-- EMAIL [ second@example.com ] --><html>prefs</html>',
        body: { cancel },
      }),
    );
    expect(await probeNsSession({ host: HOST })).toEqual({
      state: 'alive',
      identity: { user: 'second@example.com', role_id: null },
    });

    // card.nl had identity A + notice; userprefs.nl is live without identity -> falls back to A.
    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => `<!-- EMAIL [ first@example.com ] -->${NOTICE_HTML}`,
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/userprefs.nl`,
        text: async () => '<html><body>User Preferences</body></html>',
        body: { cancel },
      }),
    );
    expect(await probeNsSession({ host: HOST })).toEqual({
      state: 'alive',
      identity: { user: 'first@example.com', role_id: null },
    });

    // card.nl had identity A + notice; userprefs.nl ends on chooserole.nl -> alive, no identity.
    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => `<!-- EMAIL [ first@example.com ] -->${NOTICE_HTML}`,
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/login/secure/chooserole.nl`,
        text: async () => '<!-- EMAIL [ first@example.com ] -->',
        body: { cancel },
      }),
    );
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'alive' });
  });

  test('notice on both card.nl and userprefs.nl returns unknown', async () => {
    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => NOTICE_HTML,
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/userprefs.nl`,
        text: async () => `<!-- EMAIL [ user@example.com ] -->${NOTICE_HTML}`,
        body: { cancel },
      }),
    );
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'unknown' });
  });

  test('card.nl without identity confirms on userprefs.nl for dead, alive without identity, or chooserole without identity', async () => {
    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => '<html><body>Dashboard</body></html>',
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/login/secure/enterpriselogin.nl?c=1234567_SB2`,
        body: { cancel },
      }),
    );
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'dead' });

    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => '<html><body>Dashboard</body></html>',
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/userprefs.nl`,
        text: async () => '<html><body>User Preferences</body></html>',
        body: { cancel },
      }),
    );
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'alive' });

    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => '<html><body>Dashboard</body></html>',
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/login/secure/chooserole.nl`,
        text: async () => '<!-- EMAIL [ user@example.com ] -->',
        body: { cancel },
      }),
    );
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'alive' });
  });

  test('second fetch network error, 500, another host, unparsable URL or text() throw returns unknown', async () => {
    for (const cardHtml of [NOTICE_HTML, '<html><body>Dashboard</body></html>']) {
      const cardOk = () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => cardHtml,
        body: { cancel },
      });

      for (const prefs of [
        () => {
          throw new Error('offline');
        },
        () => ({
          ok: false,
          status: 500,
          url: `https://${HOST}/app/center/userprefs.nl`,
          body: { cancel },
        }),
        () => ({
          ok: true,
          status: 200,
          url: 'https://system.netsuite.com/pages/customerlogin.jsp',
          body: { cancel },
        }),
        () => ({
          ok: true,
          status: 200,
          url: 'not a url',
          body: { cancel },
        }),
        () => ({
          ok: true,
          status: 200,
          url: `https://${HOST}/app/center/userprefs.nl`,
          text: async () => {
            throw new Error('stream aborted');
          },
          body: { cancel },
        }),
      ]) {
        (globalThis as any).fetch = twoStepFetch(cardOk, prefs);
        expect(await probeNsSession({ host: HOST })).toEqual({ state: 'unknown' });
      }
    }
  });

  test('card.nl text() throws, then userprefs.nl decides dead or alive', async () => {
    const throwingCard = () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/center/card.nl`,
      text: async () => {
        throw new Error('card body aborted');
      },
      body: { cancel },
    });

    (globalThis as any).fetch = twoStepFetch(throwingCard, () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/login/secure/enterpriselogin.nl?c=1234567_SB2`,
      body: { cancel },
    }));
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'dead' });

    (globalThis as any).fetch = twoStepFetch(throwingCard, () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/center/userprefs.nl`,
      text: async () => '<!-- EMAIL [ user@example.com ] --><html>prefs</html>',
      body: { cancel },
    }));
    expect(await probeNsSession({ host: HOST })).toEqual({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: null },
    });
  });

  test('quiet window closes after unknown from a userprefs.nl network error', async () => {
    forgetOwnCookieActivity();
    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => NOTICE_HTML,
        body: { cancel },
      }),
      () => {
        throw new Error('offline');
      },
    );
    expect(await probeNsSession({ host: HOST })).toEqual({ state: 'unknown' });
    expect(ownWriteRecent(HOST, Date.now())).toBe(true);
    expect(ownWriteRecent(HOST, Date.now() + PROBE_QUIET_AFTER_MS + 1)).toBe(false);
  });

  test('card.nl with identity and no notice calls fetch once; chooser on card.nl reads text and calls fetch once', async () => {
    const withIdentity = vi.fn(async () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/center/card.nl`,
      text: async () => '<!-- EMAIL [ user@example.com ] --><html><body>Home</body></html>',
      body: { cancel },
    }));
    (globalThis as any).fetch = withIdentity;
    expect(await probeNsSession({ host: HOST })).toEqual({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: null },
    });
    expect(withIdentity).toHaveBeenCalledTimes(1);

    const chooserText = vi.fn(
      async () => '<!-- EMAIL [ user@example.com ] --><html>chooser</html>',
    );
    const chooserCancel = vi.fn(async () => {});
    const withChooser = vi.fn(async () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/login/secure/chooserole.nl`,
      text: chooserText,
      body: { cancel: chooserCancel },
    }));
    (globalThis as any).fetch = withChooser;
    expect(await probeNsSession({ host: HOST })).toEqual({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: null },
    });
    expect(withChooser).toHaveBeenCalledTimes(1);
    expect(chooserText).toHaveBeenCalledTimes(1);
  });

  test('result never contains page text from either card.nl or userprefs.nl', async () => {
    (globalThis as any).fetch = twoStepFetch(
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        text: async () => `CARD-NOTICE-SECRET-MARKER ${NOTICE_HTML}`,
        body: { cancel },
      }),
      () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/userprefs.nl`,
        text: async () => '<!-- EMAIL [ user@example.com ] --><div>PREFS-BODY-SECRET-MARKER</div>',
        body: { cancel },
      }),
    );
    const res = await probeNsSession({ host: HOST });
    expect(res).toEqual({
      state: 'alive',
      identity: { user: 'user@example.com', role_id: null },
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('CARD-NOTICE-SECRET-MARKER');
    expect(serialized).not.toContain('PREFS-BODY-SECRET-MARKER');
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

describe('logoutNs', () => {
  test('asks the account host to log out and reports no value', async () => {
    const fetchMock = vi.fn(async () => {
      jar = jar.filter((c) => c.name !== 'JSESSIONID');
      return { status: 200, url: `https://${HOST}/app/login/x`, body: null } as any;
    });
    vi.stubGlobal('fetch', fetchMock);
    const out = await logoutNs({ host: HOST });
    expect(out).toEqual({ requested: true, cleared: true });
    expect((fetchMock.mock.calls as any)[0][0]).toBe(`https://${HOST}${LOGOUT_URL_PATH}`);
    expect(JSON.stringify(out)).not.toContain('v1');
    // Its own cookie changes are not taken for a new session.
    expect(ownWriteRecent(HOST)).toBe(true);
    vi.unstubAllGlobals();
  });

  describe('with the fingerprint of the session the caller checked', () => {
    const fpOf = async (value: string) => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
      return Array.from(new Uint8Array(digest).slice(0, 4), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('');
    };

    test('the same session is logged out', async () => {
      const fetchMock = vi.fn(async () => {
        jar = jar.filter((c) => c.name !== 'JSESSIONID');
        return { status: 200, url: `https://${HOST}/app/login/x`, body: null } as any;
      });
      vi.stubGlobal('fetch', fetchMock);
      expect(await logoutNs({ host: HOST, fp: await fpOf('v1') })).toEqual({
        requested: true,
        cleared: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    });

    test('a newer login of the owner, or no session, is left alone and nothing is sent', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const stale = await fpOf('an-earlier-session');
      expect(await logoutNs({ host: HOST, fp: stale })).toEqual({
        requested: false,
        cleared: false,
        changed: true,
      });
      jar = jar.filter((c) => c.name !== 'JSESSIONID');
      expect(await logoutNs({ host: HOST, fp: await fpOf('v1') })).toMatchObject({ changed: true });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(jar.length).toBeGreaterThan(0);
      vi.unstubAllGlobals();
    });
  });

  test('says so when the session cookie is still there or the request failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    expect(await logoutNs({ host: HOST })).toEqual({ requested: false, cleared: false });
    vi.unstubAllGlobals();
  });

  test('refuses anything that is not an account host', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(logoutNs({ host: 'evil.com' })).rejects.toThrow(/not a NetSuite account host/);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
