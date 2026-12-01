import { afterEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { renderTemplate, renderValue, validateDefinition } from './fn-definition';
import { FnRegistry, parseYaml } from './fn-registry';
import { FnRunsLog } from './fn-runs-log';
import { FN_DRAFT_TOOL, FN_SAVE_TOOL, handleFnToolCall, type FnDeps } from './browser-functions';
import {
  LARGE_INLINE_DRAFT_BYTES,
  MAX_INLINE_DRAFT_YAML_BYTES,
  buildFunctionDraft,
  handleDraft,
  hasJsLiteralValueAssignment,
} from './fn-draft';
import { SessionJournal, bridgeJournals } from './fn-journal';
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

function makeDeps(dir: string): FnDeps {
  return {
    registry: new FnRegistry(path.join(dir, 'registry')),
    log: new FnRunsLog(path.join(dir, 'state')),
    driverFor: () => {
      throw new Error('no driver in draft test');
    },
    connectedProfiles: () => ['work'],
    activeProfile: () => 'work',
    now: () => Date.now(),
  };
}

describe('buildFunctionDraft & handleDraft', () => {
  const dirs: string[] = [];

  afterEach(() => {
    bridgeJournals.clear();
    jest.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pure read flow produces a valid definition with zero warnings and round-trips through chrome_fn_save', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-draft-'));
    dirs.push(tmpDir);

    const journal = new SessionJournal({ now: () => 10_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/list?acct=1234567&assignee=alice', tabId: 11 },
      result: okResult({ url: 'https://example.com/list?acct=1234567&assignee=alice' }),
      profile: 'work',
      tabId: 11,
    });
    journal.record({
      tool: 'chrome_snapshot_wait_for',
      args: { role: 'table', text: 'Rows', tabId: 11 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 11,
    });
    journal.record({
      tool: 'chrome_find_elements',
      args: { selector: 'table tr', maxResults: 20, tabId: 11 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 11,
    });
    journal.record({
      tool: 'chrome_javascript',
      args: { code: 'return document.querySelectorAll("table tr").length;', tabId: 11 },
      result: okResult({ success: true, result: '5' }),
      profile: 'work',
      tabId: 11,
    });

    const draft = buildFunctionDraft(journal.entries(), { name: 'example.list.count' });
    expect(draft.warnings).toEqual([]);
    expect(validateDefinition(draft.definition)).toEqual([]);
    expect(draft.definition.target).toEqual({
      url: 'https://example.com/list?acct=1234567&assignee=alice',
      host: 'example.com',
      profile: 'work',
    });

    const outFile = path.join(tmpDir, 'draft.yaml');
    const deps = makeDeps(tmpDir);
    const outRes = await handleFnToolCall(
      FN_DRAFT_TOOL,
      { name: 'example.list.count', out_file: outFile },
      { callProfile: null, sessionProfile: 'work', journal },
      deps,
    );
    expect(outRes.isError).toBeFalsy();
    const outBody = JSON.parse((outRes.content[0] as any).text);
    expect(outBody.saved_to).toBe(outFile);
    expect(outBody.warnings).toEqual([]);
    expect(parseYaml(fs.readFileSync(outFile, 'utf8'))).toEqual(draft.definition);

    const saveRes = await handleFnToolCall(
      FN_SAVE_TOOL,
      { name: 'example.list.count', source_path: outFile, changelog: 'initial draft' },
      { callProfile: null, sessionProfile: 'work', journal },
      deps,
    );
    expect(saveRes.isError).toBeFalsy();
    const saveBody = JSON.parse((saveRes.content[0] as any).text);
    expect(saveBody.saved).toBe('example.list.count');
    expect(saveBody.version).toBe(1);
  });

  test('translates navigate + wait + fill + click + js, warns on interactive read and redacted keys', () => {
    const journal = new SessionJournal({ now: () => 15_000 });
    const secretTyped = 'user@example.com';

    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/search?token=secret123&acct=1234567', tabId: 11 },
      result: okResult({ url: 'https://example.com/search?token=secret123&acct=1234567' }),
      profile: 'work',
      tabId: 11,
    });
    journal.record({
      tool: 'chrome_snapshot_wait_for',
      args: { role: 'textbox', text: 'Email', tabId: 11 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 11,
    });
    journal.record({
      tool: 'chrome_fill_or_select',
      args: { selector: '#email', value: secretTyped, tabId: 11 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 11,
    });
    journal.record({
      tool: 'chrome_click_element',
      args: { selector: 'button[type="submit"]', tabId: 11 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 11,
    });
    journal.record({
      tool: 'chrome_javascript',
      args: { code: 'return document.querySelector(".result")?.textContent ?? null;', tabId: 11 },
      result: okResult({ success: true, result: '"found"' }),
      profile: 'work',
      tabId: 11,
    });

    const draft = buildFunctionDraft(journal.entries(), { name: 'example.search.run' });
    expect(validateDefinition(draft.definition)).toEqual([]);
    expect(draft.warnings).toEqual([
      'target.url: query value for token removed; make it a param',
      'this flow clicks or types; if it changes data, use kind write and mark the commit step',
    ]);

    expect(draft.definition.steps).toEqual([
      {
        id: 's1',
        type: 'tool',
        tool: 'chrome_snapshot_wait_for',
        args: { role: 'textbox', text: 'Email' },
      },
      {
        id: 's2',
        type: 'tool',
        tool: 'chrome_fill_or_select',
        args: { selector: '#email', value: '{fill_1}' },
      },
      {
        id: 's3',
        type: 'tool',
        tool: 'chrome_click_element',
        args: { selector: 'button[type="submit"]' },
      },
      {
        id: 's4',
        type: 'js',
        code: 'return document.querySelector(".result")?.textContent ?? null;',
      },
      { id: 's5', type: 'finish', value: '{prev.s4}' },
    ]);

    expect(draft.params).toEqual([
      {
        name: 'fill_1',
        type: 'string',
        description: 'Value for chrome_fill_or_select (#email)',
        step: 's2',
      },
    ]);

    const combinedText = JSON.stringify(draft) + draft.yaml;
    expect(combinedText).not.toContain(secretTyped);
    expect(combinedText).not.toContain('secret123');
  });

  test('warns on redacted query keys in subsequent navigate steps', () => {
    const journal = new SessionJournal({ now: () => 18_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/start' },
      result: okResult({ url: 'https://example.com/start' }),
      profile: 'work',
      tabId: 2,
    });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/next?ticket=t999&csrf=c888' },
      result: okResult({ url: 'https://example.com/next?ticket=t999&csrf=c888' }),
      profile: 'work',
      tabId: 2,
    });

    const draft = buildFunctionDraft(journal.entries());
    expect(draft.warnings).toEqual([
      'step s1: query value for ticket removed; make it a param',
      'step s1: query value for csrf removed; make it a param',
    ]);
    expect(JSON.stringify(draft)).not.toContain('t999');
    expect(JSON.stringify(draft)).not.toContain('c888');
  });

  test('supports from_seq, to_seq, tab_id filters and list mode', () => {
    const journal = new SessionJournal({ now: () => 20_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/one' },
      result: okResult({ url: 'https://example.com/one' }),
      profile: 'work',
      tabId: 1,
    });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/other' },
      result: okResult({ url: 'https://example.com/other' }),
      profile: 'work',
      tabId: 2,
    });
    journal.record({
      tool: 'chrome_keyboard',
      args: { selector: '#q', keys: 'HIDDEN_KBD_VAL' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 1,
    });
    journal.record({
      tool: 'chrome_javascript',
      args: { code: 'return 99;' },
      result: okResult({ success: true, result: '99' }),
      profile: 'work',
      tabId: 1,
    });
    journal.record({
      tool: 'chrome_click_element',
      args: { selector: '#after' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 1,
    });

    const listRes = handleDraft({ list: true, tab_id: 1 }, { journal });
    expect(listRes.isError).toBeFalsy();
    const listBody = JSON.parse((listRes.content[0] as any).text);
    expect(listBody.count).toBe(4);
    expect(listBody.entries.map((e: any) => e.seq)).toEqual([1, 3, 4, 5]);
    expect(JSON.stringify(listBody)).not.toContain('HIDDEN_KBD_VAL');

    const rangedRes = handleDraft({ from_seq: 1, to_seq: 4, tab_id: 1 }, { journal });
    expect(rangedRes.isError).toBeFalsy();
    const rangedBody = JSON.parse((rangedRes.content[0] as any).text);
    expect(rangedBody.definition.steps.map((s: any) => s.type)).toEqual(['tool', 'js', 'finish']);
    expect(rangedBody.definition.steps[0].args.keys).toBe('{fill_1}');
    expect(JSON.stringify(rangedBody)).not.toContain('HIDDEN_KBD_VAL');
  });

  test('warns when calls span multiple tabs or include unknown tabId next to real ones', () => {
    const journal = new SessionJournal({ now: () => 22_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/a' },
      result: okResult({ url: 'https://example.com/a' }),
      profile: 'work',
      tabId: 7,
    });
    journal.record({
      tool: 'chrome_javascript',
      args: { code: 'return 1;' },
      result: okResult({ success: true, result: '1' }),
      profile: 'work',
      tabId: 9,
    });

    const multi = buildFunctionDraft(journal.entries());
    expect(multi.warnings).toContain('calls span tabs (7, 9); pass tab_id');

    const journalWithNull = new SessionJournal({ now: () => 23_000 });
    journalWithNull.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/a' },
      result: okResult({ url: 'https://example.com/a' }),
      profile: 'work',
      tabId: 7,
    });
    journalWithNull.record({
      tool: 'chrome_javascript',
      args: { code: 'return 1;' },
      result: okResult({ success: true, result: '1' }),
      profile: 'work',
      tabId: null,
    });

    const withNull = buildFunctionDraft(journalWithNull.entries());
    expect(withNull.warnings).toContain('calls span tabs (7, unknown); pass tab_id');
  });

  test('uses landed URL host for target.host, warns on redirect, and warns when range has no navigate', () => {
    const redirected = new SessionJournal({ now: () => 25_000 });
    redirected.record({
      tool: 'chrome_navigate',
      args: { url: 'https://requested.example.com/start' },
      result: okResult({ url: 'https://landed.example.com/login' }),
      profile: 'work',
      tabId: 1,
    });
    redirected.record({
      tool: 'chrome_javascript',
      args: { code: 'return 1;' },
      result: okResult({ success: true, result: '1' }),
      profile: 'work',
      tabId: 1,
    });

    const redirectDraft = buildFunctionDraft(redirected.entries());
    expect(redirectDraft.definition.target.host).toBe('landed.example.com');
    expect(redirectDraft.warnings).toContain(
      'target.host set to landed host "landed.example.com" (requested "requested.example.com"); verify redirect before saving',
    );

    const noNav = new SessionJournal({ now: () => 26_000 });
    noNav.record({
      tool: 'chrome_javascript',
      args: { code: 'return document.title;' },
      result: okResult({ success: true, result: '"Home"', url: 'https://example.com/home' }),
      profile: 'work',
      tabId: 1,
    });
    const noNavDraft = buildFunctionDraft(noNav.entries());
    expect(noNavDraft.definition.target.url).toBe('https://example.com/home');
    expect(noNavDraft.definition.target.host).toBe('example.com');
    expect(noNavDraft.warnings).toContain(
      'no navigate call in this range; target.url is the URL after the first call and may be the wrong start page',
    );
  });

  test('warns on ref, startRef, frameId, and coordinates, and keeps named keyboard keys literal', () => {
    const journal = new SessionJournal({ now: () => 28_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/form' },
      result: okResult({ url: 'https://example.com/form' }),
      profile: 'work',
      tabId: 3,
    });
    journal.record({
      tool: 'chrome_click_element',
      args: { ref: 'ref_9', frameId: 4, coordinates: { x: 10, y: 20 } },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 3,
    });
    journal.record({
      tool: 'chrome_computer',
      args: {
        action: 'left_click_drag',
        startRef: 'ref_a',
        startCoordinates: { x: 1, y: 2 },
        ref: 'ref_b',
        coordinates: { x: 3, y: 4 },
      },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 3,
    });
    journal.record({
      tool: 'chrome_keyboard',
      args: { keys: 'Ctrl+A Enter', selector: '#box' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 3,
    });

    const draft = buildFunctionDraft(journal.entries());
    expect(validateDefinition(draft.definition)).toEqual([]);
    expect(draft.params).toEqual([]);
    expect(draft.definition.steps[2]).toEqual({
      id: 's3',
      type: 'tool',
      tool: 'chrome_keyboard',
      args: { selector: '#box', keys: 'Ctrl+A Enter' },
    });
    expect(draft.warnings).toContain(
      'step s1: ref_9 does not survive a reload; use a CSS selector',
    );
    expect(draft.warnings).toContain(
      'step s1: frameId 4 does not survive a reload; use a CSS selector or js in the target frame',
    );
    expect(draft.warnings).toContain(
      'step s1: coordinates do not survive a reload; use a CSS selector',
    );
    expect(draft.warnings).toContain(
      'step s2: ref_b does not survive a reload; use a CSS selector',
    );
    expect(draft.warnings).toContain(
      'step s2: ref_a does not survive a reload; use a CSS selector',
    );
    expect(draft.warnings).toContain(
      'step s2: coordinates do not survive a reload; use a CSS selector',
    );

    // Minor: ref warning omitted when selector is also present; redacted_keys ignored on non-navigate steps.
    const minorJournal = new SessionJournal({ now: () => 28_500 });
    minorJournal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/start' },
      result: okResult({ url: 'https://example.com/start' }),
      profile: 'work',
      tabId: 3,
    });
    minorJournal.record({
      tool: 'chrome_click_element',
      args: { selector: '#go', ref: 'ref_1' },
      result: okResult({ ok: true, url: 'https://example.com/after?token=clicktok99' }),
      profile: 'work',
      tabId: 3,
    });
    const minorDraft = buildFunctionDraft(minorJournal.entries());
    expect(minorDraft.warnings).toEqual([
      'this flow clicks or types; if it changes data, use kind write and mark the commit step',
    ]);
  });

  test('warns when js step assigns string literal to .value or setAttribute("value", ...)', () => {
    expect(hasJsLiteralValueAssignment('document.querySelector("#a").value = "abc";')).toBe(true);
    expect(hasJsLiteralValueAssignment("el.defaultValue = 'xyz';")).toBe(true);
    expect(hasJsLiteralValueAssignment("el['value'] = 'abc';")).toBe(true);
    expect(hasJsLiteralValueAssignment("el.textContent = 'abc';")).toBe(true);
    expect(hasJsLiteralValueAssignment("el.innerText = 'abc';")).toBe(true);
    expect(hasJsLiteralValueAssignment("setter.call(el, 'abc');")).toBe(true);
    expect(hasJsLiteralValueAssignment('el.value = `$100`;')).toBe(true);
    expect(hasJsLiteralValueAssignment('el.setAttribute("value", "abc");')).toBe(true);
    expect(hasJsLiteralValueAssignment('document.execCommand("insertText", false, "abc");')).toBe(
      true,
    );
    expect(hasJsLiteralValueAssignment('document.querySelector("#a").value = "";')).toBe(false);
    expect(hasJsLiteralValueAssignment('el.value = `${args.x}`;')).toBe(false);

    const journal = new SessionJournal({ now: () => 29_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/' },
      result: okResult({ url: 'https://example.com/' }),
      profile: 'work',
      tabId: 1,
    });
    journal.record({
      tool: 'chrome_javascript',
      args: { code: 'document.querySelector("#pw").value = "literal-text"; return true;' },
      result: okResult({ success: true, result: 'true' }),
      profile: 'work',
      tabId: 1,
    });
    journal.record({
      tool: 'chrome_javascript',
      args: { code: 'document.querySelector("#clear").value = ""; return true;' },
      result: okResult({ success: true, result: 'true' }),
      profile: 'work',
      tabId: 1,
    });

    const draft = buildFunctionDraft(journal.entries());
    expect(draft.warnings).toEqual([
      'step s1: js assigns a string literal to a field value; if it holds typed text, move it to a param',
    ]);
  });

  test('handles snapshot uid tools with placeholder js step and warning while passing validation', () => {
    const journal = new SessionJournal({ now: () => 30_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/form' },
      result: okResult({ url: 'https://example.com/form' }),
      profile: 'work',
      tabId: 4,
    });
    journal.record({
      tool: 'chrome_snapshot_click',
      args: { uid: 12 },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 4,
    });
    journal.record({
      tool: 'chrome_snapshot_fill',
      args: { uid: 13, value: 'HIDDEN_SNAP_VAL' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 4,
    });

    const draft = buildFunctionDraft(journal.entries());
    expect(validateDefinition(draft.definition)).toEqual([]);
    expect(draft.warnings).toContain(
      'step s1: chrome_snapshot_click uses snapshot uids which do not survive a reload; replace the placeholder with a CSS selector step or js',
    );
    expect(draft.warnings).toContain(
      'step s2: chrome_snapshot_fill uses snapshot uids which do not survive a reload; replace the placeholder with a CSS selector step or js',
    );
    expect(draft.definition.steps[0].type).toBe('js');
    expect(draft.definition.steps[0].code).toMatch(/throw new Error/);
    expect(draft.definition.steps[2]).toEqual({ id: 's3', type: 'finish' });
    expect(JSON.stringify(draft)).not.toContain('HIDDEN_SNAP_VAL');
  });

  test('handles non-http navigate without echoing URL and emits back/forward js steps', () => {
    const journal = new SessionJournal({ now: () => 35_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/start' },
      result: okResult({ url: 'https://example.com/start' }),
      profile: 'work',
      tabId: 4,
    });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'data:text/plain,TOP_SECRET_DATA' },
      result: okResult({ url: 'data:text/plain,TOP_SECRET_DATA' }),
      profile: 'work',
      tabId: 4,
    });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'back' },
      result: okResult({ url: 'https://example.com/start' }),
      profile: 'work',
      tabId: 4,
    });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'forward' },
      result: okResult({ url: 'https://example.com/next' }),
      profile: 'work',
      tabId: 4,
    });

    const listRes = handleDraft({ list: true }, { journal });
    const listBody = JSON.parse((listRes.content[0] as any).text);
    expect(listBody.entries[1].url).toBeNull();
    expect(listBody.entries[1].note).toBe('not replayable (non-http navigate)');
    expect(JSON.stringify(listBody)).not.toContain('TOP_SECRET_DATA');

    const draft = buildFunctionDraft(journal.entries());
    expect(validateDefinition(draft.definition)).toEqual([]);
    expect(draft.definition.steps[0]).toEqual({
      id: 's1',
      type: 'js',
      code: 'throw new Error("TODO: replace non-http navigation (only http(s) URLs are replayable)");',
    });
    expect(draft.definition.steps[1]).toEqual({ id: 's2', type: 'js', code: 'history.back();' });
    expect(draft.definition.steps[2]).toEqual({ id: 's3', type: 'js', code: 'history.forward();' });
    expect(draft.warnings).toContain(
      'step s1: non-http navigation is not replayable; replace the placeholder with an http(s) navigate step',
    );
    expect(draft.warnings.some((w) => w.includes('non-URL navigation (back)'))).toBe(true);
    expect(draft.warnings.some((w) => w.includes('non-URL navigation (forward)'))).toBe(true);
    expect(JSON.stringify(draft)).not.toContain('TOP_SECRET_DATA');
  });

  test('warns on mixed profiles, truncated js, and hadUids', () => {
    const journal = new SessionJournal({ now: () => 38_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/a' },
      result: okResult({ url: 'https://example.com/a' }),
      profile: 'work',
      tabId: 1,
    });
    journal.record({
      tool: 'chrome_javascript',
      args: { code: `return ${JSON.stringify('a'.repeat(70 * 1024))};`, uids: [5] },
      result: okResult({ success: true, result: '1' }),
      profile: 'personal',
      tabId: 1,
    });

    const draft = buildFunctionDraft(journal.entries());
    expect(draft.definition.target.profile).toBe('work');
    expect(draft.warnings).toContain(
      'calls span multiple profiles (work, personal); target.profile set to "work"',
    );
    expect(draft.warnings).toContain('step s1: javascript code exceeded 64 KB and was truncated');
    expect(draft.warnings).toContain(
      'step s1: chrome_javascript used snapshot uids (elements); replace with CSS selectors',
    );
  });

  test('for write and send emits deduplicated commit warning plus validation errors without throwing', () => {
    const journal = new SessionJournal({ now: () => 40_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/edit' },
      result: okResult({ url: 'https://example.com/edit' }),
      profile: 'work',
      tabId: 6,
    });
    journal.record({
      tool: 'chrome_click_element',
      args: { selector: '#save' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 6,
    });

    for (const kind of ['write', 'send'] as const) {
      const res = handleDraft({ kind, name: 'bad_name_without_dot' }, { journal });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse((res.content[0] as any).text);
      expect(body.definition.kind).toBe(kind);
      expect(body.definition.steps.some((s: any) => s.commit === true)).toBe(false);
      const commitWarnings = body.warnings.filter((w: string) => w.includes('commit'));
      expect(commitWarnings).toHaveLength(1);
      expect(commitWarnings[0]).toMatch(/mark the step that changes data.*set verify_hint/);
      expect(body.warnings.some((w: string) => w.startsWith('validation: name:'))).toBe(true);
    }
  });

  test('escapes literal braces so renderTemplate and renderValue recover original strings', () => {
    const journal = new SessionJournal({ now: () => 50_000 });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/a?filter={x}' },
      result: okResult({ url: 'https://example.com/a?filter={x}' }),
      profile: 'work',
      tabId: 2,
    });
    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/b?q={y}' },
      result: okResult({ url: 'https://example.com/b?q={y}' }),
      profile: 'work',
      tabId: 2,
    });
    journal.record({
      tool: 'chrome_computer',
      args: {
        action: 'fill_form',
        elements: [{ ref: 'ref_{1}', value: 'SECRET_ELEM_1' }],
      },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 2,
    });
    journal.record({
      tool: 'chrome_computer',
      args: { action: 'type', ref: 'ref_2', text: 'SECRET_TYPE_2' },
      result: okResult({ ok: true }),
      profile: 'work',
      tabId: 2,
    });

    const draft = buildFunctionDraft(journal.entries());
    expect(validateDefinition(draft.definition)).toEqual([]);
    expect(draft.definition.target.url).toBe('https://example.com/a?filter={{x}}');

    const scope = { args: { fill_1: 'VAL_1', fill_2: 'VAL_2' }, prev: {} };
    expect(renderTemplate(draft.definition.target.url, scope, true)).toBe(
      'https://example.com/a?filter={x}',
    );
    expect(renderTemplate(draft.definition.steps[0].url as string, scope, true)).toBe(
      'https://example.com/b?q={y}',
    );
    expect(renderValue(draft.definition.steps[1].args, scope)).toEqual({
      action: 'fill_form',
      elements: [{ ref: 'ref_{1}', value: 'VAL_1' }],
    });
    expect(renderValue(draft.definition.steps[2].args, scope)).toEqual({
      action: 'type',
      ref: 'ref_2',
      text: 'VAL_2',
    });

    expect(JSON.stringify(draft)).not.toContain('SECRET_ELEM_1');
    expect(JSON.stringify(draft)).not.toContain('SECRET_TYPE_2');
  });

  test('validates handleDraft arg errors, out_file errors, and empty journal errors', () => {
    const journal = new SessionJournal({ now: () => 60_000 });
    expect(handleDraft({}, { journal }).isError).toBe(true);

    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/' },
      result: okResult({ url: 'https://example.com/' }),
      profile: 'work',
      tabId: 1,
    });

    for (const badArgs of [
      { kind: 'delete' },
      { tab_id: -1 },
      { tab_id: '1' },
      { list: 'yes' },
      { from_seq: 0 },
      { to_seq: 1.5 },
      { name: 123 },
    ]) {
      expect(handleDraft(badArgs as any, { journal }).isError).toBe(true);
    }

    const rel = handleDraft({ out_file: 'relative.yaml' }, { journal });
    expect(rel.isError).toBe(true);
    expect((rel.content[0] as any).text).toMatch(/absolute path/);

    const missingDir = handleDraft(
      { out_file: path.join(os.tmpdir(), 'definitely-missing-dir-123456', 'x.yaml') },
      { journal },
    );
    expect(missingDir.isError).toBe(true);
    expect((missingDir.content[0] as any).text).toMatch(/does not exist/);
  });

  test('caps inline reply at 16 KB (omits definition) and 64 KB (guidance to out_file)', () => {
    const mediumJournal = new SessionJournal({ now: () => 70_000 });
    mediumJournal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/' },
      result: okResult({ url: 'https://example.com/' }),
      profile: 'work',
      tabId: 1,
    });
    mediumJournal.record({
      tool: 'chrome_javascript',
      args: { code: `return ${JSON.stringify('m'.repeat(LARGE_INLINE_DRAFT_BYTES + 2000))};` },
      result: okResult({ success: true, result: '1' }),
      profile: 'work',
      tabId: 1,
    });

    const mediumRes = handleDraft({}, { journal: mediumJournal });
    expect(mediumRes.isError).toBeFalsy();
    const mediumBody = JSON.parse((mediumRes.content[0] as any).text);
    expect(typeof mediumBody.yaml).toBe('string');
    expect(mediumBody.definition).toBeUndefined();
    expect(mediumBody.note).toMatch(/out_file/);

    const hugeJournal = new SessionJournal({ now: () => 71_000 });
    hugeJournal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/' },
      result: okResult({ url: 'https://example.com/' }),
      profile: 'work',
      tabId: 1,
    });
    hugeJournal.record({
      tool: 'chrome_javascript',
      args: { code: `return ${JSON.stringify('a'.repeat(40 * 1024))};` },
      result: okResult({ success: true, result: '1' }),
      profile: 'work',
      tabId: 1,
    });
    hugeJournal.record({
      tool: 'chrome_javascript',
      args: { code: `return ${JSON.stringify('b'.repeat(40 * 1024))};` },
      result: okResult({ success: true, result: '1' }),
      profile: 'work',
      tabId: 1,
    });

    const hugeRes = handleDraft({}, { journal: hugeJournal });
    expect(hugeRes.isError).toBeFalsy();
    const hugeBody = JSON.parse((hugeRes.content[0] as any).text);
    expect(hugeBody.truncated).toBe(true);
    expect(hugeBody.yaml_bytes).toBeGreaterThan(MAX_INLINE_DRAFT_YAML_BYTES);
    expect(hugeBody.yaml).toBeUndefined();
    expect(hugeBody.definition).toBeUndefined();
    expect(hugeBody.note).toMatch(/out_file/);
  });

  test('works end-to-end through createToolRouter', async () => {
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockImplementation(async (_profile, payload: any) => {
        if (payload?.name === 'chrome_navigate') {
          return {
            status: 'success',
            data: okResult({ url: 'https://example.com/app', tabId: 3 }),
          };
        }
        return { status: 'success', data: okResult({ ok: true, tabId: 3 }) };
      });

    const router = createToolRouter();
    await router.handleToolCall('chrome_navigate', { url: 'https://example.com/app', tabId: 3 });
    await router.handleToolCall('chrome_fill_or_select', {
      selector: '#account',
      value: 'SECRET_ACCT_1234567',
      tabId: 3,
    });

    const draftRes = await router.handleToolCall('chrome_fn_draft', { name: 'example.acct.fill' });
    expect(draftRes.isError).toBeFalsy();
    const body = JSON.parse((draftRes.content[0] as any).text);
    expect(body.definition.name).toBe('example.acct.fill');
    expect(body.definition.steps[0].args.value).toBe('{fill_1}');
    expect(body.yaml).toContain('name: example.acct.fill');
    expect(JSON.stringify(body)).not.toContain('SECRET_ACCT_1234567');

    router.close();
  });
});
