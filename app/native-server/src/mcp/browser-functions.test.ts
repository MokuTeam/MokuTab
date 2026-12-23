import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import {
  FN_GET_TOOL,
  FN_LIST_TOOL,
  FN_RUN_TOOL,
  FN_RUNS_TOOL,
  FN_SAVE_TOOL,
  FOCUS_LOCK_TIMEOUT_MS,
  MAX_INLINE_DEFINITION_BYTES,
  handleFnToolCall,
  profileDriver,
  resetFnRuntime,
  waitForFocusQueueForTest,
  type FnDeps,
} from './browser-functions';
import { FnRegistry, defaultSharedRegistryDir, execGit, toYaml } from './fn-registry';
import { FnRunsLog } from './fn-runs-log';
import { VaultError, type FnVault } from './fn-vault';
import type { FnDefinition } from './fn-definition';
import { FnRunner, newRunState, type FnDriver, type TabInfo } from './fn-runner';
import { foldToolResult } from './tool-result';

// Every save here commits to a real git registry. Each git call spawns a
// process, and under the parallel suite on a busy machine a test can take
// longer than jest's 5 s default.
jest.setTimeout(30_000);

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/**
 * A browser whose pages are plain objects: step code really runs (in Node),
 * with `location` and `page` (the tab's state, e.g. page.sent) in scope.
 */
function fakeBrowser() {
  const tabs = new Map<number, { url: string; page: Record<string, any> }>();
  const closed: number[] = [];
  const calls: string[] = [];
  let nextTab = 100;
  // Real time as the start: the run log files are named by the current month.
  let clock = Date.now();
  const info = (tabId: number): TabInfo => {
    const tab = tabs.get(tabId);
    return tab
      ? { exists: true, tabId, url: tab.url, status: 'complete' }
      : { exists: false, tabId };
  };
  const driver: FnDriver = {
    async openTab(url) {
      const tabId = nextTab++;
      tabs.set(tabId, { url, page: {} });
      return { tabId, windowId: 1 };
    },
    async closeTab(tabId) {
      closed.push(tabId);
      return tabs.delete(tabId);
    },
    async tabInfo(tabId) {
      return info(tabId);
    },
    async navigate(tabId, url) {
      const tab = tabs.get(tabId);
      if (tab) tab.url = url;
      return info(tabId);
    },
    async paste(tabId) {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error('the function window was closed');
      return { length: 0 };
    },
    async callTool(name, args): Promise<CallToolResult> {
      calls.push(name);
      const tab = tabs.get(args.tabId as number);
      if (!tab) return { content: [{ type: 'text', text: 'Tab not found' }], isError: true };
      if (name === 'chrome_javascript') {
        try {
          const run = new AsyncFunction(
            'location',
            'page',
            `return (async () => {\n${args.code}\n})()`,
          );
          const value = await run({ href: tab.url }, tab.page);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ success: true, result: JSON.stringify(value) }),
              },
            ],
          };
        } catch (err: any) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  success: false,
                  error: { kind: 'runtime_error', message: err.message },
                }),
              },
            ],
            isError: true,
          };
        }
      }
      if (name === 'chrome_find_elements') {
        const total = (tab.page.selectors ?? []).includes(args.selector) ? 1 : 0;
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, total, items: [] }) }],
        };
      }
      // Echo the value like a careless tool would: the reply must still not carry it.
      tab.page.filled = [...(tab.page.filled ?? []), args.value];
      return {
        content: [
          { type: 'text', text: JSON.stringify({ ok: true, tool: name, echoed: args.value }) },
        ],
      };
    },
    async sleep(ms) {
      clock += ms;
    },
    now: () => clock,
  };
  return { driver, tabs, closed, calls };
}

let dir: string;
let deps: FnDeps;
let browser: ReturnType<typeof fakeBrowser>;
const ctx = { callProfile: null, sessionProfile: null };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-tools-'));
  browser = fakeBrowser();
  deps = {
    registry: new FnRegistry(path.join(dir, 'registry')),
    log: new FnRunsLog(path.join(dir, 'runs')),
    driverFor: () => browser.driver,
    connectedProfiles: () => ['work'],
    activeProfile: () => 'work',
    now: () => browser.driver.now(),
  };
});

afterEach(() => {
  resetFnRuntime();
  fs.rmSync(dir, { recursive: true, force: true });
});

function body(result: CallToolResult): any {
  const text = (result.content[0] as any).text as string;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function call(name: string, args: Record<string, any>) {
  return handleFnToolCall(name, args, ctx, deps);
}

async function save(def: FnDefinition) {
  const result = await call(FN_SAVE_TOOL, { name: def.name, definition: def, changelog: 'test' });
  expect(result.isError).toBeFalsy();
}

const readFn: FnDefinition = {
  name: 'acme.page.title',
  description: 'Read the page title',
  kind: 'read',
  params: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
  target: { url: 'https://acme.example.com/rec?id={id}' },
  steps: [{ id: 'read', type: 'js', code: 'return { url: location.href, id: args.id };' }],
};

const sendFn: FnDefinition = {
  name: 'acme.case.send',
  description: 'Send a message on a case',
  kind: 'send',
  params: {
    type: 'object',
    properties: { id: { type: 'integer' }, text: { type: 'string' } },
    required: ['id', 'text'],
  },
  target: { url: 'https://acme.example.com/msg?id={id}', host: 'acme.example.com' },
  steps: [
    {
      id: 'fill',
      type: 'js',
      code: 'page.body = args.text; return { to: "a@b.c", body: page.body };',
    },
    {
      id: 'submit',
      type: 'js',
      commit: true,
      code: 'page.sent = (page.sent || 0) + 1; return { sent: page.sent };',
    },
  ],
  preview: 'fill',
  dedupe_key: '{id}|{text}',
  verify_hint: 'check message rows of case {id}',
};

describe('chrome_fn_run', () => {
  test('a read runs in its own window, returns the value and closes the window', async () => {
    await save(readFn);
    const result = await call(FN_RUN_TOOL, {
      name: 'acme.page.title',
      params: { id: 7 },
      caller: 'me',
    });
    const out = body(result);
    expect(out.status).toBe('ok');
    expect(out.result).toEqual({ url: 'https://acme.example.com/rec?id=7', id: 7 });
    expect(browser.closed).toEqual([100]);
    expect(browser.tabs.size).toBe(0);
    const runs = body(await call(FN_RUNS_TOOL, {})).runs;
    expect(runs[0]).toMatchObject({
      fn: 'acme.page.title',
      status: 'ok',
      caller: 'me',
      phase: 'full',
    });
    expect(JSON.stringify(runs[0])).not.toContain('"id":7');
  });

  test('bad params never open a window', async () => {
    await save(readFn);
    const out = await call(FN_RUN_TOOL, { name: 'acme.page.title', params: { id: '7' } });
    expect(out.isError).toBe(true);
    expect(body(out)).toMatch(/id: expected integer/);
    expect(browser.tabs.size).toBe(0);
  });

  test('a send previews first and commits exactly that in the same window', async () => {
    await save(sendFn);
    const refused = await call(FN_RUN_TOOL, {
      name: 'acme.case.send',
      params: { id: 1, text: 'hi' },
      confirm: true,
    });
    expect(body(refused)).toMatch(/a send runs in two calls/);
    expect(browser.tabs.size).toBe(0);

    const preview = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.send', params: { id: 1, text: 'hi' } }),
    );
    expect(preview.status).toBe('preview');
    expect(preview.preview).toEqual({ to: 'a@b.c', body: 'hi' });
    const tab = browser.tabs.get(preview.window.tabId);
    expect(tab?.page.sent).toBeUndefined();

    const notConfirmed = await call(FN_RUN_TOOL, { run_id: preview.run_id });
    expect(body(notConfirmed)).toMatch(/Pass confirm:true/);

    const done = body(await call(FN_RUN_TOOL, { run_id: preview.run_id, confirm: true }));
    expect(done.status).toBe('ok');
    expect(done.result).toEqual({ sent: 1 });
    expect(browser.closed).toEqual([preview.window.tabId]);

    // The same message again is refused before a window opens.
    const again = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.send', params: { id: 1, text: 'hi' } }),
    );
    const againConfirm = await call(FN_RUN_TOOL, { run_id: again.run_id, confirm: true });
    expect(body(againConfirm)).toMatch(/already committed/);
    const forced = body(
      await call(FN_RUN_TOOL, { run_id: again.run_id, confirm: true, allow_duplicate: true }),
    );
    expect(forced.status).toBe('ok');
  });

  test('a preview in one profile cannot be confirmed or cancelled once the session is locked elsewhere', async () => {
    await save(sendFn);
    const preview = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.send', params: { id: 1, text: 'hi' } }),
    );
    expect(preview.status).toBe('preview');
    const locked = { callProfile: null, sessionProfile: 'agent', sessionLocked: true };

    const confirm = await handleFnToolCall(
      FN_RUN_TOOL,
      { run_id: preview.run_id, confirm: true },
      locked,
      deps,
    );
    expect(confirm.isError).toBe(true);
    expect(body(confirm)).toMatch(/ProfileLocked.*"agent".*"work"/);
    const cancel = await handleFnToolCall(
      FN_RUN_TOOL,
      { run_id: preview.run_id, cancel: true },
      locked,
      deps,
    );
    expect(body(cancel)).toMatch(/ProfileLocked/);
    expect(browser.tabs.get(preview.window.tabId)?.page.sent).toBeUndefined();
    expect(browser.closed).toEqual([]);

    // The refusal keeps the run: the lock lifted (or the right profile), the confirm commits.
    const sameProfile = { callProfile: null, sessionProfile: 'work', sessionLocked: true };
    const done = body(
      await handleFnToolCall(
        FN_RUN_TOOL,
        { run_id: preview.run_id, confirm: true },
        sameProfile,
        deps,
      ),
    );
    expect(done.status).toBe('ok');
  });

  test('a write may commit in one call, and reports its preview with the result', async () => {
    await save({ ...sendFn, name: 'acme.case.note', kind: 'write', dedupe_key: undefined });
    const out = body(
      await call(FN_RUN_TOOL, {
        name: 'acme.case.note',
        params: { id: 1, text: 'x' },
        confirm: true,
      }),
    );
    expect(out).toMatchObject({
      status: 'ok',
      result: { sent: 1 },
      preview: { to: 'a@b.c', body: 'x' },
    });
  });

  test('a failure before the commit says nothing changed; at the commit it is unknown', async () => {
    await save({
      ...sendFn,
      name: 'acme.case.broken',
      steps: [
        { id: 'fill', type: 'js', code: 'return { ok: true };' },
        { id: 'submit', type: 'js', commit: true, code: 'throw new Error("button gone");' },
      ],
    });
    const preview = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.broken', params: { id: 2, text: 'y' } }),
    );
    const out = body(await call(FN_RUN_TOOL, { run_id: preview.run_id, confirm: true }));
    expect(out.status).toBe('unknown');
    expect(out.error).toMatchObject({ step: 'submit' });
    expect(out.error.message).toMatch(/button gone/);
    expect(out.verify_hint).toBe('check message rows of case 2');

    await save({
      ...sendFn,
      name: 'acme.case.early',
      steps: [
        { id: 'check', type: 'verify', code: 'return "recipient is wrong";' },
        { id: 'submit', type: 'js', commit: true, code: 'page.sent = 1; return 1;' },
      ],
      preview: undefined,
    });
    const early = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.early', params: { id: 3, text: 'z' } }),
    );
    expect(early.status).toBe('failed');
    expect(early.error.message).toBe('verify failed: recipient is wrong');
    expect(early.refused).toBe(true);
    expect(early.note).toBe('A check of the function stopped the run. Nothing was committed.');
  });

  test('a page on the wrong host stops before the commit as failed, not unknown', async () => {
    await save({
      ...sendFn,
      name: 'acme.case.redirect',
      kind: 'write',
      steps: [
        { id: 'away', type: 'navigate', url: 'https://login.example.com/' },
        { id: 'submit', type: 'js', commit: true, code: 'page.sent = 1; return 1;' },
      ],
      preview: undefined,
      dedupe_key: undefined,
    });
    const out = body(
      await call(FN_RUN_TOOL, {
        name: 'acme.case.redirect',
        params: { id: 1, text: 'a' },
        confirm: true,
      }),
    );
    expect(out.status).toBe('failed');
    expect(out.error.message).toMatch(/page is on login.example.com, expected acme.example.com/);
  });

  test('pause, when and wait_for any drive a branching flow', async () => {
    await save({
      name: 'acme.login',
      description: 'Log in',
      kind: 'read',
      params: { type: 'object', properties: { code: { type: 'string' } } },
      target: { url: 'https://acme.example.com/start' },
      steps: [
        {
          id: 'where',
          type: 'wait_for',
          any: [
            { name: 'home', url: '/home' },
            { name: 'challenge', exists: '#code' },
          ],
        },
        {
          id: 'done',
          type: 'finish',
          when: { step: 'where', equals: 'home' },
          value: { state: 'already_logged_in' },
        },
        { id: 'ask', type: 'pause', needs: ['code'], message: 'enter the code' },
        {
          id: 'fill',
          type: 'tool',
          tool: 'chrome_computer',
          args: { action: 'fill', selector: '#code', value: '{code}' },
        },
        { id: 'result', type: 'finish', value: { state: 'logged_in' } },
      ],
    });
    browser.driver.openTab = async (url) => {
      browser.tabs.set(200, { url, page: { selectors: ['#code'] } });
      return { tabId: 200, windowId: 1 };
    };
    const paused = body(await call(FN_RUN_TOOL, { name: 'acme.login' }));
    expect(paused).toMatchObject({ status: 'paused', needs: ['code'], message: 'enter the code' });
    expect(paused.trace.find((t: any) => t.step === 'done').status).toBe('skipped');
    const bad = await call(FN_RUN_TOOL, { run_id: paused.run_id, params: { other: 1 } });
    expect(body(bad)).toMatch(/only paused params/);
    const done = body(
      await call(FN_RUN_TOOL, { run_id: paused.run_id, params: { code: '123456' } }),
    );
    expect(done).toMatchObject({ status: 'ok', result: { state: 'logged_in' } });
    expect(browser.calls).toContain('chrome_computer');
  });

  test('wait_for times out with the last error and closes the window', async () => {
    await save({
      ...readFn,
      name: 'acme.page.slow',
      steps: [{ id: 'ready', type: 'wait_for', until: 'page.ready === true', timeout_ms: 2000 }],
    });
    const out = body(await call(FN_RUN_TOOL, { name: 'acme.page.slow', params: { id: 1 } }));
    expect(out.status).toBe('failed');
    expect(out.error.message).toMatch(/still not ready after 2000 ms/);
    expect(browser.tabs.size).toBe(0);
  });

  test('session-ending pages are never loaded', async () => {
    await save({
      ...readFn,
      name: 'acme.page.logout',
      steps: [
        {
          id: 'bye',
          type: 'navigate',
          url: 'https://acme.example.com/app/login/secure/changerole.nl',
        },
      ],
    });
    const out = body(await call(FN_RUN_TOOL, { name: 'acme.page.logout', params: { id: 1 } }));
    expect(out.error.message).toMatch(/refused to load a session-ending page/);
  });

  test('results are redacted like chrome_javascript output', async () => {
    await save({
      ...readFn,
      name: 'acme.page.secret',
      steps: [
        { id: 'read', type: 'js', code: 'return { subsidiary: "Parent", sessionId: "abc" };' },
      ],
    });
    const out = body(await call(FN_RUN_TOOL, { name: 'acme.page.secret', params: { id: 1 } }));
    expect(out.result).toEqual({ subsidiary: 'Parent', sessionId: '<redacted>' });
  });
});

