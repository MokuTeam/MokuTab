/**
 * Team sharing, recipient side: the one-time key and its code, opening the
 * entry, the checks against the grant, never touching a foreign session,
 * markers without values, and erasing with a re-read.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { startRotationWatch } from '@/entrypoints/background/modules/netsuite/rotation';
import {
  createShareKey,
  eraseHostCookies,
  eraseShared,
  forgetShareKeys,
  importShared,
  ackShared,
  limitShareKey,
  noteLoginSeen,
  beginRotation,
  finishRotation,
  checkShareExpiry,
  limitToLease,
  validLease,
  KEY_TTL_MS,
  openSharedEntry,
  SHARE_MARKER_KEY,
  shareCode,
  shareMarkers,
  shareMarkersLive,
} from '@/entrypoints/background/modules/netsuite/share';
import {
  forgetOwnCookieActivity,
  sessionFp,
} from '@/entrypoints/background/modules/netsuite/cookies';

const HOST = '1234567.app.netsuite.com';
const TAKE = 'take-0000000001';
const GRANT = 'grant-0000000001';
const SECRET = 'JSESSION-borrowed-value-1';
const enc = new TextEncoder();

const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
function unb64u(text: string): Uint8Array<ArrayBuffer> {
  const pad = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(pad + '='.repeat((4 - (pad.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** What the board does: encrypt a blob to the one-time public key. */
async function boardEncrypt(pub: string, takeId: string, blob: unknown) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const recipient = await crypto.subtle.importKey(
    'raw',
    unb64u(pub),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: recipient },
    pair.privateKey,
    256,
  );
  const hkdf = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const aes = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(takeId), info: enc.encode('ns-share-v1') },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: enc.encode(`ns-share-v1\n${takeId}`) },
      aes,
      enc.encode(JSON.stringify(blob)),
    ),
  );
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { v: 1, epk: b64u(epk), iv: b64u(iv), ct: b64u(ct) };
}

const base = { path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction' };
const cookie = (name: string, value: string) => ({
  ...base,
  name,
  value,
  domain: HOST,
  hostOnly: true,
});
const blob = (over: Record<string, unknown> = {}) => ({
  account: '1234567',
  user: 'user@example.com',
  cookies: [cookie('JSESSIONID', SECRET), cookie('NS_ROUTING', 'r1')],
  fp: 'abcd1234',
  gen: 3,
  lease_s: 3600,
  ...over,
});

let jar: any[];
let store: Record<string, any>;
let removeFails: boolean;
let setFails: boolean;
let fetchState: 'alive' | 'dead' | 'unknown';
let fetchUser: string;
let probeGate: Promise<void> | null;
let storageSlow: boolean;

beforeEach(() => {
  forgetShareKeys();
  forgetOwnCookieActivity();
  jar = [];
  store = {};
  removeFails = false;
  setFails = false;
  fetchState = 'dead';
  fetchUser = 'user@example.com';
  probeGate = null;
  storageSlow = false;
  (globalThis as any).chrome = {
    ...(globalThis as any).chrome,
    cookies: {
      getAll: vi.fn(async (q: any = {}) =>
        jar
          .filter((c) => !q.domain || c.domain === q.domain || c.domain === `.${q.domain}`)
          .map((c) => ({ ...c })),
      ),
      set: vi.fn(async (details: any) => {
        if (setFails) return null;
        jar.push({
          ...base,
          name: details.name,
          value: details.value,
          domain: new URL(details.url).hostname,
          hostOnly: true,
        });
        return details;
      }),
      remove: vi.fn(async (details: any) => {
        if (!removeFails) jar = jar.filter((c) => c.name !== details.name);
        return details;
      }),
    },
    storage: {
      local: {
        get: vi.fn(async (keys: string[]) => {
          const seen = Object.fromEntries(keys.map((k) => [k, structuredClone(store[k])]));
          if (storageSlow) await new Promise((r) => setTimeout(r, 5));
          return seen;
        }),
        set: vi.fn(async (o: Record<string, unknown>) => {
          if (storageSlow) await new Promise((r) => setTimeout(r, 5));
          return Object.assign(store, o);
        }),
      },
    },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (probeGate) await probeGate;
      if (fetchState === 'dead')
        return { ok: true, status: 200, url: `https://${HOST}/app/login/login.nl`, body: null };
      if (fetchState === 'unknown') throw new Error('offline');
      return {
        ok: true,
        status: 200,
        url: `https://${HOST}/app/center/card.nl`,
        body: null,
        text: async () => `<!-- EMAIL [ ${fetchUser} ] -->`,
      };
    }),
  );
});

async function take(takeId = TAKE) {
  const key = await createShareKey(takeId);
  return key;
}

