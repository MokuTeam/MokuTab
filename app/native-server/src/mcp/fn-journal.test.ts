import { afterEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { execGit, toYaml } from './fn-registry';
import type { FnDefinition } from './fn-definition';
import {
  MAX_JOURNAL_AGE_MS,
  MAX_JOURNAL_BYTES,
  MAX_JOURNAL_ENTRIES,
  MAX_JS_CODE_BYTES,
  SessionJournal,
  bridgeJournals,
  isNamedKeyOrChordSequence,
  sanitizeUrl,
  sanitizeUrlDetailed,
} from './fn-journal';
import { createToolRouter, resetFnDepsForTest } from './register-tools';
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
  test('MOKUTAB_FN_STATE_DIR is isolated to a temp directory in jest', () => {
    const dir = process.env.MOKUTAB_FN_STATE_DIR || '';
    expect(path.resolve(dir).startsWith(path.resolve(os.tmpdir()))).toBe(true);
  });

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

  test('enforces per-tool and per-action key allowlists and drops unknown keys', () => {
    const journal = new SessionJournal({ now: () => 2000 });

    const click = journal.record({
      tool: 'chrome_click_element',
      args: {
        selector: '#go',
        selectorType: 'css',
        double: true,
        settle: true,
        settleTimeoutMs: 3000,
        tabId: 7,
        extra_secret: 'SHOULD_BE_DROPPED_1',
      },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 7,
    });
    expect(click!.args).toEqual({ selector: '#go', selectorType: 'css', double: true });

    const fill = journal.record({
      tool: 'chrome_fill_or_select',
      args: {
        selector: '#name',
        selectorType: 'css',
        value: 'SECRET_FILL_VAL',
        settle: false,
        extra_secret: 'SHOULD_BE_DROPPED_2',
      },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 7,
    });
    expect(fill!.args).toEqual({ selector: '#name', selectorType: 'css' });

    const compClick = journal.record({
      tool: 'chrome_computer',
      args: {
        action: 'left_click',
        coordinates: { x: 10, y: 20 },
        text: 'SHOULD_BE_DROPPED_3',
        value: 'SHOULD_BE_DROPPED_4',
      },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 7,
    });
    expect(compClick!.args).toEqual({ action: 'left_click', coordinates: { x: 10, y: 20 } });

    const find = journal.record({
      tool: 'chrome_find_elements',
      args: { selector: 'tr', maxResults: 5, unknownKey: 'SHOULD_BE_DROPPED_5', tabId: 7 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 7,
    });
    expect(find!.args).toEqual({ selector: 'tr', maxResults: 5 });

    const search = journal.record({
      tool: 'chrome_search_page',
      args: { query: 'Status', caseSensitive: true, unknownKey: 'SHOULD_BE_DROPPED_6' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 7,
    });
    expect(search!.args).toEqual({ query: 'Status', caseSensitive: true });

    const wait = journal.record({
      tool: 'chrome_snapshot_wait_for',
      args: { role: 'button', text: 'Save', timeoutMs: 5000, extra: 'SHOULD_BE_DROPPED_7' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 7,
    });
    expect(wait!.args).toEqual({ role: 'button', text: 'Save', timeoutMs: 5000 });

    const dialog = journal.record({
      tool: 'chrome_handle_dialog',
      args: { action: 'accept', promptText: 'SHOULD_BE_DROPPED_8', extra: 'SHOULD_BE_DROPPED_9' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 7,
    });
    expect(dialog!.args).toEqual({ action: 'accept' });
    expect(dialog!.paramSlots).toEqual([{ path: ['promptText'], targetHint: 'dialog prompt' }]);

    const serialized = JSON.stringify(journal.entries());
    for (let i = 1; i <= 9; i++) {
      expect(serialized).not.toContain(`SHOULD_BE_DROPPED_${i}`);
    }
    expect(serialized).not.toContain('SECRET_FILL_VAL');
  });

  test('flags snapshot uids on javascript and snapshot tools', () => {
    const journal = new SessionJournal({ now: () => 2500 });
    const entry = journal.record({
      tool: 'chrome_javascript',
      args: {
        code: 'return elements[0].textContent;',
        uids: [12],
        tabId: 7,
        out_file: '/tmp/x.json',
        rawOutput: true,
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

  test('never stores fill, free-text keyboard/computer, dialog, or snapshot fill values', () => {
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
      'LITERAL_COMP_KEY_TEXT_12',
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
    journal.record({
      tool: 'chrome_computer',
      args: { action: 'key', text: secretLiterals[11], tabId: 5 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });

    const serialized = JSON.stringify(journal.entries());
    for (const literal of secretLiterals) {
      expect(serialized).not.toContain(literal);
    }
    expect(journal.entries()).toHaveLength(10);
  });

  test('keeps named keys and chords literal in chrome_keyboard and computer key while parameterizing free text', () => {
    expect(isNamedKeyOrChordSequence('Enter')).toBe(true);
    expect(isNamedKeyOrChordSequence('Tab')).toBe(true);
    expect(isNamedKeyOrChordSequence('Escape')).toBe(true);
    expect(isNamedKeyOrChordSequence('ArrowDown')).toBe(true);
    expect(isNamedKeyOrChordSequence('Ctrl+A')).toBe(true);
    expect(isNamedKeyOrChordSequence('Ctrl+Shift+C')).toBe(true);
    expect(isNamedKeyOrChordSequence('Backspace Enter')).toBe(true);
    expect(isNamedKeyOrChordSequence('Ctrl+A,Backspace')).toBe(true);
    expect(isNamedKeyOrChordSequence('Ctrl+A, Backspace')).toBe(true);
    expect(isNamedKeyOrChordSequence('Enter,Tab')).toBe(true);
    expect(isNamedKeyOrChordSequence(',')).toBe(false);
    expect(isNamedKeyOrChordSequence('Ctrl+A,secret')).toBe(false);
    expect(isNamedKeyOrChordSequence('Shift+A')).toBe(false);
    expect(isNamedKeyOrChordSequence('Hello World')).toBe(false);

    const journal = new SessionJournal({ now: () => 3500 });
    const kbdNamed = journal.record({
      tool: 'chrome_keyboard',
      args: { keys: 'Ctrl+A,Backspace', selector: '#box', delay: 25 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    expect(kbdNamed!.args).toEqual({ selector: '#box', delay: 25, keys: 'Ctrl+A,Backspace' });
    expect(kbdNamed!.paramSlots).toEqual([]);

    const compNamed = journal.record({
      tool: 'chrome_computer',
      args: { action: 'key', text: 'Enter', repeat: 2 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    expect(compNamed!.args).toEqual({ action: 'key', repeat: 2, text: 'Enter' });
    expect(compNamed!.paramSlots).toEqual([]);

    const kbdFree = journal.record({
      tool: 'chrome_keyboard',
      args: { keys: 'Hello Secret', selector: '#box' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 5,
    });
    expect(kbdFree!.args).toEqual({ selector: '#box' });
    expect(kbdFree!.paramSlots).toEqual([{ path: ['keys'], targetHint: '#box' }]);
    expect(JSON.stringify(kbdFree)).not.toContain('Hello Secret');
  });

  test('matches URL secret keys on word boundaries, keeps ordinary words, and records redacted_keys', () => {
    const rawUrl =
      'https://user:pass99@example.com/cb?id=42&assignee=alice&design=v2&author=bob&postcode=90210&keyword=test' +
      '&token=secretv1&apiKey=secretv2&client_secret=secretv3&password=secretv4&passcode=secretv5&auth=secretv6&code=secretv7&sig=secretv8&session_id=secretv9&otp=secretv10' +
      '&pwd=secretv11&credential=secretv12&jwt=secretv13&bearer=secretv14&sid=secretv15&csrf=secretv16&ticket=secretv17#state=ok&access_token=secretv18';
    const detailed = sanitizeUrlDetailed(rawUrl);

    expect(detailed.url).not.toContain('user');
    expect(detailed.url).not.toContain('pass99');
    for (let i = 1; i <= 18; i++) {
      expect(detailed.url).not.toContain(`secretv${i}`);
    }
    expect(detailed.url).toContain('assignee=alice');
    expect(detailed.url).toContain('design=v2');
    expect(detailed.url).toContain('author=bob');
    expect(detailed.url).toContain('postcode=90210');
    expect(detailed.url).toContain('keyword=test');
    expect(detailed.url).toContain('state=ok');
    expect(detailed.redactedKeys).toEqual([
      'token',
      'apiKey',
      'client_secret',
      'password',
      'passcode',
      'auth',
      'code',
      'sig',
      'session_id',
      'otp',
      'pwd',
      'credential',
      'jwt',
      'bearer',
      'sid',
      'csrf',
      'ticket',
      'access_token',
    ]);
    expect(sanitizeUrl('https://example.com/list?assignee=1234567&keyword=invoice')).toBe(
      'https://example.com/list?assignee=1234567&keyword=invoice',
    );

    const secretProbes = [
      'apikey',
      'APIKEY',
      'accesstoken',
      'authtoken',
      'secretkey',
      'clientsecret',
      'Authorization',
      'X-Amz-Signature',
      'X-Goog-Signature',
      'signature',
      'sessionid',
      'jsessionid',
      'PHPSESSID',
      'sessid',
      'newpassword',
      'token2',
      'key1',
      'tokens',
      'xsrf',
    ];
    for (const key of secretProbes) {
      const res = sanitizeUrlDetailed(`https://example.com/cb?${key}=PROBE_SECRET_VAL`);
      expect(res.url).toBe(`https://example.com/cb?${key}=`);
      expect(res.redactedKeys).toEqual([key]);
    }

    const safeProbes = [
      'assignee',
      'design',
      'author',
      'postcode',
      'keyword',
      'monkey',
      'passenger',
    ];
    for (const key of safeProbes) {
      const res = sanitizeUrlDetailed(`https://example.com/cb?${key}=safe_val`);
      expect(res.url).toBe(`https://example.com/cb?${key}=safe_val`);
      expect(res.redactedKeys).toEqual([]);
    }

    const journal = new SessionJournal({ now: () => 4000 });
    const entry = journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/login?token=secretval99&acct=1234567' },
      result: okResult({ url: 'https://example.com/home?sid=sessval88&acct=1234567' }),
      profile: 'work',
      tabId: 1,
    });
    const text = JSON.stringify(entry);
    expect(text).not.toContain('secretval99');
    expect(text).not.toContain('sessval88');
    expect(entry!.args.url).toBe('https://example.com/login?token=&acct=1234567');
    expect(entry!.url).toBe('https://example.com/home?sid=&acct=1234567');
    expect(entry!.redacted_keys).toEqual(['token', 'sid']);
  });

  test('marks non-http navigations as nonHttpNavigate and never stores the URL', () => {
    const journal = new SessionJournal({ now: () => 4500 });
    for (const url of [
      'about:blank',
      'file:///tmp/secret-doc.txt',
      'data:text/plain,TOP_SECRET_DATA',
    ]) {
      const entry = journal.record({
        tool: 'chrome_navigate',
        args: { url },
        result: okResult({ url }),
        profile: 'work',
        tabId: 1,
      });
      expect(entry!.nonHttpNavigate).toBe(true);
      expect(entry!.args.url).toBeUndefined();
      expect(entry!.url).toBeUndefined();
    }
    const serialized = JSON.stringify(journal.entries());
    expect(serialized).not.toContain('secret-doc');
    expect(serialized).not.toContain('TOP_SECRET_DATA');
    expect(serialized).not.toContain('about:blank');
  });

  test('never records calls carrying vault references including nested fill_form elements', () => {
    const journal = new SessionJournal({ now: () => 5000 });
    expect(
      journal.record({
        tool: 'chrome_fill_or_select',
        args: { selector: '#pw', value: '{vault.password}', tabId: 3 },
        result: okResult({ ok: true }),
        profile: 'work',
        tabId: 3,
      }),
    ).toBeNull();
    expect(
      journal.record({
        tool: 'chrome_computer',
        args: {
          action: 'fill_form',
          elements: [
            { ref: 'ref_user', value: 'user@example.com' },
            { ref: 'ref_pw', value: '{vault.password}' },
          ],
          tabId: 3,
        },
        result: okResult({ ok: true }),
        profile: 'work',
        tabId: 3,
      }),
    ).toBeNull();
    expect(journal.entries()).toHaveLength(0);
  });

  test('enforces entry count cap, byte cap, 4h age cap (in entries and record), and 64 KB js cap', () => {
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

    // Age pruning inside record(): stale entry is dropped as soon as a new one arrives.
    const pruneOnRecord = new SessionJournal({ now: () => now });
    pruneOnRecord.record({
      tool: 'chrome_click_element',
      args: { selector: '#stale' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 1,
    });
    now += MAX_JOURNAL_AGE_MS + 1;
    pruneOnRecord.record({
      tool: 'chrome_click_element',
      args: { selector: '#fresh' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 1,
    });
    expect(pruneOnRecord.size).toBe(1);
    expect(pruneOnRecord.entries()[0].args).toEqual({ selector: '#fresh' });

    // Age pruning inside entries() when idle.
    now += MAX_JOURNAL_AGE_MS + 1;
    expect(pruneOnRecord.entries()).toEqual([]);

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

  test('ignores prototype keys on computer action and swallows journal errors in router', async () => {
    const journal = new SessionJournal({ now: () => 6000 });
    for (const badAction of ['constructor', '__proto__', 'toString']) {
      const entry = journal.record({
        tool: 'chrome_computer',
        args: { action: badAction, extra: 'SHOULD_DROP' },
        result: okResult({ ok: true }),
        profile: 'work',
        tabId: 2,
      });
      expect(entry!.args).toEqual({ action: badAction });
      expect(JSON.stringify(entry)).not.toContain('SHOULD_DROP');
    }

    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    jest.spyOn(profileRegistry, 'sendRequest').mockResolvedValue({
      status: 'success',
      data: okResult({ ok: true, tabId: 3 }),
    });
    jest.spyOn(SessionJournal.prototype, 'record').mockImplementation(() => {
      throw new Error('journal boom');
    });

    const router = createToolRouter();
    const res = await router.handleToolCall('chrome_click_element', { selector: '#ok', tabId: 3 });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse((res.content[0] as any).text)).toEqual({ ok: true, tabId: 3 });
    router.close();
  });

  test('focused paste chrome_fn_run keeps the pasted value out of the reply', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-journal-focus-'));
    const prevFnDir = process.env.MOKUTAB_FN_DIR;
    const prevStateDir = process.env.MOKUTAB_FN_STATE_DIR;
    const registryDir = path.join(tmpDir, 'functions');
    const stateDir = path.join(tmpDir, 'state');
    process.env.MOKUTAB_FN_DIR = registryDir;
    process.env.MOKUTAB_FN_STATE_DIR = stateDir;
    resetFnDepsForTest();

    const router = createToolRouter();
    try {
      const def: FnDefinition = {
        name: 'example.login.otp',
        description: 'Paste one-time code',
        kind: 'read',
        target: { url: 'https://example.com/otp', focus: true },
        steps: [
          { id: 'otp', type: 'paste', selector: '#otp' },
          { id: 'done', type: 'finish', value: { len: '{prev.otp.length}' } },
        ],
      };
      const file = path.join(registryDir, 'example', 'login.otp.yaml');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, toYaml({ ...def, version: 1 }));
      await execGit(['init', '-q'], registryDir);
      await execGit(['add', '.'], registryDir);
      await execGit(
        [
          '-c',
          'user.name=Person',
          '-c',
          'user.email=user@example.com',
          'commit',
          '-q',
          '-m',
          'add',
        ],
        registryDir,
      );

      jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
      jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
      jest
        .spyOn(profileRegistry, 'sendRequest')
        .mockImplementation(async (_profile, payload: any, type) => {
          if (type === NativeMessageType.AGENT_TAB_OPEN) {
            return {
              status: 'success',
              data: { tabId: 91, windowId: 12, focused: payload?.focused === true },
            };
          }
          if (type === NativeMessageType.AGENT_TAB_INFO) {
            return {
              status: 'success',
              data: { exists: true, tabId: 91, url: 'https://example.com/otp', status: 'complete' },
            };
          }
          if (type === NativeMessageType.AGENT_TAB_PASTE) {
            return { status: 'success', data: { length: 6, value: '731942' } };
          }
          if (type === NativeMessageType.AGENT_TAB_CLOSE) {
            return { status: 'success', data: { gone: true } };
          }
          return { status: 'error', error: `unexpected ${type}` };
        });

      const res = await router.handleToolCall('chrome_fn_run', { name: 'example.login.otp' });
      expect(res.isError).toBeFalsy();
      const text = (res.content[0] as any).text as string;
      expect(text).not.toContain('731942');
      expect(JSON.parse(text).result).toEqual({ len: 6 });

      const draftList = JSON.parse(
        ((await router.handleToolCall('chrome_fn_draft', { list: true })).content[0] as any).text,
      );
      expect(draftList.count).toBe(0);
    } finally {
      router.close();
      resetFnDepsForTest();
      if (prevFnDir === undefined) delete process.env.MOKUTAB_FN_DIR;
      else process.env.MOKUTAB_FN_DIR = prevFnDir;
      if (prevStateDir === undefined) delete process.env.MOKUTAB_FN_STATE_DIR;
      else process.env.MOKUTAB_FN_STATE_DIR = prevStateDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