describe('chrome_fn_list', () => {
  test('hides functions that never ran successfully, then shows them as draft or proven', async () => {
    await save(readFn);
    await save(sendFn);
    expect(body(await call(FN_LIST_TOOL, {}))).toMatchObject({ functions: [], hidden_drafts: 2 });

    await call(FN_RUN_TOOL, { name: 'acme.page.title', params: { id: 1 } });
    await call(FN_RUN_TOOL, { name: 'acme.case.send', params: { id: 1, text: 'hi' } });
    const listed = body(await call(FN_LIST_TOOL, {})).functions;
    expect(listed.map((f: any) => [f.name, f.draft])).toEqual([
      ['acme.case.send', true],
      ['acme.page.title', false],
    ]);
    expect(body(await call(FN_LIST_TOOL, { query: 'title' })).functions).toHaveLength(1);
  });
});

describe('vault values', () => {
  const loginFn: FnDefinition = {
    name: 'acme.login',
    description: 'Log in',
    kind: 'read',
    params: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
    target: { url: 'https://acme.example.com/login' },
    vault: { password: { item: '{item}', field: 'password' } },
    steps: [
      {
        id: 'pw',
        type: 'tool',
        tool: 'chrome_computer',
        args: { action: 'fill', selector: '#password', value: '{vault.password}' },
      },
      { id: 'done', type: 'finish', value: { state: 'logged_in', echo: '{prev.pw.echoed}' } },
    ],
  };
  let reads: string[];

  beforeEach(() => {
    reads = [];
    const vault: FnVault = {
      async uris() {
        return [{ uri: 'https://example.com', match: null }];
      },
      async get(item, field) {
        reads.push(`${item}:${field}`);
        return 's3cr3t-pass';
      },
      async getCustom(item, name) {
        reads.push(`${item}:custom:${name}`);
        return 'rex-placeholder';
      },
      async hasTotp() {
        return false;
      },
    };
    deps.vault = vault;
  });

  async function commitByHand(def: FnDefinition) {
    await save(readFn); // creates the repository
    const file = deps.registry.fileFor(def.name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, toYaml({ ...def, version: 1 }));
    const repo = deps.registry.dir;
    await execGit(['add', '--', path.relative(repo, file)], repo);
    await execGit(
      ['-c', 'user.name=Person', '-c', 'user.email=p@example.com', 'commit', '-q', '-m', 'login'],
      repo,
    );
    return file;
  }

  test('chrome_fn_save never saves a definition that reads the vault', async () => {
    const out = await call(FN_SAVE_TOOL, {
      name: loginFn.name,
      definition: loginFn,
      changelog: 'x',
    });
    expect(out.isError).toBe(true);
    expect(body(out)).toMatch(/never saved by chrome_fn_save/);
  });

  test('a person-committed function fills the value; the reply and the log never carry it', async () => {
    await commitByHand(loginFn);
    const out = body(await call(FN_RUN_TOOL, { name: 'acme.login', params: { item: 'item-1' } }));
    expect(out.status).toBe('ok');
    expect(out.result).toEqual({ state: 'logged_in', echo: '<vault value>' });
    expect(reads).toEqual(['item-1:password']);
    expect(JSON.stringify(out)).not.toContain('s3cr3t-pass');
    const runs = body(await call(FN_RUNS_TOOL, { name: 'acme.login' })).runs;
    expect(runs[0].vault_items).toEqual(['item-1']);
    expect(
      fs.readFileSync(
        path.join(
          dir,
          'runs',
          fs.readdirSync(path.join(dir, 'runs')).find((f) => f.endsWith('.jsonl'))!,
        ),
        'utf8',
      ),
    ).not.toContain('s3cr3t');
  });

  test('an uncommitted edit or a page off the item sites stops it before anything is typed', async () => {
    const file = await commitByHand(loginFn);
    fs.appendFileSync(file, '# edited\n');
    const dirty = await call(FN_RUN_TOOL, { name: 'acme.login', params: { item: 'item-1' } });
    expect(body(dirty)).toMatch(/runs only exactly as a person committed it/);
    expect(browser.tabs.size).toBe(0);

    await execGit(['checkout', '--', path.relative(deps.registry.dir, file)], deps.registry.dir);
    deps.vault = {
      async uris() {
        return [{ uri: 'https://other.example.org', match: null }];
      },
      async get() {
        throw new Error('must not be read');
      },
      async getCustom() {
        throw new Error('must not be read');
      },
      async hasTotp() {
        throw new Error('must not be read');
      },
    };
    const off = body(await call(FN_RUN_TOOL, { name: 'acme.login', params: { item: 'item-1' } }));
    expect(off.status).toBe('failed');
    expect(off.error.message).toMatch(/is not a website of vault item item-1. Nothing was typed/);
  });

  test('keep_open never leaves a vault window open, and chrome_fn_save does not replace one', async () => {
    await commitByHand(loginFn);
    const out = body(
      await call(FN_RUN_TOOL, { name: 'acme.login', params: { item: 'item-1' }, keep_open: true }),
    );
    expect(out.status).toBe('ok');
    expect(out.window).toBeUndefined();
    expect(browser.tabs.size).toBe(0);
    const { vault: _vault, ...plain } = loginFn;
    const replace = await call(FN_SAVE_TOOL, {
      name: loginFn.name,
      definition: { ...plain, steps: [{ id: 'x', type: 'js', code: 'return 1;' }] },
      base_version: 1,
      changelog: 'take it over',
    });
    expect(body(replace)).toMatch(/maintained by hand/);
  });

  test('a vault function loads no helpers and has no pause', async () => {
    const errors = (
      await call(FN_SAVE_TOOL, {
        name: loginFn.name,
        definition: {
          ...loginFn,
          helpers: ['netsuite'],
          steps: [{ id: 'wait', type: 'pause', needs: ['item'] }, ...loginFn.steps],
        },
        changelog: 'x',
      })
    ).content[0] as any;
    expect(errors.text).toMatch(/loads no helpers/);
    expect(errors.text).toMatch(/has no pause step/);
  });

  test('a vault value may only be the whole value of a fill', async () => {
    const bad = {
      ...loginFn,
      steps: [{ id: 'leak', type: 'js', code: 'return 1;' }, ...loginFn.steps],
      target: { url: 'https://acme.example.com/login?p={vault.password}' },
    };
    const out = await call(FN_SAVE_TOOL, { name: bad.name, definition: bad, changelog: 'x' });
    expect(body(out)).toMatch(/\{vault\.password\} can only be the whole value of a fill/);
  });

  test('custom field: js question -> fill types answer while reply and prev scrub it', async () => {
    const customFn: FnDefinition = {
      name: 'acme.login.question',
      description: 'Answer a security question',
      kind: 'read',
      params: {
        type: 'object',
        properties: { bw_item: { type: 'string' } },
        required: ['bw_item'],
      },
      target: { url: 'https://acme.example.com/securityquestions' },
      vault: { answer: { item: '{bw_item}', field: 'custom', name: '{prev.question}' } },
      steps: [
        {
          id: 'question',
          type: 'js',
          code: 'return "What was your first pet\'s name?";',
        },
        {
          id: 'fill_answer',
          type: 'tool',
          tool: 'chrome_fill_or_select',
          args: { selector: '#answer', value: '{vault.answer}' },
        },
        {
          id: 'inspect',
          type: 'js',
          code: 'return { filled: page.filled[0], prevEcho: prev.fill_answer.echoed };',
        },
        {
          id: 'done',
          type: 'finish',
          value: {
            question: '{prev.question}',
            echo: '{prev.fill_answer.echoed}',
            inspect: '{prev.inspect}',
          },
        },
      ],
    };
    await commitByHand(customFn);

    const out = body(
      await call(FN_RUN_TOOL, { name: 'acme.login.question', params: { bw_item: 'item-1' } }),
    );
    expect(out.status).toBe('ok');
    expect(reads).toEqual(["item-1:custom:What was your first pet's name?"]);
    expect(out.result).toEqual({
      question: "What was your first pet's name?",
      echo: '<vault value>',
      inspect: { filled: '<vault value>', prevEcho: '<vault value>' },
    });
    expect(JSON.stringify(out)).not.toContain('rex-placeholder');

    const runs = body(await call(FN_RUNS_TOOL, { name: 'acme.login.question' })).runs;
    expect(runs[0].vault_items).toEqual(['item-1']);

    // Direct runner check: fill receives the real secret, while state.prev holds '<vault value>'.
    const runner = new FnRunner(browser.driver, undefined, deps.vault);
    const state = newRunState('Rdirect1', customFn, [], { bw_item: 'item-1' });
    await runner.open(state);
    const outcome = await runner.run(state);
    expect(outcome.status).toBe('done');
    expect(browser.tabs.get(state.tabId!)?.page.filled).toEqual(['rex-placeholder']);
    expect((state.prev.fill_answer as any).echoed).toBe('<vault value>');
    expect(state.prev.inspect).toEqual({ filled: '<vault value>', prevEcho: '<vault value>' });
    expect(JSON.stringify(state.prev)).not.toContain('rex-placeholder');
  });

  test('custom field: supports nested path {prev.question.text}, and stops on off-site or unresolved name', async () => {
    const nestedFn: FnDefinition = {
      name: 'acme.login.nested_question',
      description: 'Answer a security question from nested step value',
      kind: 'read',
      params: {
        type: 'object',
        properties: { bw_item: { type: 'string' } },
        required: ['bw_item'],
      },
      target: { url: 'https://acme.example.com/securityquestions' },
      vault: { answer: { item: '{bw_item}', field: 'custom', name: '{prev.question.text}' } },
      steps: [
        {
          id: 'question',
          type: 'js',
          code: 'return args.missing ? null : { text: "What was your first pet\'s name?" };',
        },
        {
          id: 'fill_answer',
          type: 'tool',
          tool: 'chrome_fill_or_select',
          args: { selector: '#answer', value: '{vault.answer}' },
        },
      ],
    };

    const runner = new FnRunner(browser.driver, undefined, deps.vault);
    const okState = newRunState('Rnested1', nestedFn, [], { bw_item: 'item-1' });
    await runner.open(okState);
    const okOutcome = await runner.run(okState);
    expect(okOutcome.status).toBe('done');
    expect(browser.tabs.get(okState.tabId!)?.page.filled).toEqual(['rex-placeholder']);
    expect(reads).toEqual(["item-1:custom:What was your first pet's name?"]);

    // Unresolved name: prev.question is null -> StepError, getCustom not called, nothing typed.
    reads = [];
    const unresolvedState = newRunState('Rnested2', nestedFn, [], {
      bw_item: 'item-1',
      missing: true,
    });
    await runner.open(unresolvedState);
    const unresolvedOutcome = await runner.run(unresolvedState);
    expect(unresolvedOutcome.status).toBe('failed');
    if (unresolvedOutcome.status === 'failed') {
      expect(unresolvedOutcome.message).toMatch(/Nothing was typed/);
    }
    expect(reads).toEqual([]);
    expect(browser.tabs.get(unresolvedState.tabId!)?.page.filled).toBeUndefined();

    // Page outside the item's URIs -> StepError, getCustom not called, nothing typed.
    let customCalls = 0;
    const offSiteVault: FnVault = {
      async uris() {
        return [{ uri: 'https://other.example.org', match: null }];
      },
      async get() {
        throw new Error('must not be read');
      },
      async getCustom() {
        customCalls += 1;
        throw new Error('must not be read');
      },
      async hasTotp() {
        return false;
      },
    };
    const offSiteRunner = new FnRunner(browser.driver, undefined, offSiteVault);
    const offSiteState = newRunState('Rnested3', nestedFn, [], { bw_item: 'item-1' });
    await offSiteRunner.open(offSiteState);
    const offSiteOutcome = await offSiteRunner.run(offSiteState);
    expect(offSiteOutcome.status).toBe('failed');
    if (offSiteOutcome.status === 'failed') {
      expect(offSiteOutcome.message).toMatch(
        /is not a website of vault item item-1\. Nothing was typed/,
      );
    }
    expect(customCalls).toBe(0);
    expect(browser.tabs.get(offSiteState.tabId!)?.page.filled).toBeUndefined();
  });

  test('fill step redacts short answers, case-variant echoes, and double-quoted segments', async () => {
    const shortVault: FnVault = {
      async uris() {
        return [{ uri: 'https://example.com', match: null }];
      },
      async get() {
        return 'Rex';
      },
      async getCustom() {
        return 'Rex';
      },
      async hasTotp() {
        return false;
      },
    };
    const makeDriver = (mode: 'picked' | 'error' | 'optional_error'): FnDriver => ({
      ...browser.driver,
      async callTool(name, args) {
        if (name === 'chrome_fill_or_select') {
          const val = String(args.value);
          if (mode === 'picked') {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: true,
                    echoed: val.toUpperCase(),
                    note: `picked "${val}" in read-only dropdown`,
                    diff: `actual value differs: "${val.toUpperCase()}"`,
                  }),
                },
              ],
            };
          }
          return {
            content: [{ type: 'text', text: `no single visible option matches "${val}"` }],
            isError: true,
          };
        }
        return browser.driver.callTool(name, args, 5000);
      },
    });
    const shortFn = (optional = false): FnDefinition => ({
      name: 'acme.login.short_answer',
      description: 'Answer with short string',
      kind: 'read',
      params: {
        type: 'object',
        properties: { bw_item: { type: 'string' } },
        required: ['bw_item'],
      },
      target: { url: 'https://acme.example.com/securityquestions' },
      vault: { answer: { item: '{bw_item}', field: 'custom', name: '{prev.question}' } },
      steps: [
        { id: 'question', type: 'js', code: 'return "What was your first pet\'s name?";' },
        {
          id: 'fill_answer',
          type: 'tool',
          tool: 'chrome_fill_or_select',
          ...(optional ? { optional: true } : {}),
          args: { selector: '#answer', value: '{vault.answer}' },
        },
      ],
    });

    // 1. Success reply echoing upper-cased REX and double-quoted "Rex" / "REX".
    const pickedDriver = makeDriver('picked');
    const pickedRunner = new FnRunner(pickedDriver, undefined, shortVault);
    const pickedState = newRunState('Rshort1', shortFn(false), [], { bw_item: 'item-1' });
    await pickedRunner.open(pickedState);
    const pickedOutcome = await pickedRunner.run(pickedState);
    expect(pickedOutcome.status).toBe('done');
    expect(pickedState.prev.fill_answer).toEqual({
      ok: true,
      echoed: '<vault value>',
      note: 'picked "<vault value>" in read-only dropdown',
      diff: 'actual value differs: "<vault value>"',
    });
    expect(JSON.stringify(pickedOutcome)).not.toMatch(/rex/i);
    expect(JSON.stringify(pickedState.prev)).not.toMatch(/rex/i);
    expect(JSON.stringify(pickedState.trace)).not.toMatch(/rex/i);

    // 2. Hard failure from fill tool: error message and trace redact "Rex".
    const errRunner = new FnRunner(makeDriver('error'), undefined, shortVault);
    const errState = newRunState('Rshort2', shortFn(false), [], { bw_item: 'item-1' });
    await errRunner.open(errState);
    const errOutcome = await errRunner.run(errState);
    expect(errOutcome.status).toBe('failed');
    if (errOutcome.status === 'failed') {
      expect(errOutcome.message).toMatch(/no single visible option matches "<vault value>"/);
    }
    expect(JSON.stringify(errOutcome)).not.toMatch(/rex/i);
    expect(JSON.stringify(errState.trace)).not.toMatch(/rex/i);

    // 3. Optional fill step failure: prev.fill_answer.error and reply redact "Rex".
    const optRunner = new FnRunner(makeDriver('optional_error'), undefined, shortVault);
    const optState = newRunState('Rshort3', shortFn(true), [], { bw_item: 'item-1' });
    await optRunner.open(optState);
    const optOutcome = await optRunner.run(optState);
    expect(optOutcome.status).toBe('done');
    expect((optState.prev.fill_answer as any).error).toMatch(
      /no single visible option matches "<vault value>"/,
    );
    expect(JSON.stringify(optOutcome)).not.toMatch(/rex/i);
    expect(JSON.stringify(optState.prev)).not.toMatch(/rex/i);
    expect(JSON.stringify(optState.trace)).not.toMatch(/rex/i);

    // 4. End-to-end through handleFnToolCall with picked driver.
    deps.driverFor = () => pickedDriver;
    await commitByHand(shortFn(false));
    deps.vault = shortVault;
    const out = body(
      await call(FN_RUN_TOOL, { name: 'acme.login.short_answer', params: { bw_item: 'item-1' } }),
    );
    expect(out.status).toBe('ok');
    expect(JSON.stringify(out)).not.toMatch(/rex/i);
    expect(out.result.note).toBe('picked "<vault value>" in read-only dropdown');
  });

  test('custom field: getCustom throwing VaultError stops run with nothing typed and no secret in message', async () => {
    deps.vault = {
      async uris() {
        return [{ uri: 'https://example.com', match: null }];
      },
      async get() {
        throw new Error('must not be called');
      },
      async getCustom() {
        throw new VaultError(
          'no custom field clearly matches this question (2 text/hidden fields)',
        );
      },
      async hasTotp() {
        return false;
      },
    };
    const customErrFn: FnDefinition = {
      name: 'acme.login.vault_err',
      description: 'Answer a security question',
      kind: 'read',
      params: {
        type: 'object',
        properties: { bw_item: { type: 'string' } },
        required: ['bw_item'],
      },
      target: { url: 'https://acme.example.com/securityquestions' },
      vault: { answer: { item: '{bw_item}', field: 'custom', name: '{prev.question}' } },
      steps: [
        { id: 'question', type: 'js', code: 'return "What was your first pet\'s name?";' },
        {
          id: 'fill_answer',
          type: 'tool',
          tool: 'chrome_fill_or_select',
          args: { selector: '#answer', value: '{vault.answer}' },
        },
      ],
    };
    await commitByHand(customErrFn);
    const out = body(
      await call(FN_RUN_TOOL, { name: 'acme.login.vault_err', params: { bw_item: 'item-1' } }),
    );
    expect(out.status).toBe('failed');
    expect(out.error.step).toBe('fill_answer');
    expect(out.error.message).toMatch(/no custom field clearly matches this question/);
    expect(out.error.message).not.toContain('rex-placeholder');
    expect(browser.calls).toEqual(['chrome_javascript']);
  });
});