describe('the one-time key', () => {
  test('the code is 8 digits, the same from the same key and take, and differs with either', async () => {
    const key = await take();
    expect(key.code).toMatch(/^\d{4} \d{4}$/);
    expect(await shareCode(unb64u(key.pub), TAKE)).toBe(key.code);
    expect(await shareCode(unb64u(key.pub), 'take-0000000002')).not.toBe(key.code);
    forgetShareKeys();
    expect((await take()).code).not.toBe(key.code);
  });

  test('only one key per take, and a bad take id makes none', async () => {
    await take();
    await expect(take()).rejects.toThrow(/already exists/);
    await expect(createShareKey('x')).rejects.toThrow(/bad take id/);
    await expect(createShareKey(undefined)).rejects.toThrow(/bad take id/);
  });

  test('the private key is not extractable and the reply carries only the public half', async () => {
    const key = await take();
    expect(Object.keys(key).sort()).toEqual(['code', 'pub', 'take_id']);
    expect(unb64u(key.pub).length).toBe(65);
  });

  test('an entry opens once with the right key, never twice, never after the ttl', async () => {
    const key = await take();
    const cipher = await boardEncrypt(key.pub, TAKE, blob());
    expect((await openSharedEntry(TAKE, cipher)).user).toBe('user@example.com');
    await expect(openSharedEntry(TAKE, cipher)).rejects.toThrow(/no key/);

    const late = await createShareKey('take-0000000003', 1000);
    const lateCipher = await boardEncrypt(late.pub, 'take-0000000003', blob());
    await expect(
      openSharedEntry('take-0000000003', lateCipher, 1000 + KEY_TTL_MS + 1),
    ).rejects.toThrow(/no key/);
  });

  test('an entry for another take or made for another key does not open', async () => {
    const key = await take();
    const cipher = await boardEncrypt(key.pub, 'take-0000000009', blob());
    await expect(openSharedEntry(TAKE, cipher)).rejects.toBeDefined();
    const other = await createShareKey('take-0000000004');
    const foreign = await boardEncrypt(other.pub, TAKE, blob());
    const again = await createShareKey('take-0000000005');
    void again;
    await expect(openSharedEntry('take-0000000005', foreign)).rejects.toBeDefined();
  });
});

const payload = async (over: Record<string, unknown> = {}, b: unknown = blob(), takeId = TAKE) => {
  const key = await createShareKey(takeId);
  return {
    host: HOST,
    take_id: takeId,
    grant_id: GRANT,
    account: '1234567',
    user: 'user@example.com',
    cipher: await boardEncrypt(key.pub, takeId, b),
    ...over,
  };
};

describe('the end of a take', () => {
  test('the key goes when the session store says the take ends, whichever comes first', async () => {
    const key = await createShareKey(TAKE, 1000);
    limitShareKey(TAKE, 5_000, 1000);
    const cipher = await boardEncrypt(key.pub, TAKE, blob());
    await expect(openSharedEntry(TAKE, cipher, 1000 + 5_001)).rejects.toThrow(/no key/);
    const second = await createShareKey('take-0000000002', 1000);
    limitShareKey('take-0000000002', 0, 1000);
    await expect(
      openSharedEntry(
        'take-0000000002',
        await boardEncrypt(second.pub, 'take-0000000002', blob()),
        1001,
      ),
    ).rejects.toThrow(/no key/);
    const third = await createShareKey('take-0000000003', 1000);
    limitShareKey('take-0000000003', 60_000, 1000);
    await expect(
      openSharedEntry(
        'take-0000000003',
        await boardEncrypt(third.pub, 'take-0000000003', blob()),
        2000,
      ),
    ).resolves.toBeTruthy();
  });
});

