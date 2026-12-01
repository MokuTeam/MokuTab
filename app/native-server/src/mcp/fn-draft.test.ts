import { afterEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { validateDefinition } from './fn-definition';
import { FnRegistry, parseYaml } from './fn-registry';
import { FnRunsLog } from './fn-runs-log';
import { FN_DRAFT_TOOL, FN_SAVE_TOOL, handleFnToolCall, type FnDeps } from './browser-functions';
import { WRITE_COMMIT_WARNING, buildFunctionDraft, handleDraft } from './fn-draft';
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

  test('translates navigate + wait + fill + click + js into a valid definition and YAML', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-draft-'));
    dirs.push(tmpDir);

    const journal = new SessionJournal({ now: () => 10_000 });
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
    expect(draft.warnings).toEqual([]);
    expect(validateDefinition(draft.definition)).toEqual([]);

    expect(draft.definition.name).toBe('example.search.run');
    expect(draft.definition.kind).toBe('read');
    expect(draft.definition.target).toEqual({
      url: 'https://example.com/search?token=&acct=1234567',
      host: 'example.com',
      profile: 'work',
    });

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

    expect(draft.definition.params).toEqual({
      type: 'object',
      properties: {
        fill_1: { type: 'string', description: 'Value for chrome_fill_or_select (#email)' },
      },
      required: ['fill_1'],
    });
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

    // YAML round-trips into chrome_fn_save(source_path) cleanly.
    const outFile = path.join(tmpDir, 'draft.yaml');
    const deps = makeDeps(tmpDir);
    const outRes = await handleFnToolCall(
      FN_DRAFT_TOOL,
      { name: 'example.search.run', out_file: outFile },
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
      { name: 'example.search.run', source_path: outFile, changelog: 'initial draft' },
      { callProfile: null, sessionProfile: 'work', journal },
      deps,
    );
    expect(saveRes.isError).toBeFalsy();
    const saveBody = JSON.parse((saveRes.content[0] as any).text);
    expect(saveBody.saved).toBe('example.search.run');
    expect(saveBody.version).toBe(1);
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
    expect(draft.warnings).toHaveLength(2);
    expect(draft.warnings[0]).toMatch(/chrome_snapshot_click.*reload/);
    expect(draft.warnings[1]).toMatch(/chrome_snapshot_fill.*reload/);
    expect(draft.definition.steps[0].type).toBe('js');
    expect(draft.definition.steps[0].code).toMatch(/throw new Error/);
    expect(draft.definition.steps[2]).toEqual({ id: 's3', type: 'finish' });
    expect(JSON.stringify(draft)).not.toContain('HIDDEN_SNAP_VAL');
  });

  test('for write and send adds commit warning and validation errors without throwing', () => {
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
      expect(body.warnings).toContain(WRITE_COMMIT_WARNING);
      expect(body.warnings.some((w: string) => w.includes('mark the step that changes data'))).toBe(
        true,
      );
      expect(body.warnings.some((w: string) => w.startsWith('validation: name:'))).toBe(true);
    }
  });

  test('escapes literal braces in URLs and selectors and translates computer fill_form + second navigate', () => {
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
      args: { url: 'https://example.com/b' },
      result: okResult({ url: 'https://example.com/b' }),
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
    expect(draft.warnings).toEqual([]);
    expect(draft.definition.target.url).toBe('https://example.com/a?filter={{x}}');
    expect(draft.definition.steps[0]).toEqual({
      id: 's1',
      type: 'navigate',
      url: 'https://example.com/b',
    });
    expect(draft.definition.steps[1]).toEqual({
      id: 's2',
      type: 'tool',
      tool: 'chrome_computer',
      args: {
        action: 'fill_form',
        elements: [{ ref: 'ref_{{1}}', value: '{fill_1}' }],
      },
    });
    expect(draft.definition.steps[2]).toEqual({
      id: 's3',
      type: 'tool',
      tool: 'chrome_computer',
      args: {
        action: 'type',
        ref: 'ref_2',
        text: '{fill_2}',
      },
    });
    expect(JSON.stringify(draft)).not.toContain('SECRET_ELEM_1');
    expect(JSON.stringify(draft)).not.toContain('SECRET_TYPE_2');
  });

  test('validates out_file errors and empty journal errors', () => {
    const journal = new SessionJournal({ now: () => 60_000 });
    expect(handleDraft({}, { journal }).isError).toBe(true);

    journal.record({
      tool: 'chrome_navigate',
      args: { url: 'https://example.com/' },
      result: okResult({ url: 'https://example.com/' }),
      profile: 'work',
      tabId: 1,
    });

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