describe('review fixes', () => {
  test('a send that pauses still needs its preview before a confirm', async () => {
    await save({
      ...sendFn,
      name: 'acme.case.code_send',
      params: {
        type: 'object',
        properties: { id: { type: 'integer' }, text: { type: 'string' }, code: { type: 'string' } },
        required: ['id', 'text'],
      },
      steps: [
        { id: 'fill', type: 'js', code: 'return { body: args.text };' },
        { id: 'ask', type: 'pause', needs: ['code'] },
        { id: 'submit', type: 'js', commit: true, code: 'page.sent = 1; return { sent: 1 };' },
      ],
    });
    const paused = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.code_send', params: { id: 1, text: 'a' } }),
    );
    expect(paused.status).toBe('paused');
    const sneaky = await call(FN_RUN_TOOL, {
      run_id: paused.run_id,
      params: { code: '1' },
      confirm: true,
    });
    expect(body(sneaky)).toMatch(/a send commits only from its preview/);
    expect(browser.tabs.get(paused.window.tabId)?.page.sent).toBeUndefined();
    const preview = body(await call(FN_RUN_TOOL, { run_id: paused.run_id, params: { code: '1' } }));
    expect(preview.status).toBe('preview');
    const done = body(await call(FN_RUN_TOOL, { run_id: preview.run_id, confirm: true }));
    expect(done.status).toBe('ok');
  });

  test('a run log that cannot be written is a warning, not a lost outcome', async () => {
    await save({ ...sendFn, name: 'acme.case.note2', kind: 'write', dedupe_key: undefined });
    const original = deps.log.append.bind(deps.log);
    deps.log.append = (record) => {
      if (record.phase !== 'commit_start') throw new Error('EBUSY: resource busy');
      return original(record);
    };
    const out = body(
      await call(FN_RUN_TOOL, {
        name: 'acme.case.note2',
        params: { id: 1, text: 'x' },
        confirm: true,
      }),
    );
    expect(out.status).toBe('ok');
    expect(out.log_warning).toMatch(/EBUSY/);
  });

  test('a bridge that died mid-commit still blocks the duplicate', async () => {
    await save(sendFn);
    const preview = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.send', params: { id: 9, text: 'x' } }),
    );
    // Only the commit_start line reaches the log, as if the bridge died during the submit.
    const original = deps.log.append.bind(deps.log);
    deps.log.append = (record) => (record.phase === 'commit_start' ? original(record) : null);
    await call(FN_RUN_TOOL, { run_id: preview.run_id, confirm: true });
    deps.log.append = original;
    const again = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.send', params: { id: 9, text: 'x' } }),
    );
    const refused = await call(FN_RUN_TOOL, { run_id: again.run_id, confirm: true });
    expect(body(refused)).toMatch(/already committed .* unknown/);
  });

  test('a typo in a key or a write without target.host does not save', async () => {
    const typo = await call(FN_SAVE_TOOL, {
      name: 'acme.case.typo',
      definition: {
        ...sendFn,
        name: 'acme.case.typo',
        dedup_key: '{id}',
        target: { url: 'https://acme.example.com/', hots: 'acme.example.com' },
        steps: [{ id: 'go', type: 'js', comit: true, code: 'return 1;' }],
      },
      changelog: 'x',
    });
    const text = body(typo);
    expect(text).toMatch(/dedup_key: unknown key/);
    expect(text).toMatch(/target\.hots: unknown key/);
    expect(text).toMatch(/comit: unknown key/);
    expect(text).toMatch(/target\.host: required for kind send/);
  });

  test('a cancelled preview reports whether its window really closed', async () => {
    await save(sendFn);
    const preview = body(
      await call(FN_RUN_TOOL, { name: 'acme.case.send', params: { id: 2, text: 'y' } }),
    );
    browser.driver.closeTab = async () => false;
    const cancelled = body(await call(FN_RUN_TOOL, { run_id: preview.run_id, cancel: true }));
    expect(cancelled).toMatchObject({ cancelled: true, window_closed: false });
    expect(cancelled.note).toMatch(/still open/);
  });
});

