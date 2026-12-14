import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import {
  ActionLog,
  ActionLogSwitch,
  ACTION_LOG_MAX_LINE_BYTES,
  ACTION_LOG_VERSION,
  buildActionLogRecord,
  sanitizeSelector,
  serializeCappedLine,
  templateUrl,
  type ActionLogRecord,
} from './action-log';
import { resetFnRuntime } from './browser-functions';
import type { FnDefinition } from './fn-definition';
import { toYaml } from './fn-registry';
import type { BridgeModule } from './module-api';
import { createToolRouter, resetFnDepsForTest } from './register-tools';
import { bridgeLeases, bridgeTrackedTabs } from './tab-leases';
import { profileRegistry } from '../server/profile-registry';
import { viewerStreamManager } from '../server/viewer-stream';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix = 'mokutab-action-log-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJsonl(file: string): Array<Record<string, any>> {
  const text = fs.readFileSync(file, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function utcDayFilename(tsMs: number): string {
  const d = new Date(tsMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}.jsonl`;
}

describe('action-log', () => {
  const tempDirs: string[] = [];

  function trackTempDir(prefix?: string): string {
    const dir = makeTempDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    jest.restoreAllMocks();
    resetFnRuntime();
    resetFnDepsForTest();
    bridgeLeases.clear();
    bridgeTrackedTabs.clear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('end-to-end privacy through createToolRouter', () => {
    test('redacts all secret sentinels across action tools, URLs, JS, vault, paste functions, and read tools', async () => {
      const root = trackTempDir();
      const logDir = path.join(root, 'action-log');
      const configPath = path.join(root, 'config.json');
      const registryDir = path.join(root, 'fns');
      const fnStateDir = path.join(root, 'fn-state');
      fs.writeFileSync(configPath, JSON.stringify({ action_log: true }));

      const prevFnDir = process.env.MOKUTAB_FN_DIR;
      const prevFnState = process.env.MOKUTAB_FN_STATE_DIR;
      process.env.MOKUTAB_FN_DIR = registryDir;
      process.env.MOKUTAB_FN_STATE_DIR = fnStateDir;
      resetFnDepsForTest();

      const pasteDef: FnDefinition = {
        name: 'auth.paste_login',
        description: 'Saved paste login test',
        kind: 'read',
        params: {
          type: 'object',
          properties: {
            account_hint: { type: 'string' },
          },
        },
        target: { url: 'https://example.com/login', focus: true },
        steps: [
          { id: 'otp', type: 'paste', selector: '#SENTINEL_PASTE_SELECTOR_888' },
          { id: 'done', type: 'finish', value: { len: '{prev.otp.length}' } },
        ],
      };
      const pasteFile = path.join(registryDir, 'auth', 'paste_login.yaml');
      fs.mkdirSync(path.dirname(pasteFile), { recursive: true });
      fs.writeFileSync(pasteFile, toYaml({ ...pasteDef, version: 3 }));
      await execFileAsync('git', ['init', '-q'], { cwd: registryDir });
      await execFileAsync('git', ['add', '.'], { cwd: registryDir });
      await execFileAsync(
        'git',
        [
          '-c',
          'user.name=Person',
          '-c',
          'user.email=user@example.com',
          'commit',
          '-q',
          '-m',
          'add paste function',
        ],
        { cwd: registryDir },
      );

      const clock = Date.UTC(2026, 11, 9, 12, 0, 0);
      const actionLog = new ActionLog({
        dir: logDir,
        switch: new ActionLogSwitch({ file: () => configPath, env: () => ({}) }),
        now: () => clock,
        bridgeVersion: () => '2.8.0',
      });

      const sentinels = [
        'SENTINEL_FILL_901',
        'SENTINEL_KEYBOARD_902',
        'SENTINEL_COMP_TYPE_903',
        'SENTINEL_COMP_FILL_904',
        'SENTINEL_COMP_FORM_905',
        'SENTINEL_COMP_KEY_906',
        'SENTINEL_DIALOG_PROMPT_907',
        'SENTINEL_JS_CODE_908',
        'SENTINEL_BASIC_AUTH_909',
        'SENTINEL_QUERY_TOKEN_910',
        'SENTINEL_QUERY_SESSION_911',
        'SENTINEL_FRAG_ACCESS_912',
        'SENTINEL_VAULT_SELECTOR_913',
        'SENTINEL_PASTE_SELECTOR_888',
        'SENTINEL_PASTE_PARAM_914',
        'SENTINEL_FN_PARAM_915',
        'SENTINEL_READ_WEB_916',
        'SENTINEL_READ_PAGE_917',
        'SENTINEL_SCREENSHOT_918',
      ];

      try {
        jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
        jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
        jest
          .spyOn(profileRegistry, 'sendRequest')
          .mockImplementation(async (_profile: any, payload: any, type: string) => {
            if (type === NativeMessageType.AGENT_TAB_OPEN) {
              return { status: 'success', data: { tabId: 77, windowId: 7, focused: true } };
            }
            if (type === NativeMessageType.AGENT_TAB_INFO) {
              return {
                status: 'success',
                data: {
                  exists: true,
                  tabId: 77,
                  url: 'https://example.com/login',
                  status: 'complete',
                },
              };
            }
            if (type === NativeMessageType.AGENT_TAB_NAVIGATE) {
              return {
                status: 'success',
                data: { tabId: 77, url: 'https://example.com/login', title: 'Login' },
              };
            }
            if (type === NativeMessageType.AGENT_TAB_PASTE) {
              return { status: 'success', data: { length: 6 } };
            }
            if (type === NativeMessageType.AGENT_TAB_CLOSE) {
              return { status: 'success', data: { gone: true } };
            }
            const toolName = payload?.name;
            if (toolName === 'chrome_navigate') {
              return {
                status: 'success',
                data: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        tabId: 12,
                        url: 'https://user:SENTINEL_BASIC_AUTH_909@example.com/orders/42?token=SENTINEL_QUERY_TOKEN_910&session=SENTINEL_QUERY_SESSION_911#access_token=SENTINEL_FRAG_ACCESS_912',
                      }),
                    },
                  ],
                },
              };
            }
            if (toolName === 'chrome_get_web_content') {
              return {
                status: 'success',
                data: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        textContent: 'Page body containing SENTINEL_READ_WEB_916',
                      }),
                    },
                    {
                      type: 'text',
                      text: JSON.stringify({
                        context: { tab_id: 12, url: 'https://example.com/orders/42' },
                      }),
                    },
                  ],
                },
              };
            }
            if (toolName === 'chrome_read_page') {
              return {
                status: 'success',
                data: {
                  content: [{ type: 'text', text: 'DOM tree with SENTINEL_READ_PAGE_917' }],
                },
              };
            }
            if (toolName === 'chrome_screenshot') {
              return {
                status: 'success',
                data: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({ note: 'screenshot SENTINEL_SCREENSHOT_918' }),
                    },
                  ],
                },
              };
            }
            return {
              status: 'success',
              data: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ ok: true }),
                  },
                  {
                    type: 'text',
                    text: JSON.stringify({
                      context: {
                        tab_id: 12,
                        url: 'https://example.com/orders/42?token=SENTINEL_QUERY_TOKEN_910',
                      },
                    }),
                  },
                ],
              },
            };
          });

        const router = createToolRouter({
          actionLog,
          agentIdentity: { pane: 'w1P:p7', session: 'sess-alpha' },
        });

        await router.handleToolCall('chrome_fill_or_select', {
          tabId: 12,
          selector: '#email',
          value: 'SENTINEL_FILL_901',
        });
        await router.handleToolCall('chrome_keyboard', {
          tabId: 12,
          selector: '#input',
          keys: 'SENTINEL_KEYBOARD_902',
        });
        await router.handleToolCall('chrome_keyboard', {
          tabId: 12,
          keys: 'Enter',
        });
        await router.handleToolCall('chrome_computer', {
          tabId: 12,
          action: 'type',
          ref: 'r1',
          text: 'SENTINEL_COMP_TYPE_903',
        });
        await router.handleToolCall('chrome_computer', {
          tabId: 12,
          action: 'fill',
          selector: '#pw',
          value: 'SENTINEL_COMP_FILL_904',
        });
        await router.handleToolCall('chrome_computer', {
          tabId: 12,
          action: 'fill_form',
          elements: [{ ref: 'r2', value: 'SENTINEL_COMP_FORM_905' }],
        });
        await router.handleToolCall('chrome_computer', {
          tabId: 12,
          action: 'key',
          text: 'SENTINEL_COMP_KEY_906',
        });
        await router.handleToolCall('chrome_handle_dialog', {
          tabId: 12,
          action: 'accept',
          promptText: 'SENTINEL_DIALOG_PROMPT_907',
        });

        const jsCode = 'const secret = "SENTINEL_JS_CODE_908"; return secret.length;';
        await router.handleToolCall('chrome_javascript', {
          tabId: 12,
          code: jsCode,
        });

        await router.handleToolCall('chrome_navigate', {
          tabId: 12,
          url: 'https://user:SENTINEL_BASIC_AUTH_909@example.com/orders/42?token=SENTINEL_QUERY_TOKEN_910&session=SENTINEL_QUERY_SESSION_911#access_token=SENTINEL_FRAG_ACCESS_912',
        });

        await router.handleToolCall('chrome_fill_or_select', {
          tabId: 12,
          selector: '#SENTINEL_VAULT_SELECTOR_913',
          value: '{vault.login_password}',
        });

        const pasteRunRes = await router.handleToolCall('chrome_fn_run', {
          name: pasteDef.name,
          params: { account_hint: 'SENTINEL_PASTE_PARAM_914' },
        });
        expect(pasteRunRes).toMatchObject({ isError: false });

        const fnRunRes = await router.handleToolCall('chrome_fn_run', {
          definition: {
            name: 'orders.check',
            description: 'Check order page',
            kind: 'read',
            params: {
              type: 'object',
              properties: {
                secret_note: { type: 'string' },
              },
            },
            target: { url: 'https://example.com/orders/100' },
            steps: [{ id: 'done', type: 'finish', value: { ok: true } }],
          },
          params: { secret_note: 'SENTINEL_FN_PARAM_915' },
        });
        expect(fnRunRes.isError).not.toBe(true);

        await router.handleToolCall('chrome_get_web_content', { tabId: 12 });
        await router.handleToolCall('chrome_read_page', { tabId: 12 });
        await router.handleToolCall('chrome_screenshot', { tabId: 12 });

        router.close();
      } finally {
        await actionLog.flush();
        if (prevFnDir === undefined) delete process.env.MOKUTAB_FN_DIR;
        else process.env.MOKUTAB_FN_DIR = prevFnDir;
        if (prevFnState === undefined) delete process.env.MOKUTAB_FN_STATE_DIR;
        else process.env.MOKUTAB_FN_STATE_DIR = prevFnState;
      }

      const files = fs.readdirSync(logDir);
      expect(files).toHaveLength(1);
      const logFile = path.join(logDir, files[0]);
      const rawContent = fs.readFileSync(logFile, 'utf8');

      for (const sentinel of sentinels) {
        expect(rawContent).not.toContain(sentinel);
      }

      const rows = readJsonl(logFile);
      expect(rows).toHaveLength(16);

      const fillRow = rows[0];
      expect(fillRow).toMatchObject({
        v: ACTION_LOG_VERSION,
        bridge_version: '2.8.0',
        profile: 'work',
        tool: 'chrome_fill_or_select',
        tab_id: 12,
        host: 'example.com',
        path: '/orders/:id',
        query_keys: ['token'],
        outcome: 'ok',
        step: {
          args: {
            selector: '#email',
            value: { redacted: true, length: 'SENTINEL_FILL_901'.length },
          },
        },
      });
      expect(fillRow.session.pane).toBe('w1P:p7');
      expect(fillRow.session.session).toBe('sess-alpha');
      expect(typeof fillRow.session.key).toBe('string');
      expect(fillRow.ms).toBeGreaterThanOrEqual(0);

      // Free-text keyboard redacted; named key preserved.
      expect(rows[1].step.args.keys).toEqual({
        redacted: true,
        length: 'SENTINEL_KEYBOARD_902'.length,
      });
      expect(rows[2].step.args.keys).toBe('Enter');

      // computer type / fill / fill_form / non-chord key
      expect(rows[3].step.args.text).toEqual({
        redacted: true,
        length: 'SENTINEL_COMP_TYPE_903'.length,
      });
      expect(rows[4].step.args.value).toEqual({
        redacted: true,
        length: 'SENTINEL_COMP_FILL_904'.length,
      });
      expect(rows[5].step.args.elements).toEqual([
        { ref: 'r2', value: { redacted: true, length: 'SENTINEL_COMP_FORM_905'.length } },
      ]);
      expect(rows[6].step.args.text).toEqual({
        redacted: true,
        length: 'SENTINEL_COMP_KEY_906'.length,
      });

      // dialog promptText
      expect(rows[7].step.args.promptText).toEqual({
        redacted: true,
        length: 'SENTINEL_DIALOG_PROMPT_907'.length,
      });

      // javascript sha256 (16 hex) + bytes
      const jsCode = 'const secret = "SENTINEL_JS_CODE_908"; return secret.length;';
      const expectedSha = createHash('sha256').update(jsCode, 'utf8').digest('hex').slice(0, 16);
      expect(rows[8].step).toEqual({
        code_sha256: expectedSha,
        code_bytes: Buffer.byteLength(jsCode, 'utf8'),
      });

      // navigate templated URL + query_keys (including fragment key)
      expect(rows[9]).toMatchObject({
        tool: 'chrome_navigate',
        host: 'example.com',
        path: '/orders/:id',
        query_keys: ['token', 'session', 'access_token'],
        outcome: 'ok',
      });

      // vault-ref call: no step, no host/path/tab
      expect(rows[10]).toMatchObject({
        tool: 'chrome_fill_or_select',
        tab_id: null,
        host: null,
        path: null,
        outcome: 'ok',
      });
      expect(rows[10].step).toBeUndefined();
      expect(rows[10].query_keys).toBeUndefined();

      // paste function run: tool, fn, outcome only (no version/phase/status/host/path/tab)
      expect(rows[11]).toMatchObject({
        tool: 'chrome_fn_run',
        tab_id: null,
        host: null,
        path: null,
        outcome: 'ok',
        step: { fn: 'auth.paste_login' },
      });
      expect(rows[11].step.version).toBeUndefined();
      expect(rows[11].step.phase).toBeUndefined();

      // regular inline function run: fn, phase, status, no params
      expect(rows[12]).toMatchObject({
        tool: 'chrome_fn_run',
        outcome: 'ok',
        step: { fn: 'orders.check', phase: 'full', status: 'ok' },
      });
      expect(rows[12].step.params).toBeUndefined();

      // read tools: no step
      expect(rows[13].tool).toBe('chrome_get_web_content');
      expect(rows[13].step).toBeUndefined();
      expect(rows[14].tool).toBe('chrome_read_page');
      expect(rows[14].step).toBeUndefined();
      expect(rows[15].tool).toBe('chrome_screenshot');
      expect(rows[15].step).toBeUndefined();
    });

    test('redacts free-text search/wait args, selector literals, snapshot/act values, paths, bare queries, tool names, and numeric error codes through createToolRouter', async () => {
      const root = trackTempDir();
      const logDir = path.join(root, 'action-log');
      const nowMs = Date.UTC(2026, 11, 9, 16, 0, 0);
      const actionLog = new ActionLog({
        dir: logDir,
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({}),
        }),
        now: () => nowMs,
        bridgeVersion: () => '2.8.0',
      });

      const sentinels = [
        'SENTINEL_SEARCH_QUERY',
        'SENTINEL_WAIT_FOR_TEXT',
        'SENTINEL_COMP_WAIT_TEXT',
        'SENTINEL_CONTAINS',
        'SENTINEL_HASTEXT',
        'SENTINEL_ATTR_VAL',
        'SENTINEL_CSS_SCOPE',
        'SENTINEL_EMAIL_SEG',
        'SENTINEL_RESET_TOKEN_ABCDEF1234',
        'SENTINEL_JWT_SUB',
        'SENTINELTOKEN_BARE_99',
        'SENTINEL_TOOL',
        'ord12345678',
        'SENTINEL_SNAP_FILL',
        'SENTINEL_SNAP_FORM_A',
        'SENTINEL_SNAP_FORM_B',
        'SENTINEL_ACT_TYPE',
        'SENTINEL_ACT_KEYS',
      ];

      jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
      jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
      jest
        .spyOn(profileRegistry, 'sendRequest')
        .mockImplementation(async (_profile: any, payload: any) => {
          if (payload?.name === 'chrome_navigate') {
            return {
              status: 'success',
              data: { content: [{ type: 'text', text: JSON.stringify({ tabId: 9 }) }] },
            };
          }
          if (payload?.name === 'chrome_SENTINEL_TOOL') {
            return {
              status: 'success',
              data: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ error: { code: 'ord12345678', message: 'failed' } }),
                  },
                ],
                isError: true,
              },
            };
          }
          return {
            status: 'success',
            data: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
          };
        });

      const router = createToolRouter({ actionLog });
      try {
        await router.handleToolCall('chrome_search_page', {
          tabId: 9,
          query: 'SENTINEL_SEARCH_QUERY',
          regex: true,
          caseSensitive: false,
          cssScope: 'div[data-testid="results"][data-user="SENTINEL_CSS_SCOPE"]',
        });
        await router.handleToolCall('chrome_snapshot_wait_for', {
          tabId: 9,
          text: 'SENTINEL_WAIT_FOR_TEXT',
          role: 'button',
          timeoutMs: 3000,
        });
        await router.handleToolCall('chrome_computer', {
          tabId: 9,
          action: 'wait',
          text: 'SENTINEL_COMP_WAIT_TEXT',
          duration: 2,
          appear: true,
        });
        await router.handleToolCall('chrome_click_element', {
          tabId: 9,
          selector:
            'button[name="email"][data-testid="submit"][value="SENTINEL_ATTR_VAL"]:contains("SENTINEL_CONTAINS"):has-text(\'SENTINEL_HASTEXT\')',
        });
        await router.handleToolCall('chrome_navigate', {
          tabId: 9,
          url: 'https://example.com/users/SENTINEL_EMAIL_SEG@example.com/profile?ok_key=1&SENTINELTOKEN_BARE_99',
        });
        await router.handleToolCall('chrome_navigate', {
          tabId: 9,
          url: 'https://example.com/reset/SENTINEL_RESET_TOKEN_ABCDEF1234',
        });
        await router.handleToolCall('chrome_navigate', {
          tabId: 9,
          url: 'https://example.com/auth/eyJhbGciOiJIUzI1NiJ9.SENTINEL_JWT_SUB.sig123456',
        });
        await router.handleToolCall('chrome_SENTINEL_TOOL', { tabId: 9 });
        await router.handleToolCall('chrome_snapshot_fill', {
          tabId: 9,
          uid: 10,
          value: 'SENTINEL_SNAP_FILL',
        });
        await router.handleToolCall('chrome_snapshot_fill_form', {
          tabId: 9,
          fields: [
            { uid: 11, value: 'SENTINEL_SNAP_FORM_A' },
            { uid: 12, value: 'SENTINEL_SNAP_FORM_B' },
          ],
        });
        await router.handleToolCall('chrome_act', {
          tabId: 9,
          actions: [
            { action: 'fill', uid: 13, value: 'SENTINEL_ACT_TYPE' },
            { action: 'type', uid: 14, keys: 'SENTINEL_ACT_KEYS' },
          ],
        });
      } finally {
        router.close();
        await actionLog.flush();
      }

      const files = fs.readdirSync(logDir).filter((name) => name.endsWith('.jsonl'));
      expect(files).toHaveLength(1);
      const logFile = path.join(logDir, files[0]);
      if (process.platform !== 'win32') {
        expect(fs.statSync(logDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
      }

      const rawContent = fs.readFileSync(logFile, 'utf8');
      for (const sentinel of sentinels) {
        expect(rawContent).not.toContain(sentinel);
      }

      const rows = readJsonl(logFile);
      expect(rows).toHaveLength(11);

      expect(rows[0].step.args).toEqual({
        query: { redacted: true, length: 'SENTINEL_SEARCH_QUERY'.length },
        regex: true,
        caseSensitive: false,
        cssScope: 'div[data-testid="results"][data-user="*"]',
      });
      expect(rows[1].step.args).toEqual({
        text: { redacted: true, length: 'SENTINEL_WAIT_FOR_TEXT'.length },
        role: 'button',
        timeoutMs: 3000,
      });
      expect(rows[2].step.args).toEqual({
        action: 'wait',
        duration: 2,
        text: { redacted: true, length: 'SENTINEL_COMP_WAIT_TEXT'.length },
        appear: true,
      });
      expect(rows[3].step.args.selector).toBe(
        'button[name="email"][data-testid="submit"][value="*"]:contains("*"):has-text("*")',
      );
      expect(rows[4]).toMatchObject({
        tool: 'chrome_navigate',
        path: '/users/:id/profile',
        query_keys: ['ok_key'],
      });
      expect(rows[5]).toMatchObject({ tool: 'chrome_navigate', path: '/reset/:id' });
      expect(rows[6]).toMatchObject({ tool: 'chrome_navigate', path: '/auth/:id' });
      expect(rows[7]).toMatchObject({ tool: 'unknown', outcome: 'error' });
      expect(rows[7].error_code).toBeUndefined();
      expect(rows[8].step).toEqual({
        args: { uid: 10, value: { redacted: true, length: 'SENTINEL_SNAP_FILL'.length } },
        non_replayable: true,
      });
      expect(rows[9].step).toEqual({
        args: {
          uids: [11, 12],
          value_lengths: ['SENTINEL_SNAP_FORM_A'.length, 'SENTINEL_SNAP_FORM_B'.length],
        },
        non_replayable: true,
      });
      expect(rows[10].step).toEqual({
        args: {
          actions: [
            {
              action: 'fill',
              uid: 13,
              value: { redacted: true, length: 'SENTINEL_ACT_TYPE'.length },
            },
            {
              action: 'type',
              uid: 14,
              keys: { redacted: true, length: 'SENTINEL_ACT_KEYS'.length },
            },
          ],
        },
        non_replayable: true,
      });
    });
  });

  describe('errors, refusals, cancels, aliases, and selector cap', () => {
    test('records extension error, router refusals, cancel, alias target, and selector cap', async () => {
      const root = trackTempDir();
      const logDir = path.join(root, 'action-log');
      const nowMs = Date.UTC(2026, 11, 9, 15, 0, 0);
      const actionLog = new ActionLog({
        dir: logDir,
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({}),
        }),
        now: () => nowMs,
        bridgeVersion: () => '2.8.0',
      });

      const testModule: BridgeModule = {
        id: 'testmod',
        title: 'TestMod',
        instructions: '',
        tools: [],
        aliases: { legacy_click_alias: 'chrome_click_element' },
        owns: () => false,
      };

      jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work', 'other']);
      jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
      jest
        .spyOn(profileRegistry, 'sendRequest')
        .mockImplementationOnce(async () => ({
          status: 'error',
          error: 'ElementNotFound: button missing',
        }))
        .mockImplementationOnce(async () => ({
          status: 'success',
          data: { content: [{ type: 'text', text: '{"ok":true}' }] },
        }))
        .mockImplementationOnce(async () => new Promise(() => {}));

      const router = createToolRouter({
        actionLog,
        modules: [testModule],
        switch: { isEnabled: () => true },
        sessionProfile: 'work',
      });

      // 1. Extension error
      const errRes = await router.handleToolCall('chrome_click_element', {
        tabId: 5,
        selector: '#missing',
      });
      expect(errRes.isError).toBe(true);

      // 2. ProfileLocked refusal
      const lockRes = await router.handleToolCall('chrome_click_element', {
        profile: 'other',
        tabId: 5,
        selector: '#btn',
      });
      expect(lockRes.isError).toBe(true);

      // 3. held_by_person refusal
      const heldSpy = jest
        .spyOn(viewerStreamManager, 'isHeld')
        .mockImplementation((profile, tabId) => profile === 'work' && tabId === 5);
      const heldRes = await router.handleToolCall('chrome_click_element', {
        tabId: 5,
        selector: '#held',
      });
      expect(heldRes.isError).toBe(true);
      heldSpy.mockRestore();

      // 4. Alias + selector > 300 chars
      const longSelector = `#${'a'.repeat(400)}`;
      const okRes = await router.handleToolCall('legacy_click_alias', {
        tabId: 5,
        selector: longSelector,
      });
      expect(okRes.isError).not.toBe(true);

      // 5. Cancelled call
      const controller = new AbortController();
      const pendingCall = router.handleToolCall(
        'chrome_click_element',
        { tabId: 5, selector: '#slow' },
        controller.signal,
      );
      controller.abort();
      const cancelRes = await pendingCall;
      expect(cancelRes.isError).toBe(true);

      await actionLog.flush();
      router.close();

      const files = fs.readdirSync(logDir);
      expect(files).toHaveLength(1);
      const rows = readJsonl(path.join(logDir, files[0]));
      expect(rows).toHaveLength(5);

      expect(rows[0]).toMatchObject({
        tool: 'chrome_click_element',
        outcome: 'error',
        error_code: 'ElementNotFound',
      });
      expect(rows[1]).toMatchObject({
        tool: 'chrome_click_element',
        outcome: 'error',
        error_code: 'ProfileLocked',
      });
      expect(rows[2]).toMatchObject({
        tool: 'chrome_click_element',
        outcome: 'error',
        error_code: 'held_by_person',
      });
      expect(rows[3]).toMatchObject({
        tool: 'chrome_click_element',
        outcome: 'ok',
      });
      expect(rows[3].step.args.selector).toHaveLength(300);
      expect(rows[4]).toMatchObject({
        tool: 'chrome_click_element',
        outcome: 'error',
        error_code: 'CallCancelled',
      });
    });
  });

  describe('templateUrl', () => {
    test('normalizes host, replaces numeric/UUID/hex segments with :id, and keeps query/fragment keys only', () => {
      expect(
        templateUrl(
          'https://User:SecretPass@Example.COM:8443/users/12345/orders/550e8400-e29b-41d4-a716-446655440000/docs/507f1f77bcf86cd799439011/jobs/ab12cd34/settings/deadbeef?token=abc&page=2&token=dup#access_token=xyz&state=s1',
        ),
      ).toEqual({
        host: 'example.com:8443',
        path: '/users/:id/orders/:id/docs/:id/jobs/:id/settings/deadbeef',
        query_keys: ['token', 'page', 'access_token', 'state'],
      });

      expect(templateUrl('https://example.com/#/items/99?tab=overview&secret=val')).toEqual({
        host: 'example.com',
        path: '/',
        query_keys: ['tab', 'secret'],
      });

      expect(templateUrl('https://example.com/guide#section-2')).toEqual({
        host: 'example.com',
        path: '/guide',
        query_keys: [],
      });

      expect(templateUrl('chrome://extensions')).toBeNull();
      expect(templateUrl('javascript:alert(1)')).toBeNull();
      expect(templateUrl('file:///etc/passwd')).toBeNull();

      // Email, %40, base64url reset token, JWT, Salesforce 18-char ID, and NetSuite paths
      expect(
        templateUrl(
          'https://example.com/users/jane.doe@example.com/a%40b.com/reset/rEsEt_ToKeN-01234567/jwt/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig/dotted/part1.part2.part3/sf/0015g00000XYZ123AA',
        ),
      ).toEqual({
        host: 'example.com',
        path: '/users/:id/:id/reset/:id/jwt/:id/dotted/:id/sf/:id',
        query_keys: [],
      });

      expect(
        templateUrl(
          'https://1234567.app.netsuite.com/app/accounting/transactions/salesord.nl?id=99&user@mail=x&shortbare&longbaretokenvalue16',
        ),
      ).toEqual({
        host: '1234567.app.netsuite.com',
        path: '/app/accounting/transactions/salesord.nl',
        query_keys: ['id', 'shortbare'],
      });

      expect(templateUrl('https://1234567.app.netsuite.com/pages/customerlogin.jsp')).toEqual({
        host: '1234567.app.netsuite.com',
        path: '/pages/customerlogin.jsp',
        query_keys: [],
      });
    });

    test('sanitizeSelector keeps structural attributes and redacts data literals', () => {
      expect(
        sanitizeSelector(
          'input[id="user-id"][type="email"][autocomplete="username"][data-qa="login"][placeholder="Enter secret"]:text-is("Submit Secret")',
        ),
      ).toBe(
        'input[id="user-id"][type="email"][autocomplete="username"][data-qa="login"][placeholder="*"]:text-is("*")',
      );
      expect(sanitizeSelector('//input[@role="textbox" and @value="SecretPass"]')).toBe(
        '//input[@role="textbox" and @value="*"]',
      );
      expect(sanitizeSelector('div:contains(raw text (inner))')).toBe('div:contains("*")');
    });
  });

  describe('retention, caps, switch, and write failures', () => {
    test('prunes files older than 30 days at startup and on day rollover', async () => {
      const root = trackTempDir();
      const logDir = path.join(root, 'action-log');
      fs.mkdirSync(logDir, { recursive: true });

      const oldFile31 = path.join(logDir, '2026-11-08.jsonl'); // 31 days before 2026-12-09
      const oldFile45 = path.join(logDir, '2026-10-25.jsonl'); // 45 days before 2026-12-09
      const edgeFile30 = path.join(logDir, '2026-11-09.jsonl'); // exactly 30 days before 2026-12-09
      const recentFile = path.join(logDir, '2026-12-08.jsonl');
      const unrelatedFile = path.join(logDir, 'notes.txt');
      for (const f of [oldFile31, oldFile45, edgeFile30, recentFile, unrelatedFile]) {
        fs.writeFileSync(f, 'line\n');
      }

      let nowMs = Date.UTC(2026, 11, 9, 10, 0, 0);
      const actionLog = new ActionLog({
        dir: logDir,
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({}),
        }),
        now: () => nowMs,
        bridgeVersion: () => '2.8.0',
      });

      const deleted = await actionLog.prune(new Date(nowMs));
      expect(deleted).toBe(2);
      expect(fs.existsSync(oldFile31)).toBe(false);
      expect(fs.existsSync(oldFile45)).toBe(false);
      expect(fs.existsSync(edgeFile30)).toBe(true);
      expect(fs.existsSync(recentFile)).toBe(true);
      expect(fs.existsSync(unrelatedFile)).toBe(true);

      // Advance one day to 2026-12-10: edgeFile30 is now 31 days old and pruned on first write of new day.
      nowMs = Date.UTC(2026, 11, 10, 1, 0, 0);
      actionLog.record({
        startedAt: nowMs - 5,
        finishedAt: nowMs,
        session: { key: 's1', pane: null, session: null },
        profile: 'work',
        tool: 'get_windows_and_tabs',
        tabId: null,
        rawArgs: {},
        result: { content: [{ type: 'text', text: '{"windows":[]}' }] },
      });
      await actionLog.flush();

      expect(fs.existsSync(edgeFile30)).toBe(false);
      expect(fs.existsSync(path.join(logDir, '2026-12-10.jsonl'))).toBe(true);
    });

    test('caps oversized lines at 8 KB and marks truncated: true', () => {
      const record: ActionLogRecord = buildActionLogRecord(
        {
          startedAt: 1000,
          finishedAt: 1010,
          session: { key: 's1', pane: null, session: null },
          profile: 'work',
          tool: 'chrome_click_element',
          tabId: 1,
          rawArgs: {},
          result: { content: [{ type: 'text', text: '{"ok":true}' }] },
        },
        '2.8.0',
      );
      record.step = {
        fn: 'demo.fn',
        args: { huge: 'x'.repeat(20_000) },
      };

      const line = serializeCappedLine(record, ACTION_LOG_MAX_LINE_BYTES);
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(ACTION_LOG_MAX_LINE_BYTES);
      const parsed = JSON.parse(line);
      expect(parsed.truncated).toBe(true);
      expect(parsed.step).toEqual({ fn: 'demo.fn', truncated: true });
    });

    test('stops writing after day cap with one marker line and resumes next UTC day', async () => {
      const root = trackTempDir();
      const logDir = path.join(root, 'action-log');
      let nowMs = Date.UTC(2026, 11, 9, 23, 59, 0);
      const actionLog = new ActionLog({
        dir: logDir,
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({}),
        }),
        maxDayBytes: 600,
        now: () => nowMs,
        bridgeVersion: () => '2.8.0',
      });

      const emit = (ts: number) =>
        actionLog.record({
          startedAt: ts - 2,
          finishedAt: ts,
          session: { key: 's1', pane: null, session: null },
          profile: 'work',
          tool: 'get_windows_and_tabs',
          tabId: null,
          rawArgs: {},
          result: { content: [{ type: 'text', text: '{"windows":[]}' }] },
        });

      for (let i = 0; i < 6; i++) {
        emit(nowMs + i * 10);
      }
      await actionLog.flush();

      const day1Rows = readJsonl(path.join(logDir, utcDayFilename(nowMs)));
      const markers = day1Rows.filter((row) => row.event === 'day_cap_reached');
      expect(markers).toHaveLength(1);
      expect(day1Rows[day1Rows.length - 1].event).toBe('day_cap_reached');

      // Next UTC day resumes logging normally.
      nowMs = Date.UTC(2026, 11, 10, 0, 1, 0);
      emit(nowMs);
      await actionLog.flush();

      const day2Rows = readJsonl(path.join(logDir, utcDayFilename(nowMs)));
      expect(day2Rows).toHaveLength(1);
      expect(day2Rows[0].tool).toBe('get_windows_and_tabs');

      // Reopening a capped day file on restart writes no second marker and no extra lines.
      const capDayMs = Date.UTC(2026, 11, 11, 10, 0, 0);
      const restartedDir = path.join(root, 'action-log-restart');
      const firstRun = new ActionLog({
        dir: restartedDir,
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({}),
        }),
        maxLineBytes: 400,
        maxDayBytes: 1200,
        now: () => capDayMs,
        bridgeVersion: () => '2.8.0',
      });
      for (let i = 0; i < 6; i++) {
        firstRun.record({
          startedAt: capDayMs + i,
          finishedAt: capDayMs + i + 1,
          session: { key: 's1', pane: null, session: null },
          profile: 'work',
          tool: 'get_windows_and_tabs',
          tabId: null,
          rawArgs: {},
          result: { content: [{ type: 'text', text: '{"windows":[]}' }] },
        });
      }
      await firstRun.flush();

      const secondRun = new ActionLog({
        dir: restartedDir,
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({}),
        }),
        maxLineBytes: 400,
        maxDayBytes: 1200,
        now: () => capDayMs + 1000,
        bridgeVersion: () => '2.8.0',
      });
      secondRun.record({
        startedAt: capDayMs + 1000,
        finishedAt: capDayMs + 1002,
        session: { key: 's2', pane: null, session: null },
        profile: 'work',
        tool: 'get_windows_and_tabs',
        tabId: null,
        rawArgs: {},
        result: { content: [{ type: 'text', text: '{"windows":[]}' }] },
      });
      await secondRun.flush();

      const restartRows = readJsonl(path.join(restartedDir, utcDayFilename(capDayMs)));
      expect(restartRows.filter((r) => r.event === 'day_cap_reached')).toHaveLength(1);
      expect(restartRows.every((r) => r.session?.key !== 's2')).toBe(true);
    });

    test('creates no dir, file, or queue when disabled via config.json, router, or non-boolean action_log', async () => {
      const root = trackTempDir();
      const logDirConfig = path.join(root, 'log-from-config');
      const configPath = path.join(root, 'config.json');
      fs.writeFileSync(configPath, JSON.stringify({ action_log: false }));

      const logFromConfig = new ActionLog({
        dir: logDirConfig,
        switch: new ActionLogSwitch({ file: () => configPath, env: () => ({}) }),
        bridgeVersion: () => '2.8.0',
      });
      jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
      jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
      jest.spyOn(profileRegistry, 'sendRequest').mockResolvedValue({
        status: 'success',
        data: { content: [{ type: 'text', text: '{"windows":[]}' }] },
      });
      const disabledRouter = createToolRouter({ actionLog: logFromConfig });
      const res = await disabledRouter.handleToolCall('get_windows_and_tabs', {});
      expect(res.isError).not.toBe(true);
      expect(logFromConfig.pendingCount).toBe(0);
      await logFromConfig.flush();
      disabledRouter.close();
      expect(fs.existsSync(logDirConfig)).toBe(false);

      // Non-boolean "action_log": "off" fails closed and logs once per signature.
      const offDir = path.join(root, 'log-from-nonbool');
      const nonBoolConfig = path.join(root, 'nonbool-config.json');
      fs.writeFileSync(nonBoolConfig, JSON.stringify({ action_log: 'off' }));
      const nonBoolWarn = jest.fn<(msg: string) => void>();
      const logFromNonBool = new ActionLog({
        dir: offDir,
        switch: new ActionLogSwitch({
          file: () => nonBoolConfig,
          env: () => ({}),
          recheckMs: 0,
          log: nonBoolWarn,
        }),
        bridgeVersion: () => '2.8.0',
      });
      expect(logFromNonBool.isEnabled()).toBe(false);
      expect(logFromNonBool.isEnabled()).toBe(false);
      expect(nonBoolWarn).toHaveBeenCalledTimes(1);
      logFromNonBool.record({
        startedAt: 1000,
        finishedAt: 1005,
        session: { key: 's1', pane: null, session: null },
        profile: 'work',
        tool: 'get_windows_and_tabs',
        tabId: null,
        rawArgs: {},
        result: { content: [{ type: 'text', text: '{"windows":[]}' }] },
      });
      expect(logFromNonBool.pendingCount).toBe(0);
      await logFromNonBool.flush();
      expect(fs.existsSync(offDir)).toBe(false);

      const logDirEnv = path.join(root, 'log-from-env');
      const logFromEnv = new ActionLog({
        dir: logDirEnv,
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({ MOKUTAB_ACTION_LOG: '0' }),
        }),
        bridgeVersion: () => '2.8.0',
      });
      logFromEnv.pruneOnStart();
      logFromEnv.record({
        startedAt: 1000,
        finishedAt: 1005,
        session: { key: 's1', pane: null, session: null },
        profile: 'work',
        tool: 'get_windows_and_tabs',
        tabId: null,
        rawArgs: {},
        result: { content: [{ type: 'text', text: '{"windows":[]}' }] },
      });
      expect(logFromEnv.pendingCount).toBe(0);
      await logFromEnv.flush();
      expect(fs.existsSync(logDirEnv)).toBe(false);

      // Malformed config keeps default true and logs once per signature.
      const badConfig = path.join(root, 'bad-config.json');
      fs.writeFileSync(badConfig, '{not valid json');
      const warnLog = jest.fn<(msg: string) => void>();
      const sw = new ActionLogSwitch({
        file: () => badConfig,
        env: () => ({}),
        recheckMs: 0,
        log: warnLog,
      });
      expect(sw.isEnabled()).toBe(true);
      expect(sw.isEnabled()).toBe(true);
      expect(warnLog).toHaveBeenCalledTimes(1);
    });

    test('leaves tool result unchanged when actionLog.record throws inside the router hook', async () => {
      const root = trackTempDir();
      const throwingLog = new ActionLog({
        dir: path.join(root, 'unused'),
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({}),
        }),
      });
      jest.spyOn(throwingLog, 'record').mockImplementation(() => {
        throw new Error('boom inside record');
      });

      jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
      jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
      jest.spyOn(profileRegistry, 'sendRequest').mockResolvedValue({
        status: 'success',
        data: { content: [{ type: 'text', text: JSON.stringify({ windows: [{ id: 42 }] }) }] },
      });

      const router = createToolRouter({ actionLog: throwingLog });
      const res = await router.handleToolCall('get_windows_and_tabs', {});
      router.close();

      expect(res.isError).not.toBe(true);
      expect(JSON.parse((res.content[0] as any).text)).toEqual({ windows: [{ id: 42 }] });
    });

    test('leaves tool result unchanged when write directory is unwritable and rate-limits error logs', async () => {
      const root = trackTempDir();
      // A regular file where action-log dir would go causes mkdir to fail with ENOTDIR.
      const blockingFile = path.join(root, 'not-a-dir');
      fs.writeFileSync(blockingFile, 'occupied');

      const errors: string[] = [];
      const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
      const actionLog = new ActionLog({
        dir: path.join(blockingFile, 'nested'),
        switch: new ActionLogSwitch({
          file: () => path.join(root, 'missing.json'),
          env: () => ({}),
        }),
        now: () => nowMs,
        errorCooldownMs: 60_000,
        bridgeVersion: () => '2.8.0',
        logError: (msg) => errors.push(msg),
      });

      jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
      jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
      jest.spyOn(profileRegistry, 'sendRequest').mockResolvedValue({
        status: 'success',
        data: { content: [{ type: 'text', text: JSON.stringify({ windows: [{ id: 1 }] }) }] },
      });

      const router = createToolRouter({ actionLog });
      const res1 = await router.handleToolCall('get_windows_and_tabs', {});
      const res2 = await router.handleToolCall('get_windows_and_tabs', {});
      await actionLog.flush();
      router.close();

      expect(res1.isError).not.toBe(true);
      expect(JSON.parse((res1.content[0] as any).text)).toEqual({ windows: [{ id: 1 }] });
      expect(JSON.parse((res2.content[0] as any).text)).toEqual({ windows: [{ id: 1 }] });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('write_');
    });
  });
});