describe('importShared', () => {
  test('writes the cookies and keeps a marker without values', async () => {
    expect(await importShared(await payload())).toEqual({ imported: true });
    expect(jar.map((c) => c.name).sort()).toEqual(['JSESSIONID', 'NS_ROUTING']);
    const markers = await shareMarkers();
    expect(markers).toEqual([
      {
        account: '1234567',
        user: 'user@example.com',
        grant_id: GRANT,
        take_ids: [TAKE],
        gen: 3,
        fp: await sessionFp(SECRET),
        endsAt: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(store[SHARE_MARKER_KEY])).not.toContain(SECRET);
  });

  test.each([
    ['no user in the blob', { user: undefined }],
    ['an empty user in the blob', { user: '' }],
    ['another user in the blob', { user: 'other@example.com' }],
    ['no account in the blob', { account: undefined }],
    ['another account in the blob', { account: '7654321' }],
    ['no cookies', { cookies: [] }],
  ])('imports nothing for %s', async (_name, over) => {
    expect(await importShared(await payload({}, blob(over)))).toMatchObject({
      imported: false,
      reason: 'mismatch',
      erased: 'not_written',
    });
    expect(jar).toEqual([]);
    expect(await shareMarkers()).toEqual([]);
  });

  test('an empty user in the grant is a mismatch too', async () => {
    expect(await importShared(await payload({ user: '' }))).toMatchObject({ reason: 'mismatch' });
    expect(jar).toEqual([]);
  });

  test('the leftover of a logged-out visit is no session: it is cleared and the import goes on', async () => {
    jar = [cookie('JSESSIONID', 'logged-out-leftover')];
    fetchState = 'dead';
    expect(await importShared(await payload())).toEqual({ imported: true });
    expect(jar.some((c) => c.value === 'logged-out-leftover')).toBe(false);
    expect(jar.some((c) => c.name === 'JSESSIONID')).toBe(true);
  });

  test('a session that is not our earlier import is never touched', async () => {
    jar = [cookie('JSESSIONID', 'persons-own-session')];
    fetchState = 'alive';
    expect(await importShared(await payload())).toMatchObject({
      imported: false,
      reason: 'foreign_session',
      erased: 'not_written',
    });
    expect(jar.map((c) => c.value)).toEqual(['persons-own-session']);
    expect(await shareMarkers()).toEqual([]);
  });

  test('a retry of the same lease erases the earlier import first and adds the take id', async () => {
    expect(await importShared(await payload())).toEqual({ imported: true });
    const second = await importShared(await payload({}, blob(), 'take-0000000002'));
    expect(second).toEqual({ imported: true });
    expect((await shareMarkers())[0].take_ids).toEqual([TAKE, 'take-0000000002']);
  });

  test('a retry that cannot erase imports nothing and says no', async () => {
    await importShared(await payload());
    removeFails = true;
    expect(await importShared(await payload({}, blob(), 'take-0000000002'))).toMatchObject({
      imported: false,
      reason: 'erase_failed',
      erased: 'not_written',
    });
  });

  test('a write that fails leaves no cookie behind but keeps the trace until the board has the report', async () => {
    setFails = true;
    expect(await importShared(await payload())).toMatchObject({
      imported: false,
      reason: 'write_failed',
      erased: 'yes',
      grant_id: GRANT,
      take_ids: [TAKE],
    });
    expect(jar).toEqual([]);
    expect((await shareMarkers())[0].take_ids).toEqual([TAKE]);
  });

  test('a failed retry still reports the take ids of the earlier import', async () => {
    expect(await importShared(await payload())).toEqual({ imported: true });
    setFails = true;
    const out: any = await importShared(await payload({}, blob(), 'take-0000000002'));
    expect(out).toMatchObject({ reason: 'write_failed', erased: 'yes' });
    expect(out.take_ids).toEqual([TAKE, 'take-0000000002']);
  });

  test('a retry never erases a session that another user logged in since', async () => {
    expect(await importShared(await payload())).toEqual({ imported: true });
    await noteLoginSeen(HOST);
    jar = [cookie('JSESSIONID', 'persons-own-session')];
    (globalThis.fetch as any).mockImplementation(async () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/center/card.nl`,
      body: null,
      text: async () => `<!-- EMAIL [ other@example.com ] -->`,
    }));
    const out: any = await importShared(await payload({}, blob(), 'take-0000000002'));
    expect(out).toMatchObject({
      imported: false,
      reason: 'foreign_session',
      erased: 'not_written',
    });
    expect(out.take_ids).toBeUndefined();
    expect(jar.map((c) => c.value)).toEqual(['persons-own-session']);
  });

  test('a retake of the same grant clears a dead anonymous session a login page left', async () => {
    expect(await importShared(await payload())).toEqual({ imported: true });
    await noteLoginSeen(HOST);
    jar = [cookie('JSESSIONID', 'anonymous-after-login-page')];
    fetchState = 'dead';
    expect(await importShared(await payload({}, blob(), 'take-0000000002'))).toEqual({
      imported: true,
    });
    expect(jar.some((c) => c.value === 'anonymous-after-login-page')).toBe(false);
  });

  test('a retry after the recipient logged in again, even as the same user, erases nothing', async () => {
    expect(await importShared(await payload())).toEqual({ imported: true });
    await noteLoginSeen(HOST);
    jar = [cookie('JSESSIONID', 'login-made-since')];
    fetchState = 'alive';
    expect(await importShared(await payload({}, blob(), 'take-0000000002'))).toMatchObject({
      imported: false,
      erased: 'not_written',
    });
    expect(jar.length).toBeGreaterThan(0);
    // The earlier lease keeps its marker, and the refused take is not in it.
    expect((await shareMarkers())[0].take_ids).toEqual([TAKE]);
  });

  test.each([undefined, 0, -1, 'x', NaN])('a lease of %s imports nothing', async (lease) => {
    expect(await importShared(await payload({}, blob({ lease_s: lease })))).toMatchObject({
      reason: 'bad_lease',
      erased: 'not_written',
    });
    expect(jar).toEqual([]);
    expect(await shareMarkers()).toEqual([]);
  });

  test('a write that fails and cannot be erased keeps the marker, so the trace can be erased later', async () => {
    setFails = true;
    removeFails = true;
    jar = [];
    // Half written: one cookie landed before the failure.
    (globalThis as any).chrome.cookies.set = vi.fn(async (d: any) => {
      if (d.name === 'JSESSIONID') {
        jar.push(cookie(d.name, d.value));
        return d;
      }
      return null;
    });
    expect(await importShared(await payload())).toMatchObject({ imported: false, erased: 'no' });
    expect((await shareMarkers())[0].take_ids).toEqual([TAKE]);
  });

  test('a cipher that does not open, or a missing key, imports nothing', async () => {
    const p = await payload();
    expect(await importShared({ ...p, cipher: { ...p.cipher, ct: 'AAAA' } })).toMatchObject({
      reason: 'cannot_open',
      erased: 'not_written',
    });
    expect(await importShared({ ...p, take_id: 'bad' })).toMatchObject({ reason: 'bad_request' });
    expect(jar).toEqual([]);
  });

  test('refuses a host that is not an account host', async () => {
    await expect(importShared({ ...(await payload()), host: 'evil.com' })).rejects.toThrow(
      /not a NetSuite/,
    );
  });

  test('refuses a cookie of another host in the blob', async () => {
    const evil = blob({ cookies: [{ ...cookie('JSESSIONID', SECRET), domain: 'evil.com' }] });
    expect(await importShared(await payload({}, evil))).toMatchObject({
      reason: 'bad_cookies',
      erased: 'not_written',
    });
    expect(jar).toEqual([]);
    expect(await shareMarkers()).toEqual([]);
  });
});

describe('an erased lease whose report is still outstanding', () => {
  const marker = {
    [HOST]: {
      account: '1234567',
      user: 'user@example.com',
      grant_id: GRANT,
      take_ids: [TAKE],
      gen: 3,
    },
  };

  async function erasedAndUnreported() {
    store[SHARE_MARKER_KEY] = { ...marker };
    jar = [cookie('JSESSIONID', SECRET)];
    expect((await eraseShared({ host: HOST })).erased).toBe('yes');
    expect(((store[SHARE_MARKER_KEY] as any)[HOST] as any).erased).toBe(true);
  }

  test('a person who logged in afterwards as the same user is never erased by a repeat return', async () => {
    await erasedAndUnreported();
    jar = [cookie('JSESSIONID', 'persons-own-login')];
    expect(await eraseShared({ host: HOST })).toEqual({
      erased: 'yes',
      grant_id: GRANT,
      take_ids: [TAKE],
      gen: 3,
    });
    expect(jar.map((c) => c.value)).toEqual(['persons-own-login']);
  });

  test('the lost yes can still be sent when somebody else logged in', async () => {
    await erasedAndUnreported();
    jar = [cookie('JSESSIONID', 'someone-else')];
    (globalThis.fetch as any).mockImplementation(async () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/center/card.nl`,
      body: null,
      text: async () => `<!-- EMAIL [ other@example.com ] -->`,
    }));
    expect((await eraseShared({ host: HOST })).erased).toBe('yes');
    expect(jar).toHaveLength(1);
  });

  test('a new Take does not take a login since the erase for its own import', async () => {
    await erasedAndUnreported();
    jar = [cookie('JSESSIONID', 'persons-own-login')];
    fetchState = 'alive';
    const key = await createShareKey('take-0000000002');
    const out = await importShared({
      host: HOST,
      take_id: 'take-0000000002',
      grant_id: GRANT,
      account: '1234567',
      user: 'user@example.com',
      cipher: await boardEncrypt(key.pub, 'take-0000000002', blob()),
    });
    expect(out).toMatchObject({ imported: false, reason: 'foreign_session' });
    expect(jar.map((c) => c.value)).toEqual(['persons-own-login']);
    expect(((store[SHARE_MARKER_KEY] as any)[HOST] as any).take_ids).toEqual([TAKE]);
  });

  test('a new import into a clean profile keeps the take ids of the lease and clears the flag', async () => {
    await erasedAndUnreported();
    const key = await createShareKey('take-0000000002');
    const out = await importShared({
      host: HOST,
      take_id: 'take-0000000002',
      grant_id: GRANT,
      account: '1234567',
      user: 'user@example.com',
      cipher: await boardEncrypt(key.pub, 'take-0000000002', blob()),
    });
    expect(out).toEqual({ imported: true });
    const now = (await shareMarkers())[0] as any;
    expect(now.take_ids).toEqual([TAKE, 'take-0000000002']);
    expect(now.erased).toBeUndefined();
  });

  test('the report did not arrive, a new Take comes: the next yes closes the whole borrow', async () => {
    await erasedAndUnreported();
    const key = await createShareKey('take-0000000002');
    expect(
      await importShared({
        host: HOST,
        take_id: 'take-0000000002',
        grant_id: GRANT,
        account: '1234567',
        user: 'user@example.com',
        cipher: await boardEncrypt(key.pub, 'take-0000000002', blob()),
      }),
    ).toEqual({ imported: true });
    const out: any = await eraseShared({ host: HOST });
    expect(out).toMatchObject({ erased: 'yes', grant_id: GRANT });
    expect(out.take_ids).toEqual([TAKE, 'take-0000000002']);
  });

  test('a failed write that erased is remembered the same way', async () => {
    setFails = true;
    const key = await createShareKey(TAKE);
    const out: any = await importShared({
      host: HOST,
      take_id: TAKE,
      grant_id: GRANT,
      account: '1234567',
      user: 'user@example.com',
      cipher: await boardEncrypt(key.pub, TAKE, blob()),
    });
    expect(out).toMatchObject({ reason: 'write_failed', erased: 'yes' });
    expect(((store[SHARE_MARKER_KEY] as any)[HOST] as any).erased).toBe(true);
    jar = [cookie('JSESSIONID', 'persons-own-login')];
    expect((await eraseShared({ host: HOST })).erased).toBe('yes');
    expect(jar).toHaveLength(1);
  });
});

