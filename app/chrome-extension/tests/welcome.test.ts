import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { STORAGE_KEYS } from '@/common/constants';
import {
  markWelcomeShown,
  openWelcomeOnce,
  welcomeOnInstalled,
} from '@/entrypoints/background/welcome';

describe('welcome page', () => {
  let store: Record<string, unknown>;
  const local = chrome.storage.local as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const tabs = chrome.tabs as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const runtime = chrome.runtime as unknown as Record<string, unknown>;
  let originalGetURL: unknown;

  beforeEach(() => {
    store = {};
    local.get.mockImplementation(async (key: string) =>
      key in store ? { [key]: store[key] } : {},
    );
    local.set.mockImplementation(async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    });
    tabs.create.mockClear();
    originalGetURL = runtime.getURL;
    runtime.getURL = (path: string) => `chrome-extension://test-extension-id${path}`;
  });

  afterEach(() => {
    local.get.mockReset().mockResolvedValue({});
    local.set.mockReset().mockResolvedValue(undefined);
    runtime.getURL = originalGetURL;
  });

  it('opens once, then never again on later install events (command-line loads)', async () => {
    expect(await openWelcomeOnce()).toBe(true);
    expect(await openWelcomeOnce()).toBe(false);
    expect(await openWelcomeOnce()).toBe(false);
    expect(tabs.create).toHaveBeenCalledTimes(1);
    expect(tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://test-extension-id/welcome.html',
    });
    expect(store[STORAGE_KEYS.WELCOME_SHOWN]).toBe(true);
  });

  it('does not open in a profile that got the extension as an update', async () => {
    await markWelcomeShown();
    expect(await openWelcomeOnce()).toBe(false);
    expect(tabs.create).not.toHaveBeenCalled();
  });

  it('opens on install only, and an update keeps later installs from opening it', async () => {
    await welcomeOnInstalled('chrome_update');
    expect(tabs.create).not.toHaveBeenCalled();
    await welcomeOnInstalled('update');
    await welcomeOnInstalled('install');
    expect(tabs.create).not.toHaveBeenCalled();
    store = {};
    await welcomeOnInstalled('install');
    await welcomeOnInstalled('install');
    expect(tabs.create).toHaveBeenCalledTimes(1);
  });

  it('skips the page when storage cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    local.get.mockRejectedValueOnce(new Error('storage unavailable'));
    expect(await openWelcomeOnce()).toBe(false);
    expect(tabs.create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does not throw when the flag cannot be written on update', async () => {
    local.set.mockRejectedValueOnce(new Error('quota'));
    await expect(markWelcomeShown()).resolves.toBeUndefined();
  });
});
