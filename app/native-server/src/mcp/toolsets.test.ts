/**
 * Issue #5: what a session is shown, and what that costs.
 *
 * The whole core surface is 55 tools and about 90 KB of schema, re-sent with
 * every request, so it dominates a short task. The switch keeps the browsing
 * tools in the listing and moves the rest behind named groups: the tests below
 * hold the three things that make that safe. Nothing is dropped from a machine
 * (every tool stays in exactly one group and stays callable), the default
 * listing really is small (the budget is the cost of one request), and the
 * session is told what is off instead of being left to notice it.
 */

import { describe, expect, jest, test } from '@jest/globals';
import {
  CORE_TOOL_NAMES,
  CORE_TOOL_SCHEMAS,
  CORE_TOOLSETS,
  CORE_TOOLSET_NAMES,
  DEFAULT_CORE_TOOLSETS,
  coreToolsInToolsets,
} from '@mokuhub/mokutab-shared';
import { profileRegistry } from '../server/profile-registry';
import { CORE_AUTO_FILE_RULES } from './auto-file';
import { buildBridgeInfo } from './bridge-info';
import { createToolRouter, servedToolList } from './register-tools';
import { buildServerInstructions } from './server-identity';
import {
  ALL_TOOLSETS,
  TOOLSETS_ENV,
  coreToolNamesFor,
  filterToolsByToolsets,
  requestedToolsets,
  toolsetsHint,
  toolsetStatus,
} from './toolsets';

const coreNames = (): string[] => CORE_TOOL_SCHEMAS.map((tool) => tool.name);

describe('core toolsets cover the catalogue', () => {
  test('the group names are the ones the switch knows', () => {
    expect([...CORE_TOOLSET_NAMES].sort()).toEqual(Object.keys(CORE_TOOLSETS).sort());
    expect(CORE_TOOLSET_NAMES[0]).toBe('core');
    expect(DEFAULT_CORE_TOOLSETS).toEqual(['core']);
  });

  test('every core tool is in exactly one group, and no group names a stranger', () => {
    const seen = new Map<string, number>();
    for (const name of CORE_TOOLSET_NAMES) {
      for (const tool of CORE_TOOLSETS[name]) seen.set(tool, (seen.get(tool) ?? 0) + 1);
    }
    const twice = [...seen].filter(([, count]) => count > 1).map(([tool]) => tool);
    expect(twice).toEqual([]);
    expect([...seen.keys()].sort()).toEqual(coreNames().sort());
  });

  test('"all" is every group at once', () => {
    expect(coreToolNamesFor([ALL_TOOLSETS]).sort()).toEqual(coreNames().sort());
  });
});

describe('the switch', () => {
  test('nothing asked means the default groups', () => {
    const saved = process.env[TOOLSETS_ENV];
    delete process.env[TOOLSETS_ENV];
    expect(requestedToolsets()).toEqual([...DEFAULT_CORE_TOOLSETS]);
    expect(requestedToolsets('')).toEqual([...DEFAULT_CORE_TOOLSETS]);
    if (saved !== undefined) process.env[TOOLSETS_ENV] = saved;
  });

  test('names split on commas and spaces, case free, strangers dropped', () => {
    expect(requestedToolsets('Performance, FILES')).toEqual(['performance', 'files']);
    expect(requestedToolsets('core watch')).toContain('watch');
    expect(requestedToolsets('chrome_do_the_global_warmup')).toEqual([...DEFAULT_CORE_TOOLSETS]);
    expect(requestedToolsets('fn,fn,fn')).toEqual(['fn']);
  });

  test('the environment is what a session that passes nothing gets', () => {
    const saved = process.env[TOOLSETS_ENV];
    process.env[TOOLSETS_ENV] = 'core,records';
    try {
      expect(requestedToolsets()).toEqual(['core', 'records']);
    } finally {
      if (saved === undefined) delete process.env[TOOLSETS_ENV];
      else process.env[TOOLSETS_ENV] = saved;
    }
  });
});

describe('what a listing keeps', () => {
  const tool = (name: string): { name: string } => ({ name });
  const ALL_CORE = coreNames();

  test('a core tool of an off group is out, one of an on group is in', () => {
    const listed = filterToolsByToolsets(ALL_CORE.map(tool), ['core']).map((t) => t.name);
    expect(listed.sort()).toEqual(coreToolsInToolsets(['core']).sort());
    expect(listed).not.toContain(CORE_TOOL_NAMES.BROWSER.HISTORY);
    expect(listed).toContain(CORE_TOOL_NAMES.BROWSER.WEB_FETCHER);
  });

  test('adding a group adds exactly its tools', () => {
    const base = filterToolsByToolsets(ALL_CORE.map(tool), ['core']).map((t) => t.name);
    const withRecords = filterToolsByToolsets(ALL_CORE.map(tool), ['core', 'records']).map(
      (t) => t.name,
    );
    expect(withRecords.length - base.length).toBe(CORE_TOOLSETS.records.length);
    for (const name of CORE_TOOLSETS.records) expect(withRecords).toContain(name);
  });

  test('module tools are the module switch’s, not this one’s', () => {
    const listed = filterToolsByToolsets(
      [
        { name: CORE_TOOL_NAMES.BROWSER.HISTORY },
        { name: 'workato_recipe_run' },
        tool('chrome_lease_tab'),
      ],
      ['core'],
    ).map((t) => t.name);
    expect(listed).toEqual(['workato_recipe_run', 'chrome_lease_tab']);
  });

  test('"all" lists the whole catalogue, as before the switch', () => {
    expect(filterToolsByToolsets(ALL_CORE.map(tool), [ALL_TOOLSETS]).map((t) => t.name)).toEqual(
      coreNames(),
    );
  });
});