describe('work at the same time', () => {
  const HOST_B = '7654321.app.netsuite.com';
  const marker = (account: string, takeId: string) => ({
    account,
    user: 'user@example.com',
    grant_id: GRANT,
    take_ids: [takeId],
    gen: 3,
  });
  const gate = () => {
    let release!: () => void;
    probeGate = new Promise<void>((resolve) => (release = resolve));
    return release;
  };

  test('an import of another account while an erase probes does not lose either marker', async () => {
    store[SHARE_MARKER_KEY] = { [HOST]: marker('1234567', TAKE) };
    jar = [cookie('JSESSIONID', SECRET)];
    const release = gate();
    const erasing = eraseShared({ host: HOST });
    const key = await createShareKey('take-0000000002');
    const importing = importShared({
      host: HOST_B,
      take_id: 'take-0000000002',
      grant_id: 'grant-0000000002',
      account: '7654321',
      user: 'user@example.com',
      cipher: await boardEncrypt(
        key.pub,
        'take-0000000002',
        blob({
          account: '7654321',
          cookies: [{ ...cookie('JSESSIONID', SECRET), domain: HOST_B }],
        }),
      ),
    });
    release();
    expect((await erasing).erased).toBe('yes');
    expect(await importing).toEqual({ imported: true });
    const markers = store[SHARE_MARKER_KEY] as any;
    expect(markers[HOST].erased).toBe(true);
    expect(markers[HOST_B].take_ids).toEqual(['take-0000000002']);
  });

  test('a new Take on the same account queues behind an erase and is not flagged as erased', async () => {
    store[SHARE_MARKER_KEY] = { [HOST]: marker('1234567', TAKE) };
    jar = [cookie('JSESSIONID', SECRET)];
    const release = gate();
    const erasing = eraseShared({ host: HOST });
    const key = await createShareKey('take-0000000002');
    const importing = importShared({
      host: HOST,
      take_id: 'take-0000000002',
      grant_id: GRANT,
      account: '1234567',
      user: 'user@example.com',
      cipher: await boardEncrypt(key.pub, 'take-0000000002', blob()),
    });
    release();
    await erasing;
    expect(await importing).toEqual({ imported: true });
    const now = (store[SHARE_MARKER_KEY] as any)[HOST];
    expect(now.take_ids).toEqual([TAKE, 'take-0000000002']);
    expect(now.erased).toBeUndefined();
    expect(jar.some((c) => c.name === 'JSESSIONID')).toBe(true);
  });

  test('two imports of different accounts at once keep both markers', async () => {
    const make = async (n: string, host: string, account: string) => {
      const key = await createShareKey(n);
      const cipher = await boardEncrypt(
        key.pub,
        n,
        blob({ account, cookies: [{ ...cookie('JSESSIONID', SECRET), domain: host }] }),
      );
      return {
        host,
        take_id: n,
        grant_id: `grant-${n}`,
        account,
        user: 'user@example.com',
        cipher,
      };
    };
    storageSlow = true;
    const a = await make('take-00000000a1', HOST, '1234567');
    const b = await make('take-00000000b1', '7654321.app.netsuite.com', '7654321');
    const [ra, rb] = await Promise.all([importShared(a), importShared(b)]);
    expect([ra, rb]).toEqual([{ imported: true }, { imported: true }]);
    expect(Object.keys(store[SHARE_MARKER_KEY] as any).sort()).toEqual(
      [HOST, '7654321.app.netsuite.com'].sort(),
    );
  });

  test('an acknowledgement and an erase of the same host run one after the other', async () => {
    store[SHARE_MARKER_KEY] = { [HOST]: { ...marker('1234567', TAKE), erased: true } };
    const [ack, again] = await Promise.all([
      ackShared({ host: HOST, grant_id: GRANT, take_ids: [TAKE] }),
      eraseShared({ host: HOST }),
    ]);
    expect(ack).toEqual({ cleared: true });
    // The erase ran first on the flagged marker, or found nothing after the ack: never a crash.
    expect(['yes', 'not_written']).toContain(again.erased);
  });

  test('a flag is not written onto a marker that became another lease meanwhile', async () => {
    store[SHARE_MARKER_KEY] = { [HOST]: marker('1234567', TAKE) };
    jar = [cookie('JSESSIONID', SECRET)];
    const release = gate();
    const erasing = eraseShared({ host: HOST });
    // A writer outside the queue replaces the marker while the erase probes.
    await vi.waitFor(() => expect((globalThis.fetch as any).mock.calls.length).toBeGreaterThan(0));
    store[SHARE_MARKER_KEY] = { [HOST]: marker('1234567', 'take-0000000009') };
    release();
    await erasing;
    expect(((store[SHARE_MARKER_KEY] as any)[HOST] as any).erased).toBeUndefined();
  });

  test('an erase job that names another grant leaves a newer lease alone', async () => {
    store[SHARE_MARKER_KEY] = { [HOST]: marker('1234567', TAKE) };
    jar = [cookie('JSESSIONID', SECRET)];
    expect(await eraseShared({ host: HOST, grant_id: 'grant-older-0001' })).toEqual({
      erased: 'unknown',
    });
    expect(jar).toHaveLength(1);
    expect((await eraseShared({ host: HOST, grant_id: GRANT })).erased).toBe('yes');
  });
});

