import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workatoSwitchEnvironmentTool } from '@/entrypoints/background/modules/workato/tools/workato/switch-environment';
import {
  invalidateTabContext,
  resetSessionContextInvalidationForTests,
} from '@/entrypoints/background/modules/workato/tools/workato/session-context';

type UpdatedListener = (
  tabId: number,
  changeInfo: chrome.tabs.TabChangeInfo,
  tab: chrome.tabs.Tab,
) => void;

let currentTeam = { id: 2345678, name: 'Allowed Corp' };
let currentEnv = { id: 2345679, name: 'Development', type: 'dev' };
const teams = [
  { id: 2345678, name: 'Allowed Corp' },
  { id: 2345680, name: 'Other Corp' },
  { id: 1234567, name: 'Blocked Corp' },
];
const environments = [
  { id: 2345679, name: 'Development', type: 'dev' },
  { id: 1234568, name: 'Production', type: 'prod' },
];

let tabsUpdate: ReturnType<typeof vi.fn>;
let updatedListeners: UpdatedListener[];

beforeEach(() => {
  invalidateTabContext();
  resetSessionContextInvalidationForTests();
  currentTeam = { id: 2345678, name: 'Allowed Corp' };
  currentEnv = { id: 2345679, name: 'Development', type: 'dev' };
  updatedListeners = [];

  const executeScript = vi.fn(async () => [
    {
      result: {
        ok: true,
        workspace: currentTeam,
        environment: currentEnv,
        environments,
        teams,
      },
    },
  ]);

  tabsUpdate = vi.fn(async (tabId: number, props: { url?: string }) => {
    const url = props.url ?? 'https://app.workato.com/';
    if (url.includes('team_id=1234567')) currentTeam = teams[2];
    if (url.includes('team_id=2345680')) currentTeam = teams[1];
    if (url.includes('environment_id=1234568')) currentEnv = environments[1];
    for (const fn of [...updatedListeners]) {
      fn(tabId, { status: 'loading' }, { id: tabId, url } as chrome.tabs.Tab);
      fn(tabId, { status: 'complete' }, {
        id: tabId,
        url: 'https://app.workato.com/',
      } as chrome.tabs.Tab);
    }
    return { id: tabId, url };
  });

  (globalThis as unknown as { chrome: unknown }).chrome = {
    scripting: { executeScript },
    tabs: {
      query: vi.fn(async () => [{ id: 42, url: 'https://app.workato.com/recipes/1' }]),
      get: vi.fn(async (tabId: number) => ({
        id: tabId,
        url: 'https://app.workato.com/recipes/1',
      })),
      update: tabsUpdate,
      onUpdated: {
        addListener: vi.fn((fn: UpdatedListener) => updatedListeners.push(fn)),
        removeListener: vi.fn((fn: UpdatedListener) => {
          updatedListeners = updatedListeners.filter((l) => l !== fn);
        }),
      },
      onRemoved: { addListener: vi.fn() },
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('workato_switch_environment _switch_deny', () => {
  it('refuses a resolved workspace name in the deny list before navigation', async () => {
    const res = await workatoSwitchEnvironmentTool.execute({
      workspace: 'Blocked Corp',
      environment: 'dev',
      _switch_deny: { profile: 'work', ids: [1234567] },
    } as any);

    expect(res.isError).toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toMatch(/^SwitchDenied:/);
    expect(text).toContain('profile "work"');
    expect(text).toContain('Blocked Corp (1234567)');
    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it('refuses a resolved environment name in the deny list before navigation', async () => {
    const res = await workatoSwitchEnvironmentTool.execute({
      environment: 'prod',
      _switch_deny: { profile: 'work', ids: [1234568] },
    } as any);

    expect(res.isError).toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toMatch(/^SwitchDenied:/);
    expect(text).toContain('profile "work"');
    expect(text).toContain('Production (1234568)');
    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it('allows switching when resolved target ids are not in the deny list', async () => {
    const res = await workatoSwitchEnvironmentTool.execute({
      environment: 'prod',
      _switch_deny: { profile: 'work', ids: [1234567] },
    } as any);

    expect(res.isError).toBe(false);
    expect(tabsUpdate).toHaveBeenCalledTimes(1);
    expect((tabsUpdate.mock.calls[0][1] as { url: string }).url).toContain(
      '/users/switch_environment?environment_id=1234568',
    );
  });

  it('refuses return_to targeting /users/switch_* endpoints', async () => {
    for (const returnTo of [
      '/users/switch_team?team_id=1234567&team_name=Blocked',
      '/users/switch_environment?environment_id=1234568',
      '/foo/../users/switch_team?team_id=1234567',
    ]) {
      const res = await workatoSwitchEnvironmentTool.execute({
        environment: 'prod',
        return_to: returnTo,
      });
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toContain('/users/switch_*');
    }
    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it('notes that the workspace switch already happened when an allowed workspace precedes a denied environment name', async () => {
    const res = await workatoSwitchEnvironmentTool.execute({
      workspace: 'Other Corp',
      environment: 'prod',
      _switch_deny: { profile: 'work', ids: [1234568] },
    } as any);

    expect(tabsUpdate).toHaveBeenCalledTimes(1);
    expect((tabsUpdate.mock.calls[0][1] as { url: string }).url).toContain(
      '/users/switch_team?team_id=2345680',
    );
    expect(res.isError).toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toMatch(/^SwitchDenied:/);
    expect(text).toContain('Production (1234568)');
    expect(text).toContain('The workspace switch already happened.');
  });
});