describe('the cost, which is the point', () => {
  const chars = (tools: unknown): number => JSON.stringify(tools).length;

  test('the default surface is a small part of the whole one', () => {
    const full = servedToolList([], CORE_AUTO_FILE_RULES, [ALL_TOOLSETS]);
    const core = servedToolList([], CORE_AUTO_FILE_RULES, [...DEFAULT_CORE_TOOLSETS]);
    // 55 tools, ~90 KB, ~20k tokens of schema (measured with gpt-tokenizer on
    // the served JSON: 4.5 characters per token here). The budget is the cost
    // of one request: a tool that joins the default surface must be paid for
    // in this line, not silently.
    expect(full).toHaveLength(CORE_TOOL_SCHEMAS.length);
    expect(chars(full)).toBeGreaterThan(85_000);
    expect(core.length).toBeLessThan(20);
    expect(chars(core)).toBeLessThan(30_000);
    expect(chars(core) / chars(full)).toBeLessThan(0.35);
  });

  test('the handshake says what is off, and stays inside its own budget', () => {
    const saved = process.env[TOOLSETS_ENV];
    delete process.env[TOOLSETS_ENV];
    try {
      const text = buildServerInstructions([], () => false);
      expect(text).toContain(`${TOOLSETS_ENV}=${ALL_TOOLSETS} lists them.`);
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(1800);
      process.env[TOOLSETS_ENV] = ALL_TOOLSETS;
      expect(buildServerInstructions([], () => false)).not.toContain('Toolsets off');
    } finally {
      if (saved === undefined) delete process.env[TOOLSETS_ENV];
      else process.env[TOOLSETS_ENV] = saved;
    }
  });

  test('bridge_info reports the toolsets a session is listed under', () => {
    const info = buildBridgeInfo(
      { connected_profiles: [], session_context: null },
      { toolsets: [...DEFAULT_CORE_TOOLSETS] },
    );
    expect(info.toolsets?.off.length).toBeGreaterThan(0);
    expect(info.toolsets?.on).toEqual(['core']);
    expect(info.toolsets?.hidden).toBe(coreNames().length - coreToolsInToolsets(['core']).length);
    const whole = buildBridgeInfo(
      { connected_profiles: [], session_context: null },
      {
        toolsets: [ALL_TOOLSETS],
      },
    );
    // Everything listed: nothing to explain.
    expect(whole.toolsets).toBeUndefined();
  });
});

describe('a tool that is not listed still works', () => {
  test('a call names it and reaches the extension all the same', async () => {
    const sendRequest = jest
      .spyOn(profileRegistry, 'sendRequest')
      .mockResolvedValue({ status: 'success', data: { content: [{ type: 'text', text: 'ok' }] } });
    jest.spyOn(profileRegistry, 'getConnectedProfiles').mockReturnValue(['work']);
    jest.spyOn(profileRegistry, 'getActiveProfile').mockReturnValue('work');
    const router = createToolRouter({ toolsets: ['core'] });
    const listed = (await router.listTools()).tools.map((tool) => tool.name);
    expect(listed).not.toContain(CORE_TOOL_NAMES.BROWSER.HISTORY);

    const result: any = await router.handleToolCall(CORE_TOOL_NAMES.BROWSER.HISTORY, {});
    expect(result.isError).toBeFalsy();
    expect(
      sendRequest.mock.calls.some(
        (call) => (call[1] as { name?: string })?.name === CORE_TOOL_NAMES.BROWSER.HISTORY,
      ),
    ).toBe(true);
    router.close();
  });
});

describe('the hint a session reads', () => {
  test('names the off groups and counts what they hide', () => {
    const status = toolsetStatus(['core']);
    expect(status.on).toEqual(['core']);
    expect(status.off).toEqual(CORE_TOOLSET_NAMES.filter((name) => name !== 'core'));
    expect(status.hidden).toBe(coreNames().length - coreToolsInToolsets(['core']).length);
    const hint = toolsetsHint(['core']);
    expect(hint).toContain('Toolsets off:');
    expect(hint).toContain(String(status.hidden));
    expect(toolsetsHint([ALL_TOOLSETS])).toBe('');
  });
});
