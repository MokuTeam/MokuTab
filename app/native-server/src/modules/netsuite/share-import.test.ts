import { IDLE_POLL_MS, WATCH_MS, ShareImport, type ShareImportDeps } from './share-import';
import { DEFAULT_NS_POLICY, type NsPolicy } from './config';

const TAKE = 'take-0000000001';
const GRANT = 'grant-0000000001';
const SECRET = 'JSESSION-borrowed-value-1';

function build(
  over: Partial<ShareImportDeps> = {},
  pending: any[] = [
    { take_id: TAKE, grant_id: GRANT, account: '1234567', user: 'User@Example.com', ready: true },
  ],
  entry: any = { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' }, gen: 3 },
) {
  const calls: Array<{ method: string; route: string; body?: any }> = [];
  const imports: any[] = [];
  const deps: ShareImportDeps = {
    store: {
      request: async (method: string, route: string, options: any = {}) => {
        calls.push({ method, route, body: options.body });
        if (route === '/shared/pending') return { kind: 'ok', status: 200, body: { pending } };
        if (route === '/shared/entry') return { kind: 'ok', status: 200, body: entry };
        return { kind: 'ok', status: 200, body: {} };
      },
    } as any,
    policy: () => DEFAULT_NS_POLICY,
    importEntry: async (_profile, payload) => {
      imports.push(payload);
      return { imported: true };
    },
    erase: async () => ({ erased: 'yes', grant_id: GRANT, take_ids: [TAKE], gen: 3 }),
    markers: async () => [],
    connectedProfiles: () => ['work'],
    ...over,
  };
  return { share: new ShareImport(deps), calls, imports };
}

describe('pending', () => {
  test('lists clean metadata, lower-cases the user and drops malformed or excluded entries', async () => {
    const policy: NsPolicy = { ...DEFAULT_NS_POLICY, denyAccounts: new Set(['7654321']) };
    const { share } = build({ policy: () => policy }, [
      {
        take_id: TAKE,
        grant_id: GRANT,
        account: '1234567',
        user: 'User@Example.com',
        key: 'nope',
        code: '1',
      },
      { take_id: 'x', grant_id: GRANT, account: '1234567', user: 'u@example.com' },
      {
        take_id: 'take-0000000002',
        grant_id: GRANT,
        account: 'not an account',
        user: 'u@example.com',
      },
      { take_id: 'take-0000000003', grant_id: GRANT, account: '1234567', user: '' },
      { take_id: 'take-0000000004', grant_id: GRANT, account: '7654321', user: 'u@example.com' },
    ]);
    expect(await share.pending('work')).toEqual([
      {
        take_id: TAKE,
        grant_id: GRANT,
        account: '1234567',
        user: 'user@example.com',
        expires_at: null,
        ready: false,
      },
    ]);
  });

  test('a profile the module excludes sees nothing', async () => {
    const policy: NsPolicy = { ...DEFAULT_NS_POLICY, profiles: new Set(['home']) };
    expect(await build({ policy: () => policy }).share.pending('work')).toEqual([]);
  });
});

describe('sendKey', () => {
  test('posts the public key only and refuses a bad take id', async () => {
    const { share, calls } = build();
    expect(await share.sendKey('work', { take_id: TAKE, pub: 'PUB' })).toBe(true);
    expect(calls[0]).toEqual({
      method: 'POST',
      route: '/shared/key',
      body: { take_id: TAKE, pub: 'PUB' },
    });
    expect(await share.sendKey('work', { take_id: 'x', pub: 'PUB' })).toBe(false);
    expect(await share.sendKey('work', { take_id: TAKE })).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe('pollOnce', () => {
  test('fetches a confirmed take once and hands the ciphertext to the extension with the grant', async () => {
    const { share, calls, imports } = build();
    expect(await share.pollOnce('work')).toBe(1);
    expect(imports).toEqual([
      {
        host: '1234567.app.netsuite.com',
        take_id: TAKE,
        grant_id: GRANT,
        account: '1234567',
        user: 'user@example.com',
        cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' },
      },
    ]);
    // Imported: nothing is reported back, the board saw the fetch.
    expect(calls.filter((c) => c.route === '/shared/return')).toEqual([]);
    expect(await share.pollOnce('work')).toBe(0);
    expect(calls.filter((c) => c.route === '/shared/entry')).toHaveLength(1);
  });

  test('a take that is not confirmed yet is left alone', async () => {
    const { share, calls } = build({}, [
      { take_id: TAKE, grant_id: GRANT, account: '1234567', user: 'u@example.com', ready: false },
    ]);
    expect(await share.pollOnce('work')).toBe(0);
    expect(calls.map((c) => c.route)).toEqual(['/shared/pending']);
  });

  test.each([
    [
      'not_written',
      { imported: false, reason: 'foreign_session', erased: 'not_written' },
      'not_written',
    ],
    ['no', { imported: false, reason: 'erase_failed', erased: 'no' }, 'no'],
    ['a made-up word', { imported: false, reason: 'x', erased: 'maybe' }, 'unknown'],
  ])('a refused import is reported as not_imported with %s', async (_n, result, erased) => {
    const { share, calls } = build({ importEntry: async () => result });
    await share.pollOnce('work');
    expect(calls.find((c) => c.route === '/shared/return')?.body).toEqual({
      grant_id: GRANT,
      take_id: TAKE,
      gen: 3,
      reason: 'not_imported',
      erased,
    });
  });

  test('an extension that fails after the entry was fetched is unknown, never not_written', async () => {
    const { share, calls } = build({
      importEntry: async () => {
        throw new Error(`boom ${SECRET}`);
      },
    });
    await share.pollOnce('work');
    expect(calls.find((c) => c.route === '/shared/return')?.body.erased).toBe('unknown');
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });

  test('an entry the board does not hand over is not_written', async () => {
    const { share, calls } = build({}, undefined, {});
    await share.pollOnce('work');
    expect(calls.find((c) => c.route === '/shared/return')?.body).toMatchObject({
      reason: 'not_imported',
      erased: 'not_written',
    });
  });
});

describe('polling a board without the route', () => {
  test('is not repeated for a minute', async () => {
    let clock = 1000;
    const asked: string[] = [];
    const { share } = build({
      now: () => clock,
      store: {
        request: async (_m: string, route: string) => {
          asked.push(route);
          return { kind: 'error', status: 404, code: 'http_404', body: null };
        },
      } as any,
    });
    await share.pollOnce('work');
    await share.pollOnce('work');
    expect(asked).toHaveLength(1);
    clock += 60_001;
    await share.pollOnce('work');
    expect(asked).toHaveLength(2);
  });
});

describe('an entry answer that did not arrive', () => {
  const lost = (answer: any, markers?: (profile: string) => Promise<any[]>) => {
    const calls: any[] = [];
    const { share } = build({
      markers,
      store: {
        request: async (method: string, route: string, options: any = {}) => {
          calls.push({ route, body: options.body });
          if (route === '/shared/pending') {
            return {
              kind: 'ok',
              status: 200,
              body: {
                pending: [
                  {
                    take_id: TAKE,
                    grant_id: GRANT,
                    account: '1234567',
                    user: 'u@example.com',
                    ready: true,
                  },
                ],
              },
            };
          }
          if (route === '/shared/entry') return answer;
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
    });
    return { share, calls };
  };

  test('a lost answer reached nothing: not_written, so the board does not hold the take for good', async () => {
    const { share, calls } = lost({ kind: 'no_store', reason: 'timeout' }, async () => []);
    await share.pollOnce('work');
    expect(calls.find((c) => c.route === '/shared/return')?.body.erased).toBe('not_written');
  });

  test('a lost answer for a take the extension has a trace of, or cannot be asked about, is unknown', async () => {
    const traced = lost({ kind: 'no_store', reason: 'timeout' }, async () => [
      { take_ids: [TAKE] },
    ]);
    await traced.share.pollOnce('work');
    expect(traced.calls.find((c) => c.route === '/shared/return')?.body.erased).toBe('unknown');
    const blind = lost({ kind: 'no_store', reason: 'timeout' });
    await blind.share.pollOnce('work');
    expect(blind.calls.find((c) => c.route === '/shared/return')?.body.erased).toBe('unknown');
  });

  describe('after a bridge restart the take may already be imported', () => {
    const refused = { kind: 'error', status: 409, code: 'gone', body: {} };
    const reportOf = async (markers: any) => {
      const { share, calls } = lost(refused, markers);
      await share.pollOnce('work');
      return calls.find((c) => c.route === '/shared/return')?.body.erased;
    };

    test('a take the extension has a trace of is unknown, never not_written', async () => {
      expect(await reportOf(async () => [{ account: '1234567', take_ids: [TAKE] }])).toBe(
        'unknown',
      );
    });

    test('markers that cannot be read, or no way to read them, are unknown', async () => {
      expect(
        await reportOf(async () => {
          throw new Error('extension gone');
        }),
      ).toBe('unknown');
      expect(await reportOf(undefined)).toBe('unknown');
    });

    test('a take with no trace and an error from the board is not_written', async () => {
      expect(
        await reportOf(async () => [{ account: '1234567', take_ids: ['take-0000000099'] }]),
      ).toBe('not_written');
      expect(await reportOf(async () => [])).toBe('not_written');
    });
  });

  test('an error the board answered is not_written', async () => {
    const { share, calls } = lost(
      { kind: 'error', status: 409, code: 'not_ready', body: {} },
      async () => [],
    );
    await share.pollOnce('work');
    expect(calls.find((c) => c.route === '/shared/return')?.body.erased).toBe('not_written');
  });
});

describe('the marker and the report', () => {
  const acks: Array<[string, string, string, string[]]> = [];
  const ackDep = async (profile: string, host: string, grantId: string, takeIds: string[]) => {
    acks.push([profile, host, grantId, takeIds]);
  };
  const failing = (kind: 'ok' | 'no_store') => ({
    store: {
      request: async (_m: string, route: string) => {
        if (route === '/shared/pending') {
          return {
            kind: 'ok',
            status: 200,
            body: {
              pending: [
                {
                  take_id: TAKE,
                  grant_id: GRANT,
                  account: '1234567',
                  user: 'u@example.com',
                  ready: true,
                },
              ],
            },
          };
        }
        if (route === '/shared/entry') {
          return {
            kind: 'ok',
            status: 200,
            body: { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' }, gen: 3 },
          };
        }
        return kind === 'ok'
          ? { kind: 'ok', status: 200, body: {} }
          : { kind: 'no_store', reason: 'x' };
      },
    } as any,
  });

  test('a return the board has with yes is acknowledged, so the extension can drop its marker', async () => {
    acks.length = 0;
    const { share } = build({ ack: ackDep });
    expect(await share.returnShared('work', '1234567')).toEqual({ erased: 'yes', reported: true });
    expect(acks).toEqual([['work', '1234567.app.netsuite.com', GRANT, [TAKE]]]);
  });

  test('a return the board did not get is not acknowledged: the next one sends it again', async () => {
    acks.length = 0;
    const { share } = build({ ...failing('no_store'), ack: ackDep });
    expect(await share.returnShared('work', '1234567')).toEqual({ erased: 'yes', reported: false });
    expect(acks).toEqual([]);
  });

  test('only yes is acknowledged', async () => {
    acks.length = 0;
    const { share } = build({
      ack: ackDep,
      erase: async () => ({ erased: 'no', grant_id: GRANT, take_ids: [TAKE], gen: 3 }),
    });
    await share.returnShared('work', '1234567');
    expect(acks).toEqual([]);
  });

  test('a refused import that erased reports every take id of the lease and is acknowledged', async () => {
    acks.length = 0;
    const calls: any[] = [];
    const base = failing('ok');
    const { share } = build({
      ...base,
      store: {
        request: async (m: string, route: string, o: any) => {
          calls.push({ route, body: o?.body });
          return (base.store as any).request(m, route, o);
        },
      } as any,
      ack: ackDep,
      importEntry: async () => ({
        imported: false,
        reason: 'write_failed',
        erased: 'yes',
        grant_id: GRANT,
        take_ids: ['take-0000000000', TAKE],
        gen: 3,
      }),
    });
    await share.pollOnce('work');
    expect(calls.find((c) => c.route === '/shared/return').body).toMatchObject({
      grant_id: GRANT,
      take_id: TAKE,
      take_ids: ['take-0000000000', TAKE],
      reason: 'not_imported',
      erased: 'yes',
    });
    expect(acks).toHaveLength(1);
  });

  test('a refused import whose report failed is not acknowledged', async () => {
    acks.length = 0;
    const { share } = build({
      ...failing('no_store'),
      ack: ackDep,
      importEntry: async () => ({
        imported: false,
        reason: 'write_failed',
        erased: 'yes',
        grant_id: GRANT,
        take_ids: [TAKE],
      }),
    });
    await share.pollOnce('work');
    expect(acks).toEqual([]);
  });

  test('an acknowledgement the extension cannot take is not an error', async () => {
    const { share } = build({
      ack: async () => {
        throw new Error('gone');
      },
    });
    expect(await share.returnShared('work', '1234567')).toEqual({ erased: 'yes', reported: true });
  });
});

describe('an erased lease the board no longer knows', () => {
  const storeAnswering = (returnAnswer: any, calls: any[]) =>
    ({
      request: async (method: string, route: string, options: any = {}) => {
        calls.push({ method, route, body: options.body });
        if (route === '/shared/return') return returnAnswer;
        if (route === '/shared/pending') return { kind: 'ok', status: 200, body: { pending: [] } };
        return { kind: 'ok', status: 200, body: {} };
      },
    }) as any;

  test('a refusal "no such borrow" is final: the marker is acknowledged', async () => {
    const calls: any[] = [];
    const acks: any[] = [];
    const { share } = build({
      store: storeAnswering({ kind: 'error', status: 404, code: 'none', body: {} }, calls),
      ack: async (...args: any[]) => void acks.push(args),
    });
    expect(await share.returnShared('work', '1234567')).toEqual({ erased: 'yes', reported: false });
    expect(acks).toEqual([['work', '1234567.app.netsuite.com', GRANT, [TAKE]]]);
  });

  test('a busy or absent board is not final: the marker stays for the next try', async () => {
    for (const answer of [
      { kind: 'no_store', reason: 'down' },
      { kind: 'error', status: 401, code: 'auth', body: {} },
      { kind: 'error', status: 409, code: 'share_off', body: {} },
      { kind: 'error', status: 404, code: 'http_404', body: {} },
      { kind: 'error', status: 500, code: 'x', body: {} },
    ]) {
      const acks: any[] = [];
      const { share } = build({
        store: storeAnswering(answer, []),
        ack: async (...args: any[]) => void acks.push(args),
      });
      await share.returnShared('work', '1234567');
      expect(acks).toEqual([]);
    }
  });

  test('a new grant blocked by it reports the old lease, then imports', async () => {
    const calls: any[] = [];
    const sent: any[] = [];
    let blocked = true;
    const { share } = build({
      store: {
        request: async (method: string, route: string, options: any = {}) => {
          calls.push({ route, body: options.body });
          if (route === '/shared/pending')
            return {
              kind: 'ok',
              status: 200,
              body: {
                pending: [
                  {
                    take_id: 'take-0000000002',
                    grant_id: 'grant-0000000002',
                    account: '1234567',
                    user: 'user@example.com',
                    ready: true,
                  },
                ],
              },
            };
          if (route === '/shared/entry')
            return {
              kind: 'ok',
              status: 200,
              body: { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' }, gen: 4 },
            };
          if (route === '/shared/return') {
            blocked = false;
            return { kind: 'error', status: 404, code: 'none', body: {} };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      importEntry: async (_p, payload) => {
        sent.push(payload.take_id);
        return blocked
          ? {
              imported: false,
              reason: 'older_lease_open',
              erased: 'not_written',
              older_erased: true,
            }
          : { imported: true };
      },
    });
    await share.pollOnce('work');
    expect(sent).toEqual(['take-0000000002', 'take-0000000002']);
    expect(calls.filter((c) => c.route === '/shared/return')).toHaveLength(1);
    expect(calls.find((c) => c.route === '/shared/return')!.body.grant_id).toBe(GRANT);
  });

  test('a new grant blocked by an older lease still in use does not end it and is refused', async () => {
    const calls: any[] = [];
    const sent: any[] = [];
    let blocked = true;
    const { share } = build({
      store: {
        request: async (method: string, route: string, options: any = {}) => {
          calls.push({ route, body: options.body });
          if (route === '/shared/pending')
            return {
              kind: 'ok',
              status: 200,
              body: {
                pending: [
                  {
                    take_id: 'take-0000000002',
                    grant_id: 'grant-0000000002',
                    account: '1234567',
                    user: 'user@example.com',
                    ready: true,
                  },
                ],
              },
            };
          if (route === '/shared/entry')
            return {
              kind: 'ok',
              status: 200,
              body: { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' }, gen: 4 },
            };
          if (route === '/shared/return') {
            blocked = false;
            return { kind: 'error', status: 404, code: 'none', body: {} };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      importEntry: async (_p, payload) => {
        sent.push(payload.take_id);
        return blocked
          ? {
              imported: false,
              reason: 'older_lease_open',
              erased: 'not_written',
              older_erased: false,
            }
          : { imported: true };
      },
    });
    await share.pollOnce('work');
    expect(sent).toEqual(['take-0000000002']);
    const reports = calls.filter((c) => c.route === '/shared/return');
    expect(reports).toHaveLength(1);
    expect(reports[0].body).toMatchObject({ grant_id: 'grant-0000000002', erased: 'not_written' });
  });
});

describe('a report without a known generation', () => {
  test('never carries gen: null, which the board answers with 400', async () => {
    const reports: any[] = [];
    const { share } = build(
      {
        store: {
          request: async (_m: string, route: string, options: any = {}) => {
            if (route === '/shared/return') reports.push(options.body);
            if (route === '/shared/pending')
              return {
                kind: 'ok',
                status: 200,
                body: {
                  pending: [
                    {
                      take_id: TAKE,
                      grant_id: GRANT,
                      account: '1234567',
                      user: 'user@example.com',
                      ready: true,
                    },
                  ],
                },
              };
            if (route === '/shared/entry')
              return { kind: 'error', status: 409, code: 'x', body: {} };
            return { kind: 'ok', status: 200, body: {} };
          },
        } as any,
        erase: async () => ({ erased: 'yes', grant_id: GRANT, take_ids: [TAKE] }),
      },
      [],
    );
    await share.pollOnce('work');
    await share.returnShared('work', '1234567');
    expect(reports.length).toBeGreaterThanOrEqual(1);
    for (const body of reports) expect('gen' in body).toBe(false);
  });

  test('a numeric generation is still sent', async () => {
    const reports: any[] = [];
    const { share } = build({
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/return') reports.push(options.body);
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
    });
    await share.returnShared('work', '1234567');
    expect(reports[0].gen).toBe(3);
  });
});

describe('only a whole generation from 1 is sent', () => {
  test.each([[0], [-1], [1.5], [NaN], ['x'], [null]])('%p is left out', async (gen) => {
    const reports: any[] = [];
    const { share } = build({
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/return') reports.push(options.body);
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      erase: async () => ({ erased: 'yes', grant_id: GRANT, take_ids: [TAKE], gen }) as any,
    });
    await share.returnShared('work', '1234567');
    expect('gen' in reports[0]).toBe(false);
  });
});

describe('a not_imported report the board did not take', () => {
  test('is sent again on the next poll until it is accepted, and then acknowledged once', async () => {
    const reports: any[] = [];
    const acks: any[] = [];
    let accept = false;
    const { share } = build({
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/pending')
            return {
              kind: 'ok',
              status: 200,
              body: {
                pending: [
                  {
                    take_id: TAKE,
                    grant_id: GRANT,
                    account: '1234567',
                    user: 'u@example.com',
                    ready: true,
                  },
                ],
              },
            };
          if (route === '/shared/entry')
            return {
              kind: 'ok',
              status: 200,
              body: { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' } },
            };
          if (route === '/shared/return') {
            reports.push(options.body);
            return accept
              ? { kind: 'ok', status: 200, body: {} }
              : { kind: 'no_store', reason: 'down' };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      importEntry: async () => ({
        imported: false,
        reason: 'write_failed',
        erased: 'yes',
        grant_id: GRANT,
        take_ids: [TAKE],
        gen: 3,
      }),
      ack: async (...args: any[]) => void acks.push(args),
    });
    await share.pollOnce('work');
    expect(reports).toHaveLength(1);
    expect(acks).toEqual([]);
    await share.pollOnce('work');
    expect(reports).toHaveLength(2);
    accept = true;
    await share.pollOnce('work');
    expect(reports).toHaveLength(3);
    expect(acks).toHaveLength(1);
    await share.pollOnce('work');
    expect(reports).toHaveLength(3);
    expect(acks).toHaveLength(1);
  });
});

describe('how often a profile is polled', () => {
  const polled = (clock: { now: number }) => {
    const calls: string[] = [];
    const { share } = build({
      now: () => clock.now,
      store: {
        request: async (_m: string, route: string) => {
          calls.push(route);
          return { kind: 'ok', status: 200, body: { pending: [] } };
        },
      } as any,
    });
    return { share, calls };
  };

  test('once a minute while nobody looks, every time after the popup looked or a key was sent', async () => {
    const clock = { now: 1_000_000 };
    const { share, calls } = polled(clock);
    await share.pollOnce('work');
    clock.now += 5_000;
    await share.pollOnce('work');
    expect(calls).toHaveLength(1);
    clock.now += IDLE_POLL_MS;
    await share.pollOnce('work');
    expect(calls).toHaveLength(2);
    await share.pending('work');
    const before = calls.length;
    clock.now += 5_000;
    await share.pollOnce('work');
    clock.now += 5_000;
    await share.pollOnce('work');
    expect(calls.length).toBe(before + 2);
    clock.now += WATCH_MS + 1;
    await share.pollOnce('work');
    clock.now += 5_000;
    await share.pollOnce('work');
    expect(calls.length).toBe(before + 3);
  });
});

describe('the time a take has left', () => {
  test('expires_in_ms is passed on when it is a number of milliseconds, and left out otherwise', async () => {
    const item = (extra: Record<string, unknown>) => ({
      take_id: TAKE,
      grant_id: GRANT,
      account: '1234567',
      user: 'u@example.com',
      ready: false,
      ...extra,
    });
    const { share } = build({}, [
      item({ expires_in_ms: 90_000.7 }),
      item({ take_id: 'take-0000000002', expires_in_ms: '5' }),
      item({ take_id: 'take-0000000003', expires_in_ms: -1 }),
      item({ take_id: 'take-0000000004' }),
    ]);
    const out = await share.pending('work');
    expect(out.map((t) => t.expires_in_ms)).toEqual([90_000, undefined, undefined, undefined]);
  });
});

describe('a profile outside MOKUTAB_AGENT_PROFILES', () => {
  test('is offered nothing, makes no key and fetches no entry', async () => {
    const before = process.env.MOKUTAB_AGENT_PROFILES;
    try {
      process.env.MOKUTAB_AGENT_PROFILES = 'agent';
      const { share, calls, imports } = build();
      expect(await share.pending('work')).toEqual([]);
      expect(await share.sendKey('work', { take_id: TAKE, pub: 'abc' })).toBe(false);
      expect(await share.pollOnce('work')).toBe(0);
      expect(calls).toEqual([]);
      expect(imports).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.MOKUTAB_AGENT_PROFILES;
      else process.env.MOKUTAB_AGENT_PROFILES = before;
    }
  });
});

describe('unsent reports meeting a newer take or a refusing store', () => {
  const T2 = 'take-0000000002';
  const pendingBody = {
    pending: [TAKE, T2].map((id) => ({
      take_id: id,
      grant_id: GRANT,
      account: '1234567',
      user: 'u@example.com',
      ready: true,
    })),
  };
  const make = (reply: (body: any, n: number) => any, markers: any[] = []) => {
    const posts: any[] = [];
    let erases = 0;
    const { share } = build({
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/pending') return { kind: 'ok', status: 200, body: pendingBody };
          if (route === '/shared/entry')
            return {
              kind: 'ok',
              status: 200,
              body: { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' } },
            };
          if (route === '/shared/return') {
            posts.push(options.body);
            return reply(options.body, posts.length);
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      importEntry: async (_p, payload) => ({
        imported: false,
        reason: 'write_failed',
        erased: 'yes',
        grant_id: GRANT,
        take_ids: [String(payload.take_id)],
        gen: 3,
      }),
      erase: async () => {
        erases += 1;
        return { erased: 'yes', grant_id: GRANT, take_ids: [TAKE], gen: 3 };
      },
      markers: async () => markers,
    });
    return { share, posts, erases: () => erases };
  };

  test('an older report is not erased over a newer take of the grant, and is dropped', async () => {
    const live = [{ host: '1234567.app.netsuite.com', grant_id: GRANT, take_ids: [TAKE, T2] }];
    let phase = 0;
    const t = make((body, n) => {
      if (phase === 0) return { kind: 'no_store', reason: 'down' };
      return { kind: 'error', status: 409, code: 'open_takes', body: { open_take_ids: [T2] } };
    }, live);
    await t.share.pollOnce('work');
    phase = 1;
    await t.share.pollOnce('work');
    expect(t.erases()).toBe(0);
    const before = t.posts.length;
    await t.share.pollOnce('work');
    expect(t.posts.length - before).toBeLessThanOrEqual(2);
  });

  test('a report the store refuses with a status does not hold back the others', async () => {
    let phase = 0;
    const t = make((body) => {
      if (phase === 0) return { kind: 'no_store', reason: 'down' };
      return body.take_id === TAKE
        ? { kind: 'error', status: 400, code: 'bad', body: {} }
        : { kind: 'ok', status: 200, body: {} };
    });
    await t.share.pollOnce('work');
    phase = 1;
    const before = t.posts.length;
    await t.share.pollOnce('work');
    expect(t.posts.slice(before).some((b) => b.take_id === T2)).toBe(true);
  });
});

describe('an older report when the markers cannot be read', () => {
  test('is not erased and not dropped: it stays to be sent again', async () => {
    const T2 = 'take-0000000002';
    let phase = 0;
    let erases = 0;
    const saved: any[] = [];
    const { share } = build({
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/pending')
            return {
              kind: 'ok',
              status: 200,
              body: {
                pending: [
                  {
                    take_id: TAKE,
                    grant_id: GRANT,
                    account: '1234567',
                    user: 'u@example.com',
                    ready: true,
                  },
                ],
              },
            };
          if (route === '/shared/entry')
            return {
              kind: 'ok',
              status: 200,
              body: { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' } },
            };
          if (route === '/shared/return') {
            if (phase === 0) return { kind: 'no_store', reason: 'down' };
            return {
              kind: 'error',
              status: 409,
              code: 'open_takes',
              body: { open_take_ids: [T2] },
            };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      importEntry: async () => ({
        imported: false,
        reason: 'write_failed',
        erased: 'yes',
        grant_id: GRANT,
        take_ids: [TAKE],
        gen: 3,
      }),
      erase: async () => {
        erases += 1;
        return { erased: 'yes', grant_id: GRANT, take_ids: [TAKE], gen: 3 };
      },
      reports: { load: () => [], save: (l: any[]) => void saved.splice(0, saved.length, ...l) },
      markers: async () => {
        if (phase === 1) throw new Error('extension did not answer');
        return [];
      },
    });
    await share.pollOnce('work');
    phase = 1;
    await share.pollOnce('work');
    expect(erases).toBe(0);
    expect(saved).toHaveLength(1);
  });
});

describe('an unsent report across a bridge restart', () => {
  test('is kept in the store and sent by the next bridge until the board takes it', async () => {
    let saved: any[] = [];
    const reports = {
      load: () => saved.map((r) => ({ ...r })),
      save: (l: any[]) => void (saved = l),
    };
    const posts: any[] = [];
    let accept = false;
    const store = {
      request: async (_m: string, route: string, options: any = {}) => {
        if (route === '/shared/pending')
          return {
            kind: 'ok',
            status: 200,
            body: {
              pending: [
                {
                  take_id: TAKE,
                  grant_id: GRANT,
                  account: '1234567',
                  user: 'u@example.com',
                  ready: true,
                },
              ],
            },
          };
        if (route === '/shared/entry') return { kind: 'error', status: 500, code: 'x', body: {} };
        if (route === '/shared/return') {
          posts.push(options.body);
          return accept
            ? { kind: 'ok', status: 200, body: {} }
            : { kind: 'no_store', reason: 'down' };
        }
        return { kind: 'ok', status: 200, body: {} };
      },
    } as any;
    const first = build({ store, reports, markers: async () => [] }).share;
    await first.pollOnce('work');
    expect(saved).toHaveLength(1);
    expect(saved[0].body).toMatchObject({ reason: 'not_imported', erased: 'not_written' });
    expect(JSON.stringify(saved)).not.toMatch(/cookie|value|key/i);
    // The bridge restarts: a new one reads the store and sends the report.
    accept = true;
    const second = build({ store, reports, markers: async () => [] }).share;
    await second.pollOnce('work');
    expect(posts.filter((b) => b.reason === 'not_imported').length).toBeGreaterThanOrEqual(2);
    expect(saved).toEqual([]);
  });
});

describe('a not_imported report answered with open takes', () => {
  test('is erased again and sent once more naming the open takes, and acknowledged for ours', async () => {
    const OPEN = 'take-0000000009';
    const reports: any[] = [];
    const acks: any[] = [];
    let erases = 0;
    const { share } = build({
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/pending')
            return {
              kind: 'ok',
              status: 200,
              body: {
                pending: [
                  {
                    take_id: TAKE,
                    grant_id: GRANT,
                    account: '1234567',
                    user: 'u@example.com',
                    ready: true,
                  },
                ],
              },
            };
          if (route === '/shared/entry')
            return {
              kind: 'ok',
              status: 200,
              body: { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' } },
            };
          if (route === '/shared/return') {
            reports.push(options.body);
            return reports.length === 1
              ? { kind: 'error', status: 409, code: 'open_takes', body: { open_take_ids: [OPEN] } }
              : { kind: 'ok', status: 200, body: {} };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      importEntry: async () => ({
        imported: false,
        reason: 'write_failed',
        erased: 'yes',
        grant_id: GRANT,
        take_ids: [TAKE],
        gen: 3,
      }),
      erase: async () => {
        erases += 1;
        return { erased: 'yes', grant_id: GRANT, take_ids: [TAKE], gen: 3 };
      },
      ack: async (...args: any[]) => void acks.push(args),
    });
    await share.pollOnce('work');
    await share.pollOnce('work');
    expect(reports).toHaveLength(2);
    expect(reports[1]).toMatchObject({
      take_id: OPEN,
      take_ids: [TAKE, OPEN],
      reason: 'not_imported',
    });
    expect(erases).toBe(1);
    expect(acks).toEqual([['work', '1234567.app.netsuite.com', GRANT, [TAKE]]]);
  });
});

describe('a report the store answers with open takes', () => {
  const OPEN = 'take-0000000009';
  const openTakes = {
    kind: 'error',
    status: 409,
    code: 'open_takes',
    body: { ok: false, open_take_ids: [OPEN] },
  };
  const setup = (answers: any[], extra: Partial<ShareImportDeps> = {}) => {
    const posts: any[] = [];
    const acks: any[] = [];
    let erases = 0;
    const { share } = build({
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/return') {
            posts.push(options.body);
            return answers.shift() ?? { kind: 'ok', status: 200, body: {} };
          }
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      erase: async () => {
        erases += 1;
        return { erased: 'yes', grant_id: GRANT, take_ids: [TAKE], gen: 3 };
      },
      ack: async (...args: any[]) => void acks.push(args),
      ...extra,
    });
    return { share, posts, acks, erases: () => erases };
  };

  test.each(['held', 'offline', 'malformed'])(
    'a second profile is %s: never extend yes',
    async (state) => {
      const t = setup([openTakes], {
        connectedProfiles: () => ['work', 'other'],
        markers: async (profile) => {
          if (profile === 'work') return [];
          if (state === 'offline') throw new Error('offline');
          if (state === 'malformed') return [{}];
          return [{ host: '1234567.app.netsuite.com', grant_id: GRANT, take_ids: [OPEN] }];
        },
      });
      expect((await t.share.returnShared('work', '1234567')).reported).toBe(false);
      expect(t.posts).toHaveLength(1);
      expect(t.acks).toEqual([]);
    },
  );

  test('is sent once more, erased again, naming ours and the open ones, and acknowledged for ours', async () => {
    const t = setup([openTakes]);
    expect(await t.share.returnShared('work', '1234567')).toEqual({
      erased: 'yes',
      reported: true,
    });
    expect(t.posts).toHaveLength(2);
    expect(t.posts[1]).toMatchObject({ take_ids: [TAKE, OPEN], take_id: OPEN, erased: 'yes' });
    expect(t.erases()).toBe(2);
    expect(t.acks).toEqual([['work', '1234567.app.netsuite.com', GRANT, [TAKE]]]);
  });

  test('not while one of the open takes is being imported, and not for another 409', async () => {
    for (const answer of [
      { kind: 'error', status: 409, code: 'share_off', body: {} },
      { kind: 'error', status: 409, code: 'open_takes', body: { open: 'nope' } },
    ]) {
      const t = setup([answer]);
      expect((await t.share.returnShared('work', '1234567')).reported).toBe(false);
      expect(t.posts).toHaveLength(1);
      expect(t.acks).toEqual([]);
    }
    const busy = setup([openTakes]);
    (busy.share as any).importing.add(OPEN);
    await busy.share.returnShared('work', '1234567');
    expect(busy.posts).toHaveLength(1);
    expect(busy.acks).toEqual([]);
  });

  test('a take named in the yes is never imported afterwards, even if its entry is fetched later', async () => {
    const posts: any[] = [];
    const imports: string[] = [];
    let answered = 0;
    const { share } = build({
      store: {
        request: async (_m: string, route: string, options: any = {}) => {
          if (route === '/shared/return') {
            posts.push(options.body);
            answered += 1;
            return answered === 1 ? openTakes : { kind: 'ok', status: 200, body: {} };
          }
          if (route === '/shared/pending')
            return {
              kind: 'ok',
              status: 200,
              body: {
                pending: [
                  {
                    take_id: OPEN,
                    grant_id: GRANT,
                    account: '1234567',
                    user: 'u@example.com',
                    ready: true,
                  },
                ],
              },
            };
          if (route === '/shared/entry')
            return {
              kind: 'ok',
              status: 200,
              body: { cipher: { v: 1, epk: 'e', iv: 'i', ct: 'c' } },
            };
          return { kind: 'ok', status: 200, body: {} };
        },
      } as any,
      importEntry: async (_p, payload) => {
        imports.push(String(payload.take_id));
        return { imported: true };
      },
    });
    await share.returnShared('work', '1234567');
    expect(posts[1].take_ids).toEqual([TAKE, OPEN]);
    expect(await share.pollOnce('work')).toBe(0);
    expect(imports).toEqual([]);
  });

  test('a second open_takes is not chased: the marker stays for the next erase job', async () => {
    const t = setup([openTakes, openTakes]);
    expect((await t.share.returnShared('work', '1234567')).reported).toBe(false);
    expect(t.posts).toHaveLength(2);
    expect(t.acks).toEqual([]);
  });
});

describe('returnShared', () => {
  test('erases and reports yes with every take id of the lease', async () => {
    const { share, calls } = build();
    expect(await share.returnShared('work', '1234567')).toEqual({ erased: 'yes', reported: true });
    expect(calls[0]).toEqual({
      method: 'POST',
      route: '/shared/return',
      body: {
        grant_id: GRANT,
        take_id: TAKE,
        take_ids: [TAKE],
        gen: 3,
        reason: 'returned',
        erased: 'yes',
      },
    });
  });

  test('nothing borrowed here: nothing is reported', async () => {
    const { share, calls } = build({ erase: async () => ({ erased: 'unknown' }) });
    expect(await share.returnShared('work', '1234567')).toEqual({
      erased: 'unknown',
      reported: false,
    });
    expect(calls).toEqual([]);
  });

  test('an extension that does not answer is unknown and nothing is reported', async () => {
    const { share, calls } = build({
      erase: async () => {
        throw new Error('no extension');
      },
    });
    expect(await share.returnShared('work', '1234567')).toEqual({
      erased: 'unknown',
      reported: false,
    });
    expect(calls).toEqual([]);
  });

  test('not an account is refused before anything is asked', async () => {
    const { share, calls } = build();
    expect(await share.returnShared('work', 'nope')).toEqual({
      erased: 'unknown',
      reported: false,
    });
    expect(calls).toEqual([]);
  });
});