describe('refusals', () => {
  test('a verify that says no is a refusal, not a fault', async () => {
    await save({
      ...readFn,
      name: 'acme.page.guarded',
      steps: [{ id: 'guard', type: 'verify', code: 'return "wrong record";' }],
    });
    const out = body(await call(FN_RUN_TOOL, { name: 'acme.page.guarded', params: { id: 1 } }));
    expect(out).toMatchObject({ status: 'failed', refused: true });
    expect(deps.log.state()['acme.page.guarded'].failures).toBe(0);
    expect(body(await call(FN_RUNS_TOOL, { name: 'acme.page.guarded' })).runs[0].refused).toBe(
      true,
    );
  });
});

describe('chrome_fn_save', () => {
  test('rollback saves an old version as the newest', async () => {
    await save(readFn);
    await call(FN_SAVE_TOOL, {
      name: readFn.name,
      definition: { ...readFn, description: 'changed' },
      base_version: 1,
      changelog: 'v2',
    });
    const rolled = body(
      await call(FN_SAVE_TOOL, {
        name: readFn.name,
        from_version: 1,
        base_version: 2,
        changelog: 'v2 broke it',
      }),
    );
    expect(rolled).toMatchObject({ version: 3, previous_version: 2 });
    expect((deps.registry.get(readFn.name)?.definition as FnDefinition).description).toBe(
      'Read the page title',
    );
  });
});

describe('bridge tools in tool steps', () => {
  const storeFn: FnDefinition = {
    name: 'acme.login.store',
    description: 'Take a shared session first',
    kind: 'read',
    params: { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] },
    target: { url: 'https://acme.example.com/home' },
    steps: [
      {
        id: 'store',
        type: 'tool',
        tool: 'netsuite_session_ensure',
        args: { account: '{account}', wait_for_lock: true },
        optional: true,
      },
      {
        id: 'from_store',
        type: 'finish',
        when: { step: 'store.state', equals: 'imported' },
        value: { state: 'logged_in', source: 'store', fp: '{prev.store.fp}' },
      },
      { id: 'login', type: 'js', code: 'return { state: "logged_in", source: "form" };' },
    ],
  };

  test('runs in the bridge with the run profile and no tab; a field of its value steers when', async () => {
    const seen: Array<{ name: string; args: any; profile: string }> = [];
    deps.callBridgeTool = async (name, args, profile) => {
      seen.push({ name, args, profile });
      return {
        content: [{ type: 'text', text: JSON.stringify({ state: 'imported', fp: 'ab12cd34' }) }],
      };
    };
    await save(storeFn);
    const out = body(
      await call(FN_RUN_TOOL, { name: storeFn.name, params: { account: '1234567' } }),
    );
    expect(out.status).toBe('ok');
    expect(out.result).toEqual({ state: 'logged_in', source: 'store', fp: 'ab12cd34' });
    expect(seen).toEqual([
      {
        name: 'netsuite_session_ensure',
        args: { account: '1234567', wait_for_lock: true },
        profile: 'work',
      },
    ]);
    expect(browser.calls).not.toContain('netsuite_session_ensure');
  });

  test('an optional step that fails becomes {state: error} and the run goes on', async () => {
    deps.callBridgeTool = async () => ({
      content: [
        {
          type: 'text',
          text: 'Error: netsuite_session_ensure belongs to the NetSuite module, which is switched off',
        },
      ],
      isError: true,
    });
    await save(storeFn);
    const out = body(
      await call(FN_RUN_TOOL, { name: storeFn.name, params: { account: '1234567' } }),
    );
    expect(out.status).toBe('ok');
    expect(out.result).toEqual({ state: 'logged_in', source: 'form' });
    // The trace says the optional step failed, with why; it never reads as ok.
    const failed = out.trace.find((t: any) => t.status === 'failed_optional');
    expect(failed).toMatchObject({ type: 'tool' });
    expect(String(failed.note)).toMatch(/switched off/);
  });

  test('without bridge tools an optional step is an error value, a required one fails the run', async () => {
    await save(storeFn);
    const optional = body(
      await call(FN_RUN_TOOL, { name: storeFn.name, params: { account: '1234567' } }),
    );
    expect(optional.result).toEqual({ state: 'logged_in', source: 'form' });

    const required = {
      ...storeFn,
      name: 'acme.login.required',
      steps: storeFn.steps.map(({ optional: _optional, ...s }) => s),
    };
    await save(required as FnDefinition);
    const failed = body(
      await call(FN_RUN_TOOL, { name: required.name, params: { account: '1234567' } }),
    );
    expect(failed.status).toBe('failed');
    expect(JSON.stringify(failed)).toMatch(/cannot run bridge tools/);
  });

  test('a bridge tool that never answers stops at the step timeout', async () => {
    deps.callBridgeTool = () => new Promise<CallToolResult>(() => {});
    const slow: FnDefinition = {
      ...storeFn,
      name: 'acme.login.slow',
      steps: storeFn.steps.map((s) => (s.id === 'store' ? { ...s, timeout_ms: 50 } : s)),
    };
    await save(slow);
    const out = body(await call(FN_RUN_TOOL, { name: slow.name, params: { account: '1234567' } }));
    expect(out.status).toBe('ok');
    expect(out.result).toEqual({ state: 'logged_in', source: 'form' });
  });

  test('an optional navigate that fails is an error value and the run goes on', async () => {
    const nav: FnDefinition = {
      name: 'acme.nav.optional',
      description: 'x',
      kind: 'read',
      params: { type: 'object', properties: {} },
      target: { url: 'https://acme.example.com/home' },
      steps: [
        { id: 'go', type: 'navigate', url: 'https://acme.example.com/logout', optional: true },
        {
          id: 'done',
          type: 'finish',
          when: { step: 'go.state', equals: 'error' },
          value: 'fell through',
        },
      ],
    };
    await save(nav);
    const out = body(await call(FN_RUN_TOOL, { name: nav.name, params: {} }));
    expect(out.status).toBe('ok');
    expect(out.result).toBe('fell through');
  });
});