describe('a lease of an older grant', () => {
  test('the refusal does not spend the key: the same entry imports once the older lease is acknowledged', async () => {
    store[SHARE_MARKER_KEY] = {
      [HOST]: {
        account: '1234567',
        user: 'user@example.com',
        grant_id: GRANT,
        take_ids: [TAKE],
        gen: 3,
        erased: true,
      },
    };
    const key = await createShareKey('take-0000000002');
    const entry = {
      host: HOST,
      take_id: 'take-0000000002',
      grant_id: 'grant-0000000002',
      account: '1234567',
      user: 'user@example.com',
      cipher: await boardEncrypt(key.pub, 'take-0000000002', blob()),
    };
    expect(await importShared(entry)).toMatchObject({ reason: 'older_lease_open' });
    expect(await ackShared({ host: HOST, grant_id: GRANT, take_ids: [TAKE] })).toEqual({
      cleared: true,
    });
    expect(await importShared(entry)).toEqual({ imported: true });
  });

  test('is never replaced by an import of another grant until it is returned', async () => {
    store[SHARE_MARKER_KEY] = {
      [HOST]: {
        account: '1234567',
        user: 'user@example.com',
        grant_id: GRANT,
        take_ids: [TAKE],
        gen: 3,
        erased: true,
      },
    };
    const key = await createShareKey('take-0000000002');
    const out = await importShared({
      host: HOST,
      take_id: 'take-0000000002',
      grant_id: 'grant-0000000002',
      account: '1234567',
      user: 'user@example.com',
      cipher: await boardEncrypt(key.pub, 'take-0000000002', blob()),
    });
    expect(out).toEqual({
      imported: false,
      reason: 'older_lease_open',
      erased: 'not_written',
      older_erased: true,
    });
    expect(jar).toEqual([]);
    expect(((store[SHARE_MARKER_KEY] as any)[HOST] as any).take_ids).toEqual([TAKE]);
    // Once the board has the older report, the new grant can come in.
    expect(await ackShared({ host: HOST, grant_id: GRANT, take_ids: [TAKE] })).toEqual({
      cleared: true,
    });
    const key2 = await createShareKey('take-0000000003');
    expect(
      await importShared({
        host: HOST,
        take_id: 'take-0000000003',
        grant_id: 'grant-0000000002',
        account: '1234567',
        user: 'user@example.com',
        cipher: await boardEncrypt(key2.pub, 'take-0000000003', blob()),
      }),
    ).toEqual({ imported: true });
  });
});

