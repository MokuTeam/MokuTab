import { afterEach, describe, expect, jest, test } from '@jest/globals';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import {
  MAX_JOURNAL_AGE_MS,
  MAX_JOURNAL_BYTES,
  MAX_JOURNAL_ENTRIES,
  MAX_JS_CODE_BYTES,
  SessionJournal,
  bridgeJournals,
  sanitizeUrl,
} from './fn-journal';
import { createToolRouter } from './register-tools';
import { profileRegistry } from '../server/profile-registry';

function okResult(payload: unknown): CallToolResult {
  return {
    content: [
      { type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) },
    ],
    isError: false,
  };
}

function errResult(message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

describe('SessionJournal', () => {
  test('records only successful calls for journalable tools', () => {
    const journal = new SessionJournal({ now: () => 1000 });

    expect(
      journal.record({
        tool: 'chrome_navigate',
        args: { url: 'https://example.com/' },
        result: errResult('Error: net failed'),
        profile: 'work',
        tabId: 10,
      }),
    ).toBeNull();

    expect(
      journal.record({
        tool: 'chrome_navigate',
        args: { url: 'https://example.com/' },
        result: undefined,
        profile: 'work',
        tabId: 10,
      }),
    ).toBeNull();

    expect(
      journal.record({
        tool: 'chrome_javascript',
        args: { code: 'return 1;' },
        result: okResult({ success: false, error: { message: 'boom' } }),
        profile: 'work',
        tabId: 10,
      }),
    ).toBeNull();

    // Job polling calls without code are skipped.
    expect(
      journal.record({
        tool: 'chrome_javascript',
        args: { job_id: 'J123', wait_ms: 1000 },
        result: okResult({ success: true, state: 'done', result: 'ok' }),
        profile: 'work',
        tabId: 10,
      }),
    ).toBeNull();

    // Non-journalable tools are skipped.
    for (const ignored of ['get_windows_and_tabs', 'chrome_screenshot', 'chrome_fn_list']) {
      expect(
        journal.record({
          tool: ignored,
          args: {},
          result: okResult({ ok: true }),
          profile: 'work',
          tabId: 10,
        }),
      ).toBeNull();
    }

    const nav = journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/start', tabId: 10, lease: 'L1', background: true },
      result: okResult({ url: 'https://example.com/start', title: 'Start' }),
      profile: 'work',
      tabId: 10,
    });
    expect(nav).not.toBeNull();
    expect(nav!.seq).toBe(1);
    expect(nav!.args).toEqual({ url: 'https://example.com/start' });
    expect(nav!.url).toBe('https://example.com/start');

    const js = journal.record({
      tool: 'chrome_javascript',
      args: {
        code: 'return document.title;',
        tabId: 10,
        out_file: '/tmp/out.json',
        rawOutput: true,
      },
      result: okResult({ success: true, result: '"Start"', url: 'https://example.com/start' }),
      profile: 'work',
      tabId: 10,
    });
    expect(js!.seq).toBe(2);
    expect(js!.args).toEqual({ code: 'return document.title;' });

    expect(journal.entries()).toHaveLength(2);
  });

  test('strips routing args and flags snapshot uids', () => {
    const journal = new SessionJournal({ now: () => 2000 });
    const entry = journal.record({
      tool: 'chrome_javascript',
      args: {
        code: 'return elements[0].textContent;',
        uids: [12],
        tabId: 7,
        windowId: 2,
        lease: 'L123',
        profile: 'work',
        out_file: '/tmp/x.json',
        auto_file: false,
      },
      result: okResult({ success: true, result: '"hello"' }),
      profile: 'work',
      tabId: 7,
    });
    expect(entry!.hadUids).toBe(true);
    expect(entry!.args).toEqual({ code: 'return elements[0].textContent;' });

    const snap = journal.record({
      tool: 'chrome_snapshot_click',
      args: { uid: 42, double: true, tabId: 7, includeSnapshot: true },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 7,
    });
    expect(snap!.nonReplayable).toBe(true);
    expect(snap!.args).toEqual({ uid: 42, double: true });
  });

  test('never stores fill, keyboard, computer, dialog, or snapshot fill values', () => {
    const journal = new SessionJournal({ now: () => 3000 });
    const secretLiterals = [
      'LITERAL_FILL_SECRET_01',
      'LITERAL_KBD_SECRET_02',
      'LITERAL_TYPE_SECRET_03',
      'LITERAL_COMP_FILL_SECRET_04',
      'LITERAL_FORM_A_SECRET_05',
      'LITERAL_FORM_B_SECRET_06',
      'LITERAL_PROMPT_SECRET_07',
      'LITERAL_SNAP_FILL_SECRET_08',
      'LITERAL_SNAP_FORM_SECRET_09',
      'LITERAL_ACT_FILL_SECRET_10',
      'LITERAL_ACT_KEY_SECRET_11',
    ];

    journal.record({
      tool: 'chrome_fill_or_select',
      args: { selector: '#email', value: secretLiterals[0], tabId: 5 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    journal.record({
      tool: 'chrome_keyboard',
      args: { selector: '#note', keys: secretLiterals[1], tabId: 5 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    journal.record({
      tool: 'chrome_computer',
      args: { action: 'type', ref: 'ref_1', text: secretLiterals[2], tabId: 5 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    journal.record({
      tool: 'chrome_computer',
      args: { action: 'fill', selector: '#amount', value: secretLiterals[3], tabId: 5 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    journal.record({
      tool: 'chrome_computer',
      args: {
        action: 'fill_form',
        elements: [
          { ref: 'ref_a', value: secretLiterals[4] },
          { ref: 'ref_b', value: secretLiterals[5] },
        ],
        tabId: 5,
      },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    journal.record({
      tool: 'chrome_handle_dialog',
      args: { action: 'accept', promptText: secretLiterals[6], tabId: 5 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    journal.record({
      tool: 'chrome_snapshot_fill',
      args: { uid: 9, value: secretLiterals[7], tabId: 5 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    journal.record({
      tool: 'chrome_snapshot_fill_form',
      args: { fields: [{ uid: 10, value: secretLiterals[8] }], tabId: 5 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    journal.record({
      tool: 'chrome_act',
      args: {
        actions: [
          { action: 'fill', uid: 11, value: secretLiterals[9] },
          { action: 'press_key', key: secretLiterals[10] },
        ],
        tabId: 5,
      },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });

    const serialized = JSON.stringify(journal.entries());
    for (const literal of secretLiterals) {
      expect(serialized).not.toContain(literal);
    }
    expect(journal.entries()).toHaveLength(9);
  });

  test('drops secret query values from navigate and result URLs while keeping keys', () => {
    const rawUrl =
      'https://user:pass99@example.com/cb?id=42&token=v1&apiKey=v2&client_secret=v3&password=v4&passcode=v5&auth=v6&code=v7&sig=v8&session_id=v9&otp=v10&view=summary#state=ok&access_token=v11';
    const cleaned = sanitizeUrl(rawUrl);

    expect(cleaned).not.toContain('user');
    expect(cleaned).not.toContain('pass99');
    for (let i = 1; i <= 11; i++) {
      expect(cleaned).not.toContain(`v${i}`);
    }
    expect(cleaned).toContain('https://example.com/cb');
    expect(cleaned).toContain('id=42');
    expect(cleaned).toContain('view=summary');
    expect(cleaned).toContain('token=');
    expect(cleaned).toContain('apiKey=');
    expect(cleaned).toContain('client_secret=');
    expect(cleaned).toContain('password=');
    expect(cleaned).toContain('passcode=');
    expect(cleaned).toContain('auth=');
    expect(cleaned).toContain('code=');
    expect(cleaned).toContain('sig=');
    expect(cleaned).toContain('session_id=');
    expect(cleaned).toContain('otp=');
    expect(cleaned).toContain('access_token=');
    expect(cleaned).toContain('state=ok');

    const journal = new SessionJournal({ now: () => 4000 });
    const entry = journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/login?token=secretval99&acct=1234567' },
      result: okResult({ url: 'https://example.com/home?session=sessval88&acct=1234567' }),
      profile: 'work',
      tabId: 1,
    });
    const text = JSON.stringify(entry);
    expect(text).not.toContain('secretval99');
    expect(text).not.toContain('sessval88');
    expect(entry!.args.url).toBe('https://example.com/login?token=&acct=1234567');
    expect(entry!.url).toBe('https://example.com/home?session=&acct=1234567');
  });

  test('never records calls carrying vault references', () => {
    const journal = new SessionJournal({ now: () => 5000 });
    const entry = journal.record({
      tool: 'chrome_fill_or_select',
      args: { selector: '#pw', value: '{vault.password}', tabId: 3 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 3,
    });
    expect(entry).toBeNull();
    expect(journal.entries()).toHaveLength(0);
  });

  test('enforces entry count cap, byte cap, 4h age cap, and 64 KB js cap', () => {
    let now = 1_000_000;
    const countJournal = new SessionJournal({ now: () => now });
    for (let i = 0; i < MAX_JOURNAL_ENTRIES + 25; i++) {
      countJournal.record({
        tool: 'chrome_click_element',
        args: { selector: `#btn-${i}` },
        result: okResult({ ok: true }),
        profile: 'work',
        tabId: 1,
      });
    }
    const afterCount = countJournal.entries();
    expect(afterCount).toHaveLength(MAX_JOURNAL_ENTRIES);
    expect(afterCount[0].seq).toBe(26);
    expect(afterCount[afterCount.length - 1].seq).toBe(MAX_JOURNAL_ENTRIES + 25);

    const byteJournal = new SessionJournal({ maxEntries: 500, maxBytes: 1024, now: () => now });
    for (let i = 0; i < 20; i++) {
      byteJournal.record({
        tool: 'chrome_javascript',
        args: { code: `// ${'a'.repeat(180)}\nreturn ${i};` },
        result: okResult({ success: true, result: String(i) }),
        profile: 'work',
        tabId: 1,
      });
    }
    expect(byteJournal.bytes).toBeLessThanOrEqual(1024);
    expect(byteJournal.entries().length).toBeGreaterThan(0);
    expect(byteJournal.entries().length).toBeLessThan(20);

    const ageJournal = new SessionJournal({ now: () => now });
    ageJournal.record({
      tool: 'chrome_click_element',
      args: { selector: '#old' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 1,
    });
    now += MAX_JOURNAL_AGE_MS + 1;
    expect(ageJournal.entries()).toEqual([]);

    const jsJournal = new SessionJournal({ now: () => now });
    const huge = 'x'.repeat(MAX_JS_CODE_BYTES + 500);
    const bigEntry = jsJournal.record({
      tool: 'chrome_javascript',
      args: { code: huge },
      result: okResult({ success: true, result: '1' }),
      profile: 'work',
      tabId: 1,
    });
    expect(bigEntry!.truncated).toBe(true);
    expect(Buffer.byteLength(String(bigEntry!.args.code), 'utf8')).toBeLessThanOrEqual(
      MAX_JS_CODE_BYTES,
    );
    expect(MAX_JOURNAL_BYTES).toBe(2 * 1024 * 1024);
  });
});

describe('router journal integration', () => {
  afterEach(() => {
    bridgeJournals.clear();
    jest.restoreAllMocks();
  });

  test('isolates journals per session, drops on close, and excludes fn-runner calls', async () => {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile, payload: any, type) => {
        if (type === NativeMessageType.AGENT_TAB_OPEN) {
          return { status: 'success', data: { tabId: 88, windowId: 2 } };
        }
        if (type === NativeMessageType.AGENT_TAB_INFO) {
          return {
            status: 'success',
            data: { exists: true, tabId: 88, url: 'https://example.com/page', status: 'complete' },
          };
        }
        if (type === NativeMessageType.AGENT_TAB_CLOSE) {
          return { status: 'success', data: { gone: true } };
        }
        if (payload?.name === 'chrome_navigate') {
          return {
            status: 'success',
            data: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ url: payload.args.url, title: 'Example', tabId: 7 }),
                },
              ],
              isError: false,
            },
          };
        }
        if (payload?.name === 'chrome_javascript') {
          return {
            status: 'success',
            data: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    success: true,
                    result: JSON.stringify({
                      __mokutab_fn: true,
                      url: 'https://example.com/page',
                      value: 42,
                    }),
                  }),
                },
              ],
              isError: false,
            },
          };
        }
        return {
          status: 'success',
          data: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], isError: false },
        };
      });

    const routerA = createToolRouter();
    const routerB = createToolRouter();

    await routerA.handleToolCall('chrome_navigate', { url: 'https://example.com/a', tabId: 7 });
    await routerA.handleToolCall('chrome_click_element', { selector: '#go', tabId: 7 });
    await routerB.handleToolCall('chrome_navigate', { url: 'https://example.com/b', tabId: 9 });

    // Running an inline function via chrome_fn_run must NOT pollute routerA's journal.
    const fnRes = await routerA.handleToolCall('chrome_fn_run', {
      definition: {
        name: 'example.test.read',
        description: 'Read value',
        kind: 'read',
        target: { url: 'https://example.com/page', host: 'example.com' },
        steps: [
          { id: 's1', type: 'js', code: 'return 42;' },
          { id: 's2', type: 'finish', value: '{prev.s1}' },
        ],
      },
    });
    expect(fnRes.isError).toBeFalsy();

    const listA = JSON.parse(
      ((await routerA.handleToolCall('chrome_fn_draft', { list: true })).content[0] as any).text,
    );
    const listB = JSON.parse(
      ((await routerB.handleToolCall('chrome_fn_draft', { list: true })).content[0] as any).text,
    );

    expect(listA.count).toBe(2);
    expect(listA.entries.map((e: any) => e.tool)).toEqual([
      'chrome_navigate',
      'chrome_click_element',
    ]);
    expect(listB.count).toBe(1);
    expect(listB.entries[0].url).toBe('https://example.com/b');

    routerA.close();
    const afterCloseA = JSON.parse(
      ((await routerA.handleToolCall('chrome_fn_draft', { list: true })).content[0] as any).text,
    );
    expect(afterCloseA.count).toBe(0);

    const stillB = JSON.parse(
      ((await routerB.handleToolCall('chrome_fn_draft', { list: true })).content[0] as any).text,
    );
    expect(stillB.count).toBe(1);
    routerB.close();
  });
});