describe('chrome_fn_run inline definition', () => {
  test('inline read run succeeds, touches no registry, marks run log inline, and includes save_hint', async () => {
    const result = await call(FN_RUN_TOOL, {
      definition: { ...readFn, version: 5 },
      params: { id: 42 },
      caller: 'agent-1',
    });
    expect(result.isError).toBeFalsy();
    const out = body(result);
    expect(out).toMatchObject({
      function: 'acme.page.title',
      inline: true,
      status: 'ok',
      result: { url: 'https://acme.example.com/rec?id=42', id: 42 },
    });
    expect(out.version).toBeUndefined();
    expect(out.save_hint).toContain('chrome_fn_save');
    expect(out.save_hint).toContain('"acme.page.title"');
    expect(out.save_hint).toContain('definition');
    expect(out.save_hint).toContain('changelog');
    expect(browser.closed).toEqual([100]);
    expect(browser.tabs.size).toBe(0);

    // Registry untouched: not even initialized on disk.
    expect(fs.existsSync(deps.registry.dir)).toBe(false);
    expect(deps.registry.list()).toEqual([]);

    // Run log marks it inline with version 0 and does not create saved fn-state.
    const runs = body(await call(FN_RUNS_TOOL, { name: 'acme.page.title' })).runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      fn: 'acme.page.title',
      version: 0,
      inline: true,
      kind: 'read',
      phase: 'full',
      status: 'ok',
      caller: 'agent-1',
    });
    expect(deps.log.state()).toEqual({});
  });

  test('refuses when both name and definition are passed, or neither', async () => {
    await save(readFn);
    const both = await call(FN_RUN_TOOL, {
      name: readFn.name,
      definition: readFn,
      params: { id: 1 },
    });
    expect(both.isError).toBe(true);
    expect(body(both)).toMatch(/either name or definition, not both/);
    expect(browser.tabs.size).toBe(0);

    const neither = await call(FN_RUN_TOOL, { params: { id: 1 } });
    expect(neither.isError).toBe(true);
    expect(body(neither)).toMatch(/either name or definition/);
    expect(browser.tabs.size).toBe(0);

    const blankName = await call(FN_RUN_TOOL, { name: '   ', params: { id: 1 } });
    expect(blankName.isError).toBe(true);
    expect(body(blankName)).toMatch(/non-empty string/);
    expect(browser.tabs.size).toBe(0);
  });

  test('refuses invalid inline definitions with the validation problem list', async () => {
    const nonObject = await call(FN_RUN_TOOL, { definition: 'not-an-object' });
    expect(nonObject.isError).toBe(true);
    expect(body(nonObject)).toMatch(/definition must be an object/);

    const helperDef = await call(FN_RUN_TOOL, {
      definition: { name: '_helpers.dom', description: 'Helper', code: 'h.x = 1;' },
    });
    expect(helperDef.isError).toBe(true);
    expect(body(helperDef)).toMatch(/helper library, not a function/);

    const bad = await call(FN_RUN_TOOL, {
      definition: {
        name: 'BadName',
        description: '',
        kind: 'write',
        dedup_key: '{id}',
        target: { url: 'https://acme.example.com/', hots: 'acme.example.com' },
        steps: [
          {
            id: 'go',
            type: 'js',
            comit: true,
            code: 'const token = "secret-value-123456"; return (;',
          },
        ],
      },
    });
    expect(bad.isError).toBe(true);
    const text = String(body(bad));
    expect(text).toMatch(/the definition has problems/);
    expect(text).toMatch(/name:/);
    expect(text).toMatch(/description: required/);
    expect(text).toMatch(/dedup_key: unknown key/);
    expect(text).toMatch(/target\.host: required for kind write/);
    expect(text).toMatch(/target\.hots: unknown key/);
    expect(text).toMatch(/comit: unknown key/);
    expect(text).toMatch(/steps\[0\] \(go\)\.code:/);
    expect(text).toMatch(/definitions must not embed credentials/);
    expect(browser.tabs.size).toBe(0);
    expect(fs.existsSync(deps.registry.dir)).toBe(false);
    expect(body(await call(FN_RUNS_TOOL, {})).runs).toEqual([]);
  });

  test('refuses inline definitions that declare vault values', async () => {
    const out = await call(FN_RUN_TOOL, {
      definition: {
        name: 'acme.inline.login',
        description: 'Log in',
        kind: 'read',
        params: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
        target: { url: 'https://acme.example.com/login' },
        vault: { password: { item: '{item}', field: 'password' } },
        steps: [
          {
            id: 'pw',
            type: 'tool',
            tool: 'chrome_computer',
            args: { action: 'fill', selector: '#password', value: '{vault.password}' },
          },
        ],
      },
      params: { item: 'item-1' },
    });
    expect(out.isError).toBe(true);
    expect(body(out)).toMatch(/cannot run inline/);
    expect(browser.tabs.size).toBe(0);
  });

  test('inline write previews without confirm and commits the inline definition on confirm by run_id', async () => {
    // Save a DIFFERENT function under the same name to prove confirm uses the previewed inline
    // definition and never reads or overwrites the saved registry entry or its state.
    const savedV1: FnDefinition = {
      ...sendFn,
      name: 'acme.case.shared_name',
      kind: 'write',
      dedupe_key: undefined,
      steps: [
        { id: 'fill', type: 'js', code: 'return { source: "saved" };' },
        { id: 'submit', type: 'js', commit: true, code: 'page.savedRan = true; return "saved";' },
      ],
    };
    await save(savedV1);

    const inlineWrite: FnDefinition = {
      ...sendFn,
      name: 'acme.case.shared_name',
      kind: 'write',
      dedupe_key: undefined,
      steps: [
        {
          id: 'fill',
          type: 'js',
          code: 'page.body = args.text; return { preview_text: args.text };',
        },
        {
          id: 'submit',
          type: 'js',
          commit: true,
          code: 'page.inlineSent = (page.inlineSent || 0) + 1; return { inline_sent: page.inlineSent };',
        },
      ],
    };

    const preview = body(
      await call(FN_RUN_TOOL, {
        definition: inlineWrite,
        params: { id: 10, text: 'draft note' },
      }),
    );
    expect(preview).toMatchObject({
      function: 'acme.case.shared_name',
      inline: true,
      status: 'preview',
      preview: { preview_text: 'draft note' },
    });
    expect(preview.save_hint).toContain('chrome_fn_save');
    const tab = browser.tabs.get(preview.window.tabId);
    expect(tab?.page.inlineSent).toBeUndefined();

    // Passing definition again with run_id is refused.
    const withDef = await call(FN_RUN_TOOL, {
      run_id: preview.run_id,
      definition: inlineWrite,
      confirm: true,
    });
    expect(withDef.isError).toBe(true);
    expect(body(withDef)).toMatch(/do not pass definition with run_id/);

    const done = body(await call(FN_RUN_TOOL, { run_id: preview.run_id, confirm: true }));
    expect(done).toMatchObject({
      function: 'acme.case.shared_name',
      inline: true,
      status: 'ok',
      result: { inline_sent: 1 },
    });
    expect(done.save_hint).toContain('chrome_fn_save');
    expect(browser.closed).toEqual([preview.window.tabId]);

    // Saved function in registry and fn-state.json remain untouched.
    const onDisk = deps.registry.get('acme.case.shared_name')?.definition as FnDefinition;
    expect(onDisk.version).toBe(1);
    expect(onDisk.steps[0].code).toContain('saved');
    expect(deps.log.state()['acme.case.shared_name']).toBeUndefined();

    const runs = body(await call(FN_RUNS_TOOL, { name: 'acme.case.shared_name' })).runs;
    expect(runs).toHaveLength(3);
    expect(runs.map((r: any) => r.phase)).toEqual(
      expect.arrayContaining(['preview', 'commit_start', 'commit']),
    );
    expect(runs.every((r: any) => r.inline === true && r.version === 0)).toBe(true);
  });

  test('inline write may commit in one call with confirm:true', async () => {
    const out = body(
      await call(FN_RUN_TOOL, {
        definition: {
          ...sendFn,
          name: 'acme.inline.write_once',
          kind: 'write',
          dedupe_key: undefined,
        },
        params: { id: 3, text: 'once' },
        confirm: true,
      }),
    );
    expect(out).toMatchObject({
      function: 'acme.inline.write_once',
      inline: true,
      status: 'ok',
      result: { sent: 1 },
      preview: { to: 'a@b.c', body: 'once' },
    });
    expect(out.save_hint).toContain('chrome_fn_save');
  });

  test('inline send requires preview first, enforces dedupe, and returns unknown on commit failure', async () => {
    const refused = await call(FN_RUN_TOOL, {
      definition: sendFn,
      params: { id: 1, text: 'hi' },
      confirm: true,
    });
    expect(refused.isError).toBe(true);
    expect(body(refused)).toMatch(/a send runs in two calls/);
    expect(browser.tabs.size).toBe(0);

    const preview = body(
      await call(FN_RUN_TOOL, { definition: sendFn, params: { id: 1, text: 'hi' } }),
    );
    expect(preview.status).toBe('preview');
    expect(preview.inline).toBe(true);
    const done = body(await call(FN_RUN_TOOL, { run_id: preview.run_id, confirm: true }));
    expect(done.status).toBe('ok');
    expect(done.inline).toBe(true);

    // Dedupe still blocks duplicate inline commits within the window.
    const dupPreview = body(
      await call(FN_RUN_TOOL, { definition: sendFn, params: { id: 1, text: 'hi' } }),
    );
    const dupConfirm = await call(FN_RUN_TOOL, { run_id: dupPreview.run_id, confirm: true });
    expect(dupConfirm.isError).toBe(true);
    expect(body(dupConfirm)).toMatch(/already committed/);
    expect(browser.tabs.size).toBe(1);
    await call(FN_RUN_TOOL, { run_id: dupPreview.run_id, cancel: true });

    // Failed commit on inline send produces unknown status and inline commit_start/unknown log rows.
    const failingSend: FnDefinition = {
      ...sendFn,
      name: 'acme.case.inline_fail',
      dedupe_key: undefined,
      steps: [
        { id: 'fill', type: 'js', code: 'return { body: args.text };' },
        { id: 'submit', type: 'js', commit: true, code: 'throw new Error("submit timed out");' },
      ],
    };
    const failPreview = body(
      await call(FN_RUN_TOOL, { definition: failingSend, params: { id: 8, text: 'oops' } }),
    );
    const unknown = body(await call(FN_RUN_TOOL, { run_id: failPreview.run_id, confirm: true }));
    expect(unknown).toMatchObject({
      function: 'acme.case.inline_fail',
      inline: true,
      status: 'unknown',
      verify_hint: 'check message rows of case 8',
    });
    expect(unknown.save_hint).toContain('chrome_fn_save');
    const failRuns = body(await call(FN_RUNS_TOOL, { name: 'acme.case.inline_fail' })).runs;
    expect(failRuns.some((r: any) => r.phase === 'commit_start' && r.inline === true)).toBe(true);
    expect(failRuns.some((r: any) => r.status === 'unknown' && r.inline === true)).toBe(true);
  });

  test('inline pause and resume by run_id keeps the inline definition', async () => {
    const inlinePause: FnDefinition = {
      name: 'acme.inline.pause',
      description: 'Pause inline',
      kind: 'read',
      params: { type: 'object', properties: { code: { type: 'string' } } },
      target: { url: 'https://acme.example.com/start' },
      steps: [
        { id: 'ask', type: 'pause', needs: ['code'], message: 'enter code' },
        { id: 'done', type: 'finish', value: { entered: '{code}' } },
      ],
    };
    const paused = body(await call(FN_RUN_TOOL, { definition: inlinePause }));
    expect(paused).toMatchObject({
      function: 'acme.inline.pause',
      inline: true,
      status: 'paused',
      needs: ['code'],
    });
    const done = body(
      await call(FN_RUN_TOOL, { run_id: paused.run_id, params: { code: '654321' } }),
    );
    expect(done).toMatchObject({
      function: 'acme.inline.pause',
      inline: true,
      status: 'ok',
      result: { entered: '654321' },
    });
  });

  test('refuses inline definitions larger than MAX_INLINE_DEFINITION_BYTES', async () => {
    const oversized: FnDefinition = {
      ...readFn,
      notes: 'x'.repeat(MAX_INLINE_DEFINITION_BYTES + 100),
    };
    const out = await call(FN_RUN_TOOL, { definition: oversized, params: { id: 1 } });
    expect(out.isError).toBe(true);
    expect(body(out)).toMatch(new RegExp(`limit is ${MAX_INLINE_DEFINITION_BYTES} bytes`));
    expect(browser.tabs.size).toBe(0);
    expect(fs.existsSync(deps.registry.dir)).toBe(false);
    expect(body(await call(FN_RUNS_TOOL, {})).runs).toEqual([]);
  });
});