describe('the lease', () => {
  test('caps a later date, keeps an earlier one, and gives a session cookie the end of the lease', () => {
    const out = limitToLease(
      [
        { ...cookie('A', 'v'), expirationDate: 5000 },
        { ...cookie('B', 'v'), expirationDate: 100 },
        cookie('C', 'v'),
      ],
      1000,
      1000,
    );
    expect(out.map((c) => c.expirationDate)).toEqual([2000, 100, 2000]);
  });

  test.each([undefined, 0, -5, NaN, '3600', Infinity])('a lease of %s is not valid', (lease) => {
    expect(validLease(lease)).toBeNull();
  });

  test('a lease is valid up to ten hours and no further', () => {
    expect(validLease(3600)).toBe(3600);
    expect(validLease(100 * 3600)).toBe(10 * 3600);
  });

  test('an import writes the capped cookies', async () => {
    const far = Date.now() / 1000 + 10 * 24 * 3600;
    const key = await createShareKey(TAKE);
    const b = blob({
      lease_s: 3600,
      cookies: [
        { ...cookie('JSESSIONID', SECRET), expirationDate: far },
        cookie('NS_ROUTING', 'r'),
      ],
    });
    const set = (globalThis as any).chrome.cookies.set;
    await importShared({
      host: HOST,
      take_id: TAKE,
      grant_id: GRANT,
      account: '1234567',
      user: 'user@example.com',
      cipher: await boardEncrypt(key.pub, TAKE, b),
    });
    expect(set.mock.calls[0][0].expirationDate).toBeLessThan(Date.now() / 1000 + 3700);
    // The cookie without a date (a session cookie) ends with the lease too.
    expect(set.mock.calls[1][0].expirationDate).toBeLessThan(Date.now() / 1000 + 3700);
  });
});

