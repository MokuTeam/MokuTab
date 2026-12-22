import { shareTool } from './share-tool';
import { ShareImport } from './share-import';
import { DEFAULT_NS_POLICY } from './config';

const TAKE = 'take-0000000001';
const GRANT = 'grant-0000000001';

function build(
  erase: any = async () => ({ erased: 'yes', grant_id: GRANT, take_ids: [TAKE], gen: 1 }),
) {
  const calls: string[] = [];
  const share = new ShareImport({
    store: {
      request: async (_m: string, route: string) => {
        calls.push(route);
        return route === '/shared/pending'
          ? {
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
                    key: 'must-not-appear',
                    code: '12345678',
                  },
                ],
              },
            }
          : { kind: 'ok', status: 200, body: {} };
      },
    } as any,
    policy: () => DEFAULT_NS_POLICY,
    importEntry: async () => ({ imported: true }),
    erase,
    markers: async () => [
      { account: '7654321', user: 'b@example.com', grant_id: GRANT, take_ids: [TAKE], gen: 1 },
    ],
    connectedProfiles: () => ['work'],
  });
  return { share, calls };
}

const body = (r: any) => JSON.parse(r.content[0].text);

describe('netsuite_session_shared', () => {
  test('list shows metadata only: no key, no code, no take ids of a borrowed lease', async () => {
    const out = await shareTool(build().share, { action: 'list' }, 'work', ['work']);
    expect(body(out)).toEqual({
      profile: 'work',
      offered: [{ take_id: TAKE, account: '1234567', user: 'u@example.com', ready: true }],
      borrowed: [{ account: '7654321', user: 'b@example.com', grant_id: GRANT }],
    });
    expect(out.content[0].text).not.toContain('must-not-appear');
    expect(out.content[0].text).not.toContain('12345678');
  });

  test('return erases and reports', async () => {
    const { share, calls } = build();
    expect(
      body(await shareTool(share, { action: 'return', account: '1234567_sb1' }, 'work', ['work'])),
    ).toEqual({
      account: '1234567_SB1',
      erased: 'yes',
      reported: true,
    });
    expect(calls).toEqual(['/shared/return']);
  });

  test('there is no take action, and return needs a real account', async () => {
    const { share, calls } = build();
    for (const args of [
      { action: 'take', take_id: TAKE },
      { action: 'return' },
      { action: 'return', account: 'x y' },
      {},
    ]) {
      const out = await shareTool(share, args, 'work', ['work']);
      expect(out.isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  test('without a profile nothing is asked', async () => {
    const { share, calls } = build();
    expect((await shareTool(share, { action: 'list' }, null, [])).isError).toBe(true);
    expect(calls).toEqual([]);
  });

  test('an extension that cannot erase answers unknown, never yes', async () => {
    const out = await shareTool(
      build(async () => {
        throw new Error('offline');
      }).share,
      { action: 'return', account: '1234567' },
      'work',
      ['work'],
    );
    expect(body(out)).toMatchObject({ erased: 'unknown', reported: false });
  });

  test('with several profiles connected and none named it refuses, like the other session tools', async () => {
    const { share, calls } = build();
    const out = await shareTool(share, { action: 'list' }, null, ['work', 'agent']);
    expect(out.isError).toBe(true);
    expect(body(out).error).toBe('ProfileRequired');
    expect(calls).toEqual([]);
    expect(body(await shareTool(share, { action: 'list' }, null, ['work'])).profile).toBe('work');
  });
});