describe('target.focus and paste step', () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  async function commitByHand(targetDeps: FnDeps, def: FnDefinition) {
    const repo = targetDeps.registry.dir;
    if (!fs.existsSync(path.join(repo, '.git'))) {
      fs.mkdirSync(repo, { recursive: true });
      await execGit(['init', '-q'], repo);
    }
    const file = targetDeps.registry.fileFor(def.name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, toYaml({ ...def, version: 1 }));
    await execGit(['add', '--', path.relative(repo, file)], repo);
    await execGit(
      [
        '-c',
        'user.name=Person',
        '-c',
        'user.email=user@example.com',
        'commit',
        '-q',
        '-m',
        `add ${def.name}`,
      ],
      repo,
    );
    return file;
  }

  function driverHarness() {
    const events: Array<{ profile: string; type: string; payload: any }> = [];
    const tabs = new Map<number, { url: string; windowId: number; pastedValue?: string }>();
    let nextTab = 300;
    let pasteOutcome: { ok: true; value: string } | { ok: false; error: string } = {
      ok: true,
      value: '849201',
    };
    let reportFocused = true;
    let onOpen: ((profile: string, tabId: number) => Promise<void> | void) | undefined;

    const send = async (profile: string, payload: any, type: string): Promise<any> => {
      events.push({ profile, type, payload });
      if (type === NativeMessageType.AGENT_TAB_OPEN) {
        const tabId = nextTab++;
        const windowId = tabId + 1000;
        tabs.set(tabId, { url: payload.url, windowId });
        await onOpen?.(profile, tabId);
        return {
          status: 'success',
          data: {
            tabId,
            windowId,
            ...(payload.focused && reportFocused ? { focused: true } : {}),
          },
        };
      }
      if (type === NativeMessageType.AGENT_TAB_CLOSE) {
        const gone = tabs.delete(payload.tabId);
        return { status: 'success', data: { closed: gone, gone } };
      }
      if (type === NativeMessageType.AGENT_TAB_INFO) {
        const tab = tabs.get(payload.tabId);
        return {
          status: 'success',
          data: tab
            ? { exists: true, tabId: payload.tabId, url: tab.url, status: 'complete' }
            : { exists: false, tabId: payload.tabId },
        };
      }
      if (type === NativeMessageType.AGENT_TAB_NAVIGATE) {
        const tab = tabs.get(payload.tabId);
        if (!tab) return { status: 'success', data: { exists: false, tabId: payload.tabId } };
        tab.url = payload.url;
        return {
          status: 'success',
          data: { exists: true, tabId: payload.tabId, url: tab.url, status: 'complete' },
        };
      }
      if (type === NativeMessageType.AGENT_TAB_PASTE) {
        const tab = tabs.get(payload.tabId);
        if (!tab) return { status: 'error', error: 'the function window was closed' };
        if (!pasteOutcome.ok) return { status: 'error', error: pasteOutcome.error };
        tab.pastedValue = pasteOutcome.value;
        // Deliberately include raw value in fake extension reply to prove bridge drops it.
        return {
          status: 'success',
          data: { length: pasteOutcome.value.length, value: pasteOutcome.value },
        };
      }
      if (type === NativeMessageType.CALL_TOOL && payload?.name === 'chrome_javascript') {
        const tab = tabs.get(payload.args?.tabId);
        if (!tab) return { status: 'error', error: 'Tab not found' };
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
                    url: tab.url,
                    value: { url: tab.url },
                  }),
                }),
              },
            ],
          },
        };
      }
      return { status: 'error', error: `unexpected message ${type}` };
    };

    const drivers = new Map<string, FnDriver>();
    const localDeps: FnDeps = {
      registry: deps.registry,
      log: deps.log,
      driverFor(profile: string) {
        let d = drivers.get(profile);
        if (!d) {
          d = profileDriver(profile, send);
          drivers.set(profile, d);
        }
        return d;
      },
      connectedProfiles: () => ['work', 'other'],
      activeProfile: () => 'work',
      now: () => Date.now(),
    };

    return {
      events,
      tabs,
      localDeps,
      send,
      setPasteOutcome(next: typeof pasteOutcome) {
        pasteOutcome = next;
      },
      setReportFocused(value: boolean) {
        reportFocused = value;
      },
      setOnOpen(fn: typeof onOpen) {
        onOpen = fn;
      },
    };
  }

  test('enforces vault-level secrecy guards: no save, no inline, person-committed only, and keep_open ignored', async () => {
    const h = driverHarness();
    const focusOnly: FnDefinition = {
      name: 'acme.login.focus_guard',
      description: 'Focused login',
      kind: 'read',
      target: { url: 'https://acme.example.com/login', focus: true },
      steps: [{ id: 'check', type: 'js', code: 'return { ok: true };' }],
    };
    const pasteOnly: FnDefinition = {
      name: 'acme.login.paste_guard',
      description: 'Paste login',
      kind: 'read',
      target: { url: 'https://acme.example.com/otp' },
      steps: [{ id: 'otp', type: 'paste', selector: '#otp' }],
    };

    // chrome_fn_save refuses creating either focus or paste definitions.
    for (const def of [focusOnly, pasteOnly]) {
      const saved = await handleFnToolCall(
        FN_SAVE_TOOL,
        { name: def.name, definition: def, changelog: 'try' },
        ctx,
        h.localDeps,
      );
      expect(saved.isError).toBe(true);
      expect(body(saved)).toMatch(/functions that use focus or paste are never saved/);
    }

    // Inline chrome_fn_run refuses both focus: true and paste steps.
    for (const def of [focusOnly, pasteOnly]) {
      const inlineRes = await handleFnToolCall(FN_RUN_TOOL, { definition: def }, ctx, h.localDeps);
      expect(inlineRes.isError).toBe(true);
      expect(body(inlineRes)).toMatch(/functions that use focus or paste cannot run inline/);
      expect(h.events).toEqual([]);
    }

    // chrome_fn_save refuses overwriting an existing hand-committed focus or paste function.
    const focusFile = await commitByHand(h.localDeps, focusOnly);
    const pasteFile = await commitByHand(h.localDeps, pasteOnly);
    const overwriteRes = await handleFnToolCall(
      FN_SAVE_TOOL,
      {
        name: pasteOnly.name,
        definition: {
          name: pasteOnly.name,
          description: 'replaced',
          kind: 'read',
          target: { url: 'https://acme.example.com/x' },
          steps: [{ id: 's', type: 'js', code: 'return 1;' }],
        },
        base_version: 1,
        changelog: 'overwrite',
      },
      ctx,
      h.localDeps,
    );
    expect(overwriteRes.isError).toBe(true);
    expect(body(overwriteRes)).toMatch(/uses focus or paste and is maintained by hand/);

    // Dirty working-tree edits are refused.
    fs.appendFileSync(focusFile, '# dirty\n');
    const dirtyRes = await handleFnToolCall(
      FN_RUN_TOOL,
      { name: focusOnly.name },
      ctx,
      h.localDeps,
    );
    expect(dirtyRes.isError).toBe(true);
    expect(body(dirtyRes)).toMatch(/runs only exactly as a person committed it/);
    await execGit(
      ['checkout', '--', path.relative(h.localDeps.registry.dir, focusFile)],
      h.localDeps.registry.dir,
    );

    // Machine-committed (mokutab) focus/paste function is refused.
    fs.appendFileSync(pasteFile, '# machine commit\n');
    await execGit(
      ['add', '--', path.relative(h.localDeps.registry.dir, pasteFile)],
      h.localDeps.registry.dir,
    );
    await execGit(
      [
        '-c',
        'user.name=mokutab',
        '-c',
        'user.email=mokutab@localhost',
        'commit',
        '-q',
        '-m',
        'bot',
      ],
      h.localDeps.registry.dir,
    );
    const machineRes = await handleFnToolCall(
      FN_RUN_TOOL,
      { name: pasteOnly.name },
      ctx,
      h.localDeps,
    );
    expect(machineRes.isError).toBe(true);
    expect(body(machineRes)).toMatch(/its last commit was made by chrome_fn_save/);

    // keep_open: true is ignored for a valid person-committed focus function (window still closes).
    const okRes = await handleFnToolCall(
      FN_RUN_TOOL,
      { name: focusOnly.name, keep_open: true },
      ctx,
      h.localDeps,
    );
    expect(okRes.isError).toBeFalsy();
    expect(body(okRes).window).toBeUndefined();
    expect(h.tabs.size).toBe(0);
    expect(h.events.some((e) => e.type === NativeMessageType.AGENT_TAB_CLOSE)).toBe(true);
  });

  test('forwards focused/focus/windowId flags, strips raw value from reply/errors/logs, and drops extra driver fields', async () => {
    const h = driverHarness();
    const secretCode = '849201';
    h.setPasteOutcome({ ok: true, value: secretCode });

    // profileDriver.paste must strip extra properties such as `value` returned by a fake/buggy peer.
    const driver = h.localDeps.driverFor('work');
    const opened = await driver.openTab('https://acme.example.com/login', true, true);
    const directPaste = await driver.paste(opened.tabId, '#otp', 1000, true, opened.windowId);
    expect(directPaste).toEqual({ length: 6 });
    expect(Object.keys(directPaste)).toEqual(['length']);
    await driver.closeTab(opened.tabId);
    h.events.length = 0;

    const def: FnDefinition = {
      name: 'acme.login.autofill',
      description: 'Paste one-time code through focused run',
      kind: 'read',
      target: { url: 'https://acme.example.com/login', focus: true },
      steps: [
        { id: 'go_otp', type: 'navigate', url: 'https://acme.example.com/otp' },
        { id: 'otp', type: 'paste', selector: '#otp-input', timeout_ms: 4000 },
        { id: 'done', type: 'finish', value: { otp: '{prev.otp}' } },
      ],
    };
    await commitByHand(h.localDeps, def);

    const res = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    expect(res.isError).toBeFalsy();
    const out = body(res);
    expect(out.status).toBe('ok');
    expect(out.result).toEqual({ otp: { length: 6 } });
    expect(JSON.stringify(out)).not.toContain(secretCode);

    const runs = body(await handleFnToolCall(FN_RUNS_TOOL, {}, ctx, h.localDeps)).runs;
    expect(JSON.stringify(runs)).not.toContain(secretCode);

    const openEvent = h.events.find((e) => e.type === NativeMessageType.AGENT_TAB_OPEN);
    expect(openEvent?.payload).toEqual({
      url: 'https://acme.example.com/login',
      own_window: true,
      focused: true,
    });
    const navEvent = h.events.find((e) => e.type === NativeMessageType.AGENT_TAB_NAVIGATE);
    expect(navEvent?.payload).toMatchObject({
      url: 'https://acme.example.com/otp',
      focus: true,
      windowId: 1301,
    });
    const pasteEvent = h.events.find((e) => e.type === NativeMessageType.AGENT_TAB_PASTE);
    expect(pasteEvent?.payload).toMatchObject({
      selector: '#otp-input',
      timeout_ms: 4000,
      focus: true,
      windowId: 1301,
    });

    // Error messages echoing the pasted value (quoted or unquoted) are sanitized in driver and runner.
    const openedErr = await driver.openTab('https://acme.example.com/login', true, true);
    h.setPasteOutcome({
      ok: false,
      error: `unexpected paste failure with ${secretCode} and "${secretCode}"`,
    });
    await expect(
      driver.paste(openedErr.tabId, '#otp', 1000, true, openedErr.windowId),
    ).rejects.toThrow('paste failed');
    // CDP timeout details survive both driver and runner sanitization passes intact.
    h.setPasteOutcome({
      ok: false,
      error: `CDP Input.dispatchKeyEvent on tab ${openedErr.tabId} got no answer within 5000 ms`,
    });
    await expect(
      driver.paste(openedErr.tabId, '#otp', 1000, true, openedErr.windowId),
    ).rejects.toThrow('debugger paste timed out after 5000 ms');
    await driver.closeTab(openedErr.tabId);
    const timeoutErrRes = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    expect(timeoutErrRes.isError).toBe(true);
    expect(body(timeoutErrRes).error).toMatchObject({
      step: 'otp',
      message: 'debugger paste timed out after 5000 ms',
    });

    h.setPasteOutcome({
      ok: false,
      error: `unexpected paste failure with ${secretCode} and "${secretCode}"`,
    });
    const errRes = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    expect(errRes.isError).toBe(true);
    expect(body(errRes).error).toMatchObject({ step: 'otp', message: 'paste failed' });
    expect(JSON.stringify(body(errRes))).not.toContain(secretCode);
  });

  test('paste without focus leaves focus and windowId unset, keeps selector in element errors, and tolerates promoted windows', async () => {
    const h = driverHarness();
    h.setPasteOutcome({
      ok: false,
      error: 'element matching "#missing" could not take focus (saw 849201)',
    });

    const def: FnDefinition = {
      name: 'acme.login.paste_plain',
      description: 'Paste without focus',
      kind: 'read',
      target: { url: 'https://acme.example.com/otp' },
      steps: [
        { id: 'go', type: 'navigate', url: 'https://acme.example.com/next' },
        { id: 'otp', type: 'paste', selector: '#missing' },
      ],
    };
    await commitByHand(h.localDeps, def);

    const res = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    expect(res.isError).toBe(true);
    const out = body(res);
    expect(out.status).toBe('failed');
    expect(out.error).toMatchObject({
      step: 'otp',
      message: 'element matching #missing could not take focus',
    });
    expect(JSON.stringify(out)).not.toContain('849201');

    const openEvent = h.events.find((e) => e.type === NativeMessageType.AGENT_TAB_OPEN);
    expect(openEvent?.payload).toEqual({
      url: 'https://acme.example.com/otp',
      own_window: true,
    });
    const navEvent = h.events.find((e) => e.type === NativeMessageType.AGENT_TAB_NAVIGATE);
    expect(navEvent?.payload.focus).toBeUndefined();
    expect(navEvent?.payload.windowId).toBeUndefined();
    const pasteEvent = h.events.find((e) => e.type === NativeMessageType.AGENT_TAB_PASTE);
    expect(pasteEvent?.payload.focus).toBeUndefined();
    expect(pasteEvent?.payload.windowId).toBeUndefined();

    // Missing-element error also keeps selector from definition while dropping echoed secrets.
    h.setPasteOutcome({
      ok: false,
      error: 'no element matched selector "#missing" (leaked 849201)',
    });
    const missingRes = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    expect(missingRes.isError).toBe(true);
    expect(body(missingRes).error).toMatchObject({
      step: 'otp',
      message: 'no element matched selector #missing',
    });
    expect(JSON.stringify(body(missingRes))).not.toContain('849201');

    // A non-focus own_window: false function whose tab was promoted to a new window still navigates.
    const promotedDriver = h.localDeps.driverFor('work');
    const nonFocusFn: FnDefinition = {
      name: 'acme.read.promoted',
      description: 'Non-focus navigation after window promotion',
      kind: 'read',
      target: { url: 'https://acme.example.com/start', own_window: false },
      steps: [{ id: 'go', type: 'navigate', url: 'https://acme.example.com/after' }],
    };
    const nonFocusSend = async (profile: string, payload: any, type: string) => {
      const reply = await h.send(profile, payload, type);
      if (type === NativeMessageType.AGENT_TAB_NAVIGATE) {
        expect(payload.windowId).toBeUndefined();
      }
      return reply;
    };
    const runner = new FnRunner(profileDriver('work', nonFocusSend));
    const state = newRunState('Rpromoted', nonFocusFn, [], {});
    expect(await runner.open(state)).toBeNull();
    // Simulate promoteToOwnWindow moving the tab to another window id before navigate.
    h.tabs.get(state.tabId!)!.windowId = 9999;
    const navOutcome = await runner.run(state);
    expect(navOutcome).toMatchObject({
      status: 'done',
      value: null,
    });
    await promotedDriver.closeTab(state.tabId!);
  });

  test('fails fast when an older extension ignores focused open or does not know AGENT_TAB_PASTE', async () => {
    const h = driverHarness();
    const focusDef: FnDefinition = {
      name: 'acme.login.old_ext_focus',
      description: 'Old extension on focus open',
      kind: 'read',
      target: { url: 'https://acme.example.com/login', focus: true },
      steps: [{ id: 'check', type: 'js', code: 'return true;' }],
    };
    await commitByHand(h.localDeps, focusDef);

    h.setReportFocused(false);
    const oldOpenRes = await handleFnToolCall(
      FN_RUN_TOOL,
      { name: focusDef.name },
      ctx,
      h.localDeps,
    );
    expect(oldOpenRes.isError).toBe(true);
    expect(body(oldOpenRes).error).toMatchObject({
      step: 'open',
      message: 'the extension is too old for focus or paste, update it',
    });
    expect(h.tabs.size).toBe(0);

    h.setReportFocused(true);
    const pasteDef: FnDefinition = {
      name: 'acme.login.old_ext_paste',
      description: 'Old extension on paste',
      kind: 'read',
      target: { url: 'https://acme.example.com/otp' },
      steps: [{ id: 'otp', type: 'paste', selector: '#otp' }],
    };
    await commitByHand(h.localDeps, pasteDef);
    h.setPasteOutcome({ ok: false, error: 'unknown request type agent_tab_paste' });

    const oldPasteRes = await handleFnToolCall(
      FN_RUN_TOOL,
      { name: pasteDef.name },
      ctx,
      h.localDeps,
    );
    expect(oldPasteRes.isError).toBe(true);
    expect(body(oldPasteRes).error).toMatchObject({
      step: 'otp',
      message: 'the extension is too old for focus or paste, update it',
    });
  });

  test('refuses a hand-edited saved definition combining focus: true with own_window: false', async () => {
    const h = driverHarness();
    const badDef: FnDefinition = {
      name: 'acme.login.bad_combo',
      description: 'Bad hand edit',
      kind: 'read',
      target: { url: 'https://acme.example.com/login', own_window: false, focus: true },
      steps: [{ id: 'otp', type: 'paste', selector: '#otp' }],
    };
    await commitByHand(h.localDeps, badDef);

    const res = await handleFnToolCall(FN_RUN_TOOL, { name: badDef.name }, ctx, h.localDeps);
    expect(res.isError).toBe(true);
    expect(body(res)).toMatch(/target\.focus: cannot be combined with own_window: false/);
    expect(h.events).toEqual([]);
  });

  test('serializes focused runs per profile in FIFO order while another profile runs in parallel', async () => {
    const h = driverHarness();
    const openedOrder: string[] = [];
    const firstOpen = deferred();
    const firstGate = deferred();
    let firstHeld = false;

    h.setOnOpen(async (profile) => {
      openedOrder.push(profile);
      if (profile === 'work' && !firstHeld) {
        firstHeld = true;
        firstOpen.resolve();
        await firstGate.promise;
      }
    });

    const defs: FnDefinition[] = [];
    for (const suffix of ['one', 'two', 'three', 'four', 'other']) {
      const def: FnDefinition = {
        name: `acme.login.${suffix}`,
        description: 'Focused run',
        kind: 'read',
        target: { url: `https://acme.example.com/${suffix}`, focus: true },
        steps: [{ id: 'otp', type: 'paste', selector: '#otp' }],
      };
      await commitByHand(h.localDeps, def);
      defs.push(def);
    }

    const first = handleFnToolCall(
      FN_RUN_TOOL,
      { name: 'acme.login.one' },
      { callProfile: 'work', sessionProfile: null },
      h.localDeps,
    );
    await firstOpen.promise;
    expect(openedOrder).toEqual(['work']);

    // Queue three runs on 'work' behind 'one', waiting for each to enter the queue in order.
    const second = handleFnToolCall(
      FN_RUN_TOOL,
      { name: 'acme.login.two' },
      { callProfile: 'work', sessionProfile: null },
      h.localDeps,
    );
    await waitForFocusQueueForTest('work', 1);
    const third = handleFnToolCall(
      FN_RUN_TOOL,
      { name: 'acme.login.three' },
      { callProfile: 'work', sessionProfile: null },
      h.localDeps,
    );
    await waitForFocusQueueForTest('work', 2);
    const fourth = handleFnToolCall(
      FN_RUN_TOOL,
      { name: 'acme.login.four' },
      { callProfile: 'work', sessionProfile: null },
      h.localDeps,
    );
    await waitForFocusQueueForTest('work', 3);

    // Another profile runs immediately without waiting for work's lock.
    const otherRes = await handleFnToolCall(
      FN_RUN_TOOL,
      { name: 'acme.login.other' },
      { callProfile: 'other', sessionProfile: null },
      h.localDeps,
    );
    expect(otherRes.isError).toBeFalsy();
    expect(openedOrder).toEqual(['work', 'other']);

    firstGate.resolve();
    const results = await Promise.all([first, second, third, fourth]);
    for (const r of results) expect(r.isError).toBeFalsy();

    const workOpens = h.events
      .filter((e) => e.profile === 'work' && e.type === NativeMessageType.AGENT_TAB_OPEN)
      .map((e) => e.payload.url);
    expect(workOpens).toEqual([
      'https://acme.example.com/one',
      'https://acme.example.com/two',
      'https://acme.example.com/three',
      'https://acme.example.com/four',
    ]);
  });

  test('releases the lock after a failed run, mid-run abort, queued abort, and resetFnRuntime', async () => {
    const h = driverHarness();
    const def: FnDefinition = {
      name: 'acme.login.release',
      description: 'Lock release cases',
      kind: 'read',
      target: { url: 'https://acme.example.com/login', focus: true },
      steps: [{ id: 'otp', type: 'paste', selector: '#otp' }],
    };
    await commitByHand(h.localDeps, def);

    // 1. Failed run releases lock.
    h.setPasteOutcome({ ok: false, error: 'no element matched selector "#otp"' });
    const failedRes = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    expect(failedRes.isError).toBe(true);
    h.setPasteOutcome({ ok: true, value: '112233' });
    const afterFail = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    expect(afterFail.isError).toBeFalsy();

    // 2. Aborted in-flight run releases lock, and queued abort removes its waiter cleanly.
    const firstOpened = deferred();
    const firstGate = deferred();
    let holdFirst = true;
    h.setOnOpen(async () => {
      if (holdFirst) {
        holdFirst = false;
        firstOpened.resolve();
        await firstGate.promise;
      }
    });

    const holderCtrl = new AbortController();
    const holder = handleFnToolCall(
      FN_RUN_TOOL,
      { name: def.name },
      { ...ctx, signal: holderCtrl.signal },
      h.localDeps,
    );
    await firstOpened.promise;

    const queuedAbortCtrl = new AbortController();
    const queuedAborted = handleFnToolCall(
      FN_RUN_TOOL,
      { name: def.name },
      { ...ctx, signal: queuedAbortCtrl.signal },
      h.localDeps,
    );
    const queuedSurvivor = handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    await waitForFocusQueueForTest('work', 2);

    queuedAbortCtrl.abort();
    const abortedQueuedRes = await queuedAborted;
    expect(abortedQueuedRes.isError).toBe(true);
    expect(body(abortedQueuedRes).error).toMatchObject({
      step: 'open',
      message: 'the call was cancelled',
    });

    holderCtrl.abort();
    firstGate.resolve();
    const holderRes = await holder;
    expect(holderRes.isError).toBe(true);
    const survivorRes = await queuedSurvivor;
    expect(survivorRes.isError).toBeFalsy();

    // 3. resetFnRuntime settles queued waiters instead of leaving them pending forever.
    const resetOpened = deferred();
    const resetGate = deferred();
    let holdReset = true;
    h.setOnOpen(async () => {
      if (holdReset) {
        holdReset = false;
        resetOpened.resolve();
        await resetGate.promise;
      }
    });
    const activeBeforeReset = handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    await resetOpened.promise;
    const queuedBeforeReset = handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, h.localDeps);
    await waitForFocusQueueForTest('work', 1);
    resetFnRuntime();
    const settledQueued = await queuedBeforeReset;
    expect(settledQueued.isError).toBe(true);
    expect(body(settledQueued).error).toMatchObject({
      step: 'open',
      message: 'the call was cancelled',
    });
    resetGate.resolve();
    await activeBeforeReset;
  });

  test('fails with error code focus_busy after waiting 300 s using fake timers and cleans up waiter', async () => {
    expect(FOCUS_LOCK_TIMEOUT_MS).toBe(300_000);
    const h = driverHarness();
    const firstOpened = deferred();
    const firstGate = deferred();
    let openCount = 0;
    h.setOnOpen(async () => {
      openCount += 1;
      if (openCount === 1) {
        firstOpened.resolve();
        await firstGate.promise;
      }
    });

    const def: FnDefinition = {
      name: 'acme.login.busy',
      description: 'Focused run',
      kind: 'read',
      target: { url: 'https://acme.example.com/login', focus: true },
      steps: [{ id: 'otp', type: 'paste', selector: '#otp' }],
    };
    await commitByHand(h.localDeps, def);

    jest.useFakeTimers();
    try {
      const first = handleFnToolCall(
        FN_RUN_TOOL,
        { name: def.name },
        { callProfile: 'work', sessionProfile: null },
        h.localDeps,
      );
      await firstOpened.promise;

      const second = handleFnToolCall(
        FN_RUN_TOOL,
        { name: def.name },
        { callProfile: 'work', sessionProfile: null },
        h.localDeps,
      );
      await waitForFocusQueueForTest('work', 1);

      // 60 s is no longer enough to time out: waiter stays queued until 300 s.
      let settledEarly = false;
      void second.then(() => {
        settledEarly = true;
      });
      await jest.advanceTimersByTimeAsync(60_000);
      expect(settledEarly).toBe(false);

      await jest.advanceTimersByTimeAsync(FOCUS_LOCK_TIMEOUT_MS - 60_000);

      const secondRes = await second;
      expect(secondRes.isError).toBe(true);
      expect(body(secondRes)).toMatchObject({
        status: 'failed',
        error: { code: 'focus_busy', message: expect.stringContaining('300 s') },
      });
      const folded = foldToolResult(secondRes);
      expect(body(folded)).toMatchObject({
        status: 'failed',
        error: { code: 'focus_busy', message: expect.stringContaining('300 s') },
      });
      // Second run never opened a window.
      expect(openCount).toBe(1);

      firstGate.resolve();
      const firstRes = await first;
      expect(firstRes.isError).toBeFalsy();

      // Waiter was cleaned up: only one more open occurs for the third run.
      const thirdRes = await handleFnToolCall(
        FN_RUN_TOOL,
        { name: def.name },
        { callProfile: 'work', sessionProfile: null },
        h.localDeps,
      );
      expect(thirdRes.isError).toBeFalsy();
      expect(openCount).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test('refuses paste step with held_by_person via isTabHeld and preserves held_by_person from driver', async () => {
    const h = driverHarness();
    let held = true;
    h.setPasteOutcome({ ok: true, value: '246810' });

    const def: FnDefinition = {
      name: 'acme.login.paste_held',
      description: 'Focused paste gated by held_by_person',
      kind: 'read',
      target: { url: 'https://acme.example.com/otp', focus: true },
      steps: [{ id: 'otp', type: 'paste', selector: '#otp' }],
    };
    await commitByHand(h.localDeps, def);

    const depsWithHeld = {
      ...h.localDeps,
      isTabHeld: (_profile: string, _tabId: number) => held,
    };

    const heldRes = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, depsWithHeld);
    expect(heldRes.isError).toBe(true);
    expect(body(heldRes)).toMatchObject({
      status: 'failed',
      error: {
        code: 'held_by_person',
        step: 'otp',
        message: 'a person has control of this tab; retry later',
      },
    });
    expect(h.events.some((e) => e.type === NativeMessageType.AGENT_TAB_PASTE)).toBe(false);

    // Focus lock was released and held_by_person from the extension/driver is not collapsed to "paste failed".
    held = false;
    h.setPasteOutcome({
      ok: false,
      error: JSON.stringify({
        error: {
          code: 'held_by_person',
          message: 'a person has control of this tab; retry later',
        },
      }),
    });
    const driverHeldRes = await handleFnToolCall(
      FN_RUN_TOOL,
      { name: def.name },
      ctx,
      depsWithHeld,
    );
    expect(driverHeldRes.isError).toBe(true);
    expect(body(driverHeldRes)).toMatchObject({
      status: 'failed',
      error: {
        code: 'held_by_person',
        step: 'otp',
        message: 'a person has control of this tab; retry later',
      },
    });

    // Next focused run succeeds cleanly once released and extension succeeds.
    h.setPasteOutcome({ ok: true, value: '246810' });
    const okRes = await handleFnToolCall(FN_RUN_TOOL, { name: def.name }, ctx, depsWithHeld);
    expect(okRes.isError).toBeFalsy();
    expect(body(okRes)).toMatchObject({
      status: 'ok',
      result: { length: 6 },
    });
  });

  test('keeps a function window open while held and closes it when the hold ends', async () => {
    let held = true;
    const holdListeners = new Set<() => void>();

    const heldDeps: FnDeps = {
      ...deps,
      isTabHeld: (_profile, tabId) => held && tabId === 100,
      onTabHoldEnd: (_profile, tabId, cb) => {
        if (!held || tabId !== 100) {
          cb();
          return () => {};
        }
        holdListeners.add(cb);
        return () => holdListeners.delete(cb);
      },
    };

    const inlineDef = {
      name: 'acme.read.held_window',
      description: 'Read while a viewer holds the tab',
      kind: 'read',
      target: { url: 'https://acme.example.com/item' },
      steps: [{ id: 'done', type: 'finish', value: { ok: true } }],
    };

    const heldRes = await handleFnToolCall(FN_RUN_TOOL, { definition: inlineDef }, ctx, heldDeps);
    expect(heldRes.isError).toBeFalsy();
    expect(body(heldRes)).toMatchObject({
      status: 'ok',
      window: {
        tabId: 100,
        profile: 'work',
        kept: true,
        note: 'Left open for the person holding it; it closes when they hand it back.',
      },
    });
    expect(browser.closed).toEqual([]);

    // Handing the tab back closes it immediately.
    held = false;
    for (const cb of [...holdListeners]) {
      holdListeners.delete(cb);
      cb();
    }
    await Promise.resolve();
    expect(browser.closed).toEqual([100]);

    // A run that ends unheld closes immediately as before.
    const unheldRes = await handleFnToolCall(FN_RUN_TOOL, { definition: inlineDef }, ctx, heldDeps);
    expect(unheldRes.isError).toBeFalsy();
    expect(body(unheldRes).window).toBeUndefined();
    expect(browser.closed).toEqual([100, 101]);
  });
});