describe('erasing', () => {
  const marker = {
    '1234567.app.netsuite.com': {
      account: '1234567',
      user: 'user@example.com',
      grant_id: GRANT,
      take_ids: [TAKE],
      gen: 3,
    },
  };

  describe('after a real import, told by the fingerprint and not by the user', () => {
    const imported = async () => {
      expect(await importShared(await payload())).toEqual({ imported: true });
    };

    test('the borrowed session is erased even where the page names no user (role chooser)', async () => {
      await imported();
      fetchState = 'alive';
      fetchUser = '';
      (globalThis.fetch as any).mockImplementation(async () => ({
        ok: true,
        status: 200,
        url: `https://${HOST}/app/login/chooserole.nl`,
        body: null,
        text: async () => '<html>choose a role</html>',
      }));
      expect((await eraseShared({ host: HOST })).erased).toBe('yes');
      expect(jar).toEqual([]);
    });

    test('a login the recipient made since, as the same user, is never erased and not said yes', async () => {
      await imported();
      await noteLoginSeen(HOST);
      jar = [cookie('JSESSIONID', 'recipients-own-login')];
      fetchState = 'alive';
      const out = await eraseShared({ host: HOST });
      expect(out.erased).toBe('unknown');
      expect(jar.map((c) => c.value)).toEqual(['recipients-own-login']);
    });

    test('a login as another user is left alone and the borrow is closed, seen or not', async () => {
      for (const seen of [true, false]) {
        jar = [];
        for (const k of Object.keys(store)) delete store[k];
        await imported();
        if (seen) await noteLoginSeen(HOST);
        jar = [cookie('JSESSIONID', 'persons-own-login')];
        fetchState = 'alive';
        (globalThis.fetch as any).mockImplementation(async () => ({
          ok: true,
          status: 200,
          url: `https://${HOST}/app/center/card.nl`,
          body: null,
          text: async () => `<!-- EMAIL [ other@example.com ] -->`,
        }));
        const out = await eraseShared({ host: HOST });
        expect(out).toMatchObject({ erased: 'yes', grant_id: GRANT });
        expect(jar.map((c) => c.value)).toEqual(['persons-own-login']);
      }
    });
  });

  test('a same-user login via another host is never erased or overwritten', async () => {
    await importShared(await payload());
    fetchState = 'alive';
    jar = [cookie('JSESSIONID', 'personal')];
    expect((await eraseShared({ host: HOST })).erased).toBe('unknown');
    expect(await importShared(await payload({}, blob(), 'take-0000000002'))).toMatchObject({
      imported: false,
      reason: 'foreign_session',
    });
    expect(chrome.cookies.remove).not.toHaveBeenCalled();
  });

  test('two dead login redirects that each rotate the cookie do not prevent import', async () => {
    jar = [cookie('JSESSIONID', 'expired')];
    let count = 0;
    vi.mocked(fetch).mockImplementation(async () => {
      jar = [cookie('JSESSIONID', String(++count))];
      return {
        ok: true,
        status: 200,
        url: `https://${HOST}/app/login/login.nl`,
        body: null,
      } as Response;
    });
    expect(await importShared(await payload())).toEqual({ imported: true });
    expect(count).toBe(2);
  });

  test.each([true, false])(
    'a confirmed rotation remains revocable, prior login page: %s',
    async (seen) => {
      await importShared(await payload());
      if (seen) await noteLoginSeen(HOST);
      const before = await beginRotation(HOST);
      expect(before).toBeTruthy();
      fetchState = 'alive';
      jar = [cookie('JSESSIONID', 'rotated-by-netsuite')];
      await finishRotation(before!, await sessionFp(jar[0].value));
      expect(await shareMarkersLive()).toMatchObject([{ host: HOST, live: true }]);
      expect((await eraseShared({ host: HOST })).erased).toBe('yes');
      expect(jar).toEqual([]);
    },
  );

  test.each([
    ['/app/center/card.nl', true],
    ['/app/login/login.nl', false],
    ['/app/center/card.nl?sso=1', false],
  ] as const)('browser renewal on %s', async (path, tracked) => {
    await importShared(await payload());
    fetchState = 'alive';
    const listeners = new Map<string, (event: any) => void>();
    const event = (name: string) => ({
      addListener: (fn: (value: any) => void) => listeners.set(name, fn),
    });
    Object.assign(chrome, {
      tabs: { get: async () => ({ incognito: false }) },
      webRequest: {
        onBeforeRequest: event('start'),
        onHeadersReceived: event('headers'),
        onErrorOccurred: event('error'),
      },
    });
    startRotationWatch();
    const meta = {
      requestId: 'req',
      method: 'GET',
      tabId: 2,
      initiator: `https://${HOST}`,
      url: `https://${HOST}${path}`,
    };
    vi.mocked(chrome.cookies.getAll).mockClear();
    listeners.get('start')!(meta);
    // Let the pre-request marker read finish before the simulated response.
    if (tracked) await vi.waitFor(() => expect(chrome.cookies.getAll).toHaveBeenCalledTimes(1));
    const next = crypto.randomUUID();
    jar = [cookie('JSESSIONID', next)];
    listeners.get('headers')!({
      ...meta,
      statusCode: 200,
      responseHeaders: [{ name: 'Set-Cookie', value: `JSESSIONID=${next}; Secure; HttpOnly` }],
    });
    if (tracked) {
      const expected = await sessionFp(next);
      await vi.waitFor(() => expect(store[SHARE_MARKER_KEY][HOST].fp).toBe(expected));
    }
    expect(JSON.stringify(store).includes(next)).toBe(false);
    expect((await eraseShared({ host: HOST })).erased).toBe(tracked ? 'yes' : 'unknown');
    expect(jar.length).toBe(tracked ? 0 : 1);
  });

  test('a login during rotation invalidates the response', async () => {
    await importShared(await payload());
    const before = await beginRotation(HOST);
    await noteLoginSeen(HOST);
    jar = [cookie('JSESSIONID', 'personal')];
    fetchState = 'alive';
    await finishRotation(before!, await sessionFp(jar[0].value));
    expect((await eraseShared({ host: HOST })).erased).toBe('unknown');
    expect(chrome.cookies.remove).not.toHaveBeenCalled();
  });

  test('expiry after rotation needs no bridge, and a stale alarm respects the newer lease', async () => {
    const create = vi.fn();
    Object.assign(chrome, { alarms: { create, clear: vi.fn() } });
    await importShared(await payload());
    const before = await beginRotation(HOST);
    const end = before!.marker.endsAt!;
    expect(create).toHaveBeenCalledWith(expect.any(String), { when: end });
    jar = [cookie('JSESSIONID', 'rotated')];
    fetchState = 'alive';
    await finishRotation(before!, await sessionFp(jar[0].value));
    await checkShareExpiry(HOST, end - 1);
    expect(jar).toHaveLength(1);
    await checkShareExpiry(HOST, end);
    expect(jar).toEqual([]);
    expect(await shareMarkers()).toMatchObject([{ erased: true }]);
  });

  test('a login of a person on a page that names nobody is not erased, nor written over', async () => {
    await importShared(await payload());
    jar = [cookie('JSESSIONID', 'persons-own-login')];
    fetchState = 'alive';
    fetchUser = '';
    const out: any = await eraseShared({ host: HOST });
    expect(out.erased).toBe('unknown');
    expect(jar.map((c) => c.value)).toEqual(['persons-own-login']);
    expect(await importShared(await payload({}, blob(), 'take-0000000002'))).toMatchObject({
      imported: false,
      reason: 'foreign_session',
    });
    expect(jar.map((c) => c.value)).toEqual(['persons-own-login']);
  });

  test('a login finished while the probe runs is not erased', async () => {
    await importShared(await payload());
    jar = [cookie('JSESSIONID', 'login-page-leftover')];
    fetchState = 'dead';
    let release!: () => void;
    probeGate = new Promise<void>((resolve) => (release = resolve));
    const erasing = eraseShared({ host: HOST });
    await new Promise((r) => setTimeout(r, 10));
    jar = [cookie('JSESSIONID', 'login-just-finished')];
    release();
    const out: any = await erasing;
    expect(out.erased).toBe('unknown');
    expect(jar.map((c) => c.value)).toEqual(['login-just-finished']);
  });

  test('a login finished while an import probes is neither erased nor written over', async () => {
    jar = [cookie('JSESSIONID', 'login-page-leftover')];
    fetchState = 'dead';
    let release!: () => void;
    probeGate = new Promise<void>((resolve) => (release = resolve));
    const importing = (async () => importShared(await payload()))();
    await new Promise((r) => setTimeout(r, 10));
    jar = [cookie('JSESSIONID', 'login-just-finished')];
    release();
    expect(await importing).toMatchObject({
      imported: false,
      reason: 'foreign_session',
      erased: 'not_written',
    });
    expect(jar.map((c) => c.value)).toEqual(['login-just-finished']);
  });

  test('the same for a retake of the grant whose session changed during the probe', async () => {
    expect(await importShared(await payload())).toEqual({ imported: true });
    jar = [cookie('JSESSIONID', 'login-page-leftover')];
    fetchState = 'dead';
    const second = await payload({}, blob(), 'take-0000000002');
    let release!: () => void;
    probeGate = new Promise<void>((resolve) => (release = resolve));
    const importing = importShared(second);
    await new Promise((r) => setTimeout(r, 10));
    jar = [cookie('JSESSIONID', 'login-just-finished')];
    release();
    expect(await importing).toMatchObject({ imported: false, reason: 'foreign_session' });
    expect(jar.map((c) => c.value)).toEqual(['login-just-finished']);
  });

  test('the markers say whether the borrowed session is the one in the profile now', async () => {
    expect(await importShared(await payload())).toEqual({ imported: true });
    expect(await shareMarkersLive()).toMatchObject([{ host: HOST, live: true }]);
    await noteLoginSeen(HOST);
    jar = [cookie('JSESSIONID', 'login-made-since')];
    fetchState = 'alive';
    // Not told apart from the borrowed session: it stays guarded.
    expect(await shareMarkersLive()).toMatchObject([{ host: HOST, live: true }]);
    // Another user alive is the person's own login: not guarded.
    fetchUser = 'other@example.com';
    expect(await shareMarkersLive()).toMatchObject([{ host: HOST, live: false }]);
    fetchUser = 'user@example.com';
    jar = [];
    expect(await shareMarkersLive()).toMatchObject([{ host: HOST, live: false }]);
  });

  test('eraseHostCookies is yes only when a re-read finds none', async () => {
    jar = [cookie('JSESSIONID', 'v'), cookie('NS_ROUTING', 'r')];
    expect(await eraseHostCookies(HOST)).toBe('yes');
    jar = [cookie('JSESSIONID', 'v')];
    removeFails = true;
    expect(await eraseHostCookies(HOST)).toBe('no');
  });

  test('yes reports every take id of the lease and keeps the marker until the board has it', async () => {
    store[SHARE_MARKER_KEY] = { ...marker };
    jar = [cookie('JSESSIONID', SECRET)];
    expect(await eraseShared({ host: HOST })).toEqual({
      erased: 'yes',
      grant_id: GRANT,
      take_ids: [TAKE],
      gen: 3,
    });
    expect(jar).toEqual([]);
    expect(await shareMarkers()).toHaveLength(1);
    // A report that did not get through can be sent again, still with every take id.
    expect(await eraseShared({ host: HOST })).toMatchObject({ erased: 'yes', take_ids: [TAKE] });
  });

  test('the marker goes on the board acknowledgement, of that grant only', async () => {
    store[SHARE_MARKER_KEY] = { ...marker };
    expect(await ackShared({ host: HOST, grant_id: 'grant-other-0001' })).toEqual({
      cleared: false,
    });
    expect(await shareMarkers()).toHaveLength(1);
    // The same grant with another list of take ids is not the report the marker waits for.
    for (const take_ids of [undefined, [], ['other-take-0001'], [TAKE, 'take-0000000002']]) {
      expect(await ackShared({ host: HOST, grant_id: GRANT, take_ids })).toEqual({
        cleared: false,
      });
    }
    expect(await shareMarkers()).toHaveLength(1);
    expect(await ackShared({ host: HOST, grant_id: GRANT, take_ids: [TAKE] })).toEqual({
      cleared: true,
    });
    expect(await shareMarkers()).toEqual([]);
    await expect(
      ackShared({ host: 'evil.com', grant_id: GRANT, take_ids: [TAKE] }),
    ).rejects.toThrow(/not a NetSuite/);
  });

  test('no keeps the marker so the answer survives a restart', async () => {
    store[SHARE_MARKER_KEY] = { ...marker };
    jar = [cookie('JSESSIONID', SECRET)];
    removeFails = true;
    expect(await eraseShared({ host: HOST })).toMatchObject({ erased: 'no' });
    expect(await shareMarkers()).toHaveLength(1);
  });

  test('another user logged in is unknown and is not touched', async () => {
    store[SHARE_MARKER_KEY] = { ...marker };
    jar = [cookie('JSESSIONID', 'someone-else')];
    fetchState = 'alive';
    fetchUser = 'other@example.com';
    // The probe reads the identity from the page.
    (globalThis.fetch as any).mockImplementation(async () => ({
      ok: true,
      status: 200,
      url: `https://${HOST}/app/center/card.nl`,
      body: null,
      text: async () => `<!-- EMAIL [ other@example.com ] -->`,
    }));
    const out = await eraseShared({ host: HOST });
    expect(out.erased).toBe('unknown');
    expect(jar.map((c) => c.value)).toEqual(['someone-else']);
  });

  test('a profile that cannot be checked is unknown and is not touched', async () => {
    store[SHARE_MARKER_KEY] = { ...marker };
    jar = [cookie('JSESSIONID', SECRET)];
    fetchState = 'unknown';
    expect((await eraseShared({ host: HOST })).erased).toBe('unknown');
    expect(jar).toHaveLength(1);
  });

  test('no marker and no session in the profile is not_written, nothing is touched', async () => {
    jar = [cookie('lang', 'en')];
    expect(await eraseShared({ host: HOST })).toEqual({ erased: 'not_written' });
    expect(jar).toHaveLength(1);
  });

  test('no marker and a dead session is not_written, the cookie is left alone', async () => {
    jar = [cookie('JSESSIONID', 'persons-own-session')];
    fetchState = 'dead';
    expect(await eraseShared({ host: HOST })).toEqual({ erased: 'not_written' });
    expect(jar).toHaveLength(1);
  });

  test('no marker and a live session is unknown: the profile is not ours to erase', async () => {
    jar = [cookie('JSESSIONID', 'persons-own-session')];
    fetchState = 'alive';
    expect(await eraseShared({ host: HOST })).toEqual({ erased: 'unknown' });
    expect(jar).toHaveLength(1);
  });

  test('no marker and a probe that cannot tell is unknown', async () => {
    jar = [cookie('JSESSIONID', 'persons-own-session')];
    fetchState = 'unknown';
    expect(await eraseShared({ host: HOST })).toEqual({ erased: 'unknown' });
  });

  test('a dead session is erased and a profile with no cookies is yes', async () => {
    store[SHARE_MARKER_KEY] = { ...marker };
    jar = [];
    expect((await eraseShared({ host: HOST })).erased).toBe('yes');
  });
});