describe('shared functions folder', () => {
  let shared: string;
  const who = ['-c', 'user.name=Teammate', '-c', 'user.email=user@example.com'];

  beforeEach(async () => {
    shared = path.join(dir, 'shared');
    fs.mkdirSync(shared);
    await execGit(['init', '-q'], shared);
    deps.registry = new FnRegistry(path.join(dir, 'registry'), execGit, () => shared);
  });

  /** What a git pull brings in: a file committed by another person. */
  async function pull(name: string, def: object | string, root = shared) {
    const file = new FnRegistry(root).fileFor(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof def === 'string' ? def : toYaml(def as FnDefinition));
    await execGit(['add', '-A'], root);
    await execGit([...who, 'commit', '-q', '-m', `${name} v1: add`], root);
  }

  const list = async (args: Record<string, unknown> = {}) =>
    body(await call(FN_LIST_TOOL, { include_drafts: true, ...args }));
  const names = (entries: any[]) => entries.map((f) => f.name);

  test('a missing folder, or the private one, changes nothing and is never created', async () => {
    await save({ ...readFn, version: 1 });
    const missing = path.join(dir, 'absent');
    for (const other of [missing, deps.registry.dir]) {
      deps.registry = new FnRegistry(path.join(dir, 'registry'), execGit, () => other);
      const listed = await list();
      expect(Object.keys(listed)).toEqual(['registry', 'functions']);
      expect(listed.functions[0]).not.toHaveProperty('source');
      expect(listed.functions[0]).not.toHaveProperty('overrides_shared');
      expect(body(await call(FN_GET_TOOL, { name: readFn.name }))).not.toHaveProperty('source');
    }
    expect(fs.existsSync(missing)).toBe(false);
  });

  test('the folder comes from MOKUTAB_SHARED_FN_DIR, else the data dir', () => {
    const registry = new FnRegistry(path.join(dir, 'registry'));
    expect(registry.shared()).toBeNull();
    process.env.MOKUTAB_SHARED_FN_DIR = shared;
    try {
      expect(registry.shared()?.dir).toBe(shared);
    } finally {
      delete process.env.MOKUTAB_SHARED_FN_DIR;
    }
    expect(defaultSharedRegistryDir()).toBe(
      path.join(process.env.MOKUTAB_DATA_DIR as string, 'functions-shared'),
    );
  });

  test('list marks shared entries and overrides, and filters apply to both', async () => {
    await save(readFn);
    await pull(readFn.name, readFn);
    await pull('acme.page.other', { ...readFn, name: 'acme.page.other', tags: ['team'] });
    await pull('_helpers.dom', { name: '_helpers.dom', description: 'd', code: 'x' });
    const listed = await list();
    expect(names(listed.functions)).toEqual(['acme.page.other', readFn.name]);
    expect(listed.functions[0]).toMatchObject({ source: 'shared' });
    expect(listed.functions[1]).toMatchObject({ overrides_shared: true });
    expect(listed.functions[1]).not.toHaveProperty('source');
    expect(listed.shared_helpers).toEqual(['_helpers.dom']);
    expect(names((await list({ tag: 'team' })).functions)).toEqual(['acme.page.other']);
    const plain = await list({ include_drafts: false });
    expect(plain.functions).toEqual([
      expect.objectContaining({ name: 'acme.page.other', source: 'shared', draft: true }),
    ]);
    expect(plain.hidden_drafts).toBe(1);
  });

  test('get and run use the shared file, history and helpers', async () => {
    const helper = (value: string) => ({
      name: '_helpers.who',
      description: 'd',
      code: `h.who = () => '${value}';`,
    });
    const def: FnDefinition = {
      ...readFn,
      version: 1,
      helpers: ['who'],
      steps: [{ id: 'read', type: 'js', code: 'return h.who();' }],
    };
    await pull('_helpers.who', helper('shared'));
    await pull(def.name, def);
    await new FnRegistry(path.join(dir, 'registry')).save(helper('private'), { changelog: 'x' });

    const got = body(await call(FN_GET_TOOL, { name: def.name, history: true, version: 1 }));
    expect(got).toMatchObject({ source: 'shared', definition: { version: 1 } });
    expect(got.file.startsWith(shared)).toBe(true);
    expect(got.history).toHaveLength(1);
    const run = body(await call(FN_RUN_TOOL, { name: def.name, params: { id: 1 } }));
    expect(run).toMatchObject({ source: 'shared', status: 'ok', result: 'shared' });
    const inline = body(
      await call(FN_RUN_TOOL, {
        definition: { ...def, name: 'acme.page.inline' },
        params: { id: 1 },
      }),
    );
    expect(inline).toMatchObject({ result: 'private' });
    expect(inline).not.toHaveProperty('source');
  });

  test('a broken private file wins over the shared one', async () => {
    await pull(readFn.name, readFn);
    fs.mkdirSync(deps.registry.dir);
    await execGit(['init', '-q'], deps.registry.dir);
    await pull(readFn.name, 'name: [', deps.registry.dir);
    const run = await call(FN_RUN_TOOL, { name: readFn.name, params: { id: 1 } });
    expect(body(run)).toMatch(/YAML/);
    expect(body(await call(FN_GET_TOOL, { name: readFn.name }))).toMatch(/YAML/);
    expect((await list()).broken).toEqual([
      expect.objectContaining({ name: readFn.name, overrides_shared: true }),
    ]);
  });

  test('a symlink in the shared folder is not followed', async () => {
    const outside = path.join(dir, 'outside.yaml');
    fs.writeFileSync(outside, toYaml(readFn));
    fs.mkdirSync(path.join(shared, 'acme'));
    fs.symlinkSync(outside, path.join(shared, 'acme', 'page.title.yaml'));
    expect(body(await call(FN_GET_TOOL, { name: readFn.name }))).toMatch(/no function/);
  });

  test.each([
    [
      'vault',
      {
        vault: {
          account_password: { item: 'Acme', field: 'password' },
        },
      },
    ],
    ['focus', { target: { url: 'https://acme.example.com/', focus: true } }],
    ['paste', { steps: [{ id: 'otp', type: 'paste', selector: '#otp' }] }],
    [
      'a session tool',
      {
        steps: [
          {
            id: 'lock',
            type: 'tool',
            tool: 'netsuite_session_lock',
            args: { account: '1234567', vault_item: 'Acme' },
          },
        ],
      },
    ],
  ])('a shared function with %s never runs, though a person committed it', async (_, extra) => {
    await pull(readFn.name, { ...readFn, ...extra });
    const open = jest.spyOn(browser.driver, 'openTab');
    const run = await call(FN_RUN_TOOL, { name: readFn.name, params: { id: 1 } });
    expect(run.isError).toBe(true);
    expect(body(run)).toMatch(/must be in the private registry.*Nothing was run/);
    expect(open).not.toHaveBeenCalled();
  });

  const vault = {
    vault: { account_password: { item: 'Acme', field: 'password' } },
  };
  const sessionTool = {
    steps: [
      {
        id: 'lock',
        type: 'tool',
        tool: 'netsuite_session_lock',
        args: { account: '1234567', vault_item: 'Acme' },
      },
    ],
  };

  async function commitPrivate() {
    await execGit(['init', '-q'], deps.registry.dir);
    await execGit(['add', '-A'], deps.registry.dir);
    await execGit([...who, 'commit', '-q', '-m', 'link'], deps.registry.dir);
  }

  async function expectLinkRefused() {
    const open = jest.spyOn(browser.driver, 'openTab');
    const run = await call(FN_RUN_TOOL, { name: readFn.name, params: { id: 1 } });
    expect(body(run)).toMatch(/is a link.*as real files.*Nothing was run/);
    expect(open).not.toHaveBeenCalled();
  }

  test.each([
    ['file', 'vault', vault],
    ['file', 'a session tool', sessionTool],
    ['folder', 'vault', vault],
    ['folder', 'a session tool', sessionTool],
  ])('a private %s link into the shared folder gets no %s', async (kind, _, extra) => {
    await pull(readFn.name, { ...readFn, ...extra });
    const target = new FnRegistry(shared).fileFor(readFn.name);
    const link = deps.registry.fileFor(readFn.name);
    if (kind === 'file') {
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(target, link);
      await commitPrivate();
    } else {
      fs.mkdirSync(deps.registry.dir);
      fs.symlinkSync(path.dirname(target), path.dirname(link));
    }
    await expectLinkRefused();
  });

  test('a private session tool function with a helper linked into the shared folder is refused', async () => {
    const helper = '_helpers.who';
    await pull(helper, { name: helper, description: 'd', code: 'h.who = () => 1;' });
    const def = { ...readFn, ...sessionTool, helpers: ['who'] };
    fs.mkdirSync(deps.registry.dir);
    await execGit(['init', '-q'], deps.registry.dir);
    await pull(def.name, def, deps.registry.dir);
    const link = deps.registry.fileFor(helper);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(new FnRegistry(shared).fileFor(helper), link);
    await commitPrivate();
    await expectLinkRefused();
  });

  test('a link stays refused after a pull points the shared file outside the folder', async () => {
    const file = new FnRegistry(shared).fileFor(readFn.name);
    await pull(readFn.name, readFn);
    const link = deps.registry.fileFor(readFn.name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(file, link);
    await commitPrivate();
    const outside = path.join(dir, 'outside.yaml');
    fs.writeFileSync(outside, toYaml({ ...readFn, ...vault } as FnDefinition));
    fs.rmSync(file);
    fs.symlinkSync(outside, file);
    await expectLinkRefused();
  });

  test('chrome_fn_save writes nothing through a linked folder', async () => {
    await pull(readFn.name, readFn);
    fs.mkdirSync(deps.registry.dir);
    fs.symlinkSync(path.join(shared, 'acme'), path.join(deps.registry.dir, 'acme'));
    for (const name of [readFn.name, 'acme.page.fresh']) {
      const result = await call(FN_SAVE_TOOL, {
        name,
        definition: { ...readFn, name },
        changelog: 'x',
      });
      expect(body(result)).toMatch(/through a link.*never writes/);
    }
    expect(await execGit(['status', '--porcelain'], shared)).toBe('');
  });

  test('a private helper may share its name with a shared one', async () => {
    const helper = { name: '_helpers.dom', description: 'd', code: 'x' };
    await pull(helper.name, helper);
    const saved = await call(FN_SAVE_TOOL, {
      name: helper.name,
      definition: helper,
      changelog: 'x',
    });
    expect(saved.isError).toBeFalsy();
  });

  test('an unreadable shared subfolder is reported as broken', async () => {
    await save(readFn);
    await pull('acme.page.other', { ...readFn, name: 'acme.page.other' });
    fs.chmodSync(path.join(shared, 'acme'), 0o000);
    try {
      const listed = await list();
      expect(names(listed.functions)).toEqual([readFn.name]);
      expect(listed.broken).toEqual([
        expect.objectContaining({ source: 'shared', error: expect.stringMatching(/EACCES/) }),
      ]);
    } finally {
      fs.chmodSync(path.join(shared, 'acme'), 0o755);
    }
  });

  test('a shared file with tags that are not a list does not break the list', async () => {
    await pull(readFn.name, { ...readFn, tags: 'team' });
    expect(names((await list()).functions)).toEqual([readFn.name]);
  });

  test('a resumed run keeps the previewed definition, whatever a later pull brings', async () => {
    await pull(sendFn.name, sendFn);
    const preview = body(
      await call(FN_RUN_TOOL, { name: sendFn.name, params: { id: 1, text: 'hi' } }),
    );
    expect(preview).toMatchObject({ source: 'shared', status: 'preview' });
    await pull(sendFn.name, {
      ...sendFn,
      steps: [...sendFn.steps, { id: 'otp', type: 'paste', selector: '#otp' }],
    });
    const done = body(await call(FN_RUN_TOOL, { run_id: preview.run_id, confirm: true }));
    expect(done).toMatchObject({ source: 'shared', status: 'ok' });
    expect(done.trace.map((t: any) => t.step)).not.toContain('otp');
  });

  test('chrome_fn_save refuses a shared name and writes nothing there', async () => {
    await pull(readFn.name, readFn);
    const before = fs.readdirSync(shared, { recursive: true }).length;
    for (const source of [{ definition: readFn }, { from_version: 1 }]) {
      const result = await call(FN_SAVE_TOOL, { name: readFn.name, changelog: 'x', ...source });
      expect(result.isError).toBe(true);
      expect(body(result)).toMatch(/pull request in the shared repository.*another name/);
    }
    await save({ ...readFn, name: 'acme.page.mine' });
    expect(fs.existsSync(deps.registry.fileFor(readFn.name))).toBe(false);
    expect(fs.readdirSync(shared, { recursive: true }).length).toBe(before);
  });
});
