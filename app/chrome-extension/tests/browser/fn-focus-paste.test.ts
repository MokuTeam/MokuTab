import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  navigateAgentTab,
  openAgentTab,
  pasteAgentTab,
  promoteToOwnWindow,
} from '@/entrypoints/background/agent-tabs';
import { clearHeldTabs, markTabHeld } from '@/entrypoints/background/held-tabs';
import { __resetAgentTabRegistryForTest } from '@/entrypoints/background/agent-tab-registry';
import { __resetBeforeUnloadStateForTest } from '@/entrypoints/background/tools/browser/dialog-tracker';

describe('agent tabs: target.focus and paste', () => {
  type UpdatedListener = (
    id: number,
    change: { status?: string; url?: string },
    tab: chrome.tabs.Tab,
  ) => void;

  let updatedListeners: UpdatedListener[];

  beforeEach(() => {
    updatedListeners = [];
    document.body.innerHTML = '';
    delete (globalThis as Record<string, unknown>).__mokutabPasteBefore;

    (chrome as any).windows = {
      create: vi.fn().mockResolvedValue({
        id: 900,
        focused: true,
        tabs: [{ id: 901, active: true }],
      }),
      get: vi.fn().mockResolvedValue({ id: 900, focused: false }),
      update: vi.fn().mockResolvedValue({ id: 900, focused: true }),
    };
    (chrome as any).storage.session = {
      get: vi.fn().mockResolvedValue({}),
      set: vi.fn().mockResolvedValue(undefined),
    };
    (chrome.tabs as any).create = vi.fn().mockResolvedValue({ id: 902, active: false });
    (chrome.tabs as any).get = vi.fn().mockResolvedValue({
      id: 901,
      windowId: 900,
      active: true,
      url: 'https://example.com/old',
      status: 'complete',
    });
    (chrome.tabs as any).update = vi.fn().mockResolvedValue({ id: 901, active: true });
    (chrome.tabs as any).onUpdated = {
      addListener: vi.fn((fn: UpdatedListener) => updatedListeners.push(fn)),
      removeListener: vi.fn((fn: UpdatedListener) => {
        updatedListeners = updatedListeners.filter((l) => l !== fn);
      }),
    };
    (chrome.tabs as any).onRemoved = {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    };
    (chrome as any).scripting = {
      executeScript: vi.fn(async (details: { func: (...args: any[]) => any; args?: any[] }) => {
        const result = details.func(...(details.args ?? []));
        return [{ result }];
      }),
    };
    (chrome.debugger as any).getTargets = vi.fn().mockResolvedValue([]);
    (chrome.debugger as any).attach = vi.fn().mockResolvedValue(undefined);
    (chrome.debugger as any).detach = vi.fn().mockResolvedValue(undefined);
    (chrome.debugger as any).sendCommand = vi.fn().mockResolvedValue({});
  });

  afterEach(async () => {
    clearHeldTabs();
    __resetAgentTabRegistryForTest();
    await __resetBeforeUnloadStateForTest();
    vi.useRealTimers();
    document.body.innerHTML = '';
    delete (globalThis as Record<string, unknown>).__mokutabPasteBefore;
  });

  describe('openAgentTab', () => {
    it('opens own window focused, calls windows.update and tabs.update if needed, and returns focused: true', async () => {
      (chrome.windows.create as any).mockResolvedValueOnce({
        id: 910,
        focused: false,
        tabs: [{ id: 911, active: false }],
      });
      const res = await openAgentTab({
        url: 'https://example.com/login',
        own_window: true,
        focused: true,
      });
      expect(res).toEqual({ tabId: 911, windowId: 910, focused: true });
      expect(chrome.windows.create).toHaveBeenCalledWith({
        url: 'https://example.com/login',
        focused: true,
      });
      expect(chrome.windows.update).toHaveBeenCalledWith(910, { focused: true });
      expect(chrome.tabs.update).toHaveBeenCalledWith(911, { active: true });
    });

    it('focused: true implies own_window even when own_window is omitted', async () => {
      const res = await openAgentTab({ url: 'https://example.com/login', focused: true });
      expect(res).toEqual({ tabId: 901, windowId: 900, focused: true });
      expect(chrome.windows.create).toHaveBeenCalledWith({
        url: 'https://example.com/login',
        focused: true,
      });
      expect(chrome.tabs.update).not.toHaveBeenCalled();
    });

    it('refuses focused: true combined with own_window: false', async () => {
      await expect(
        openAgentTab({ url: 'https://example.com/login', own_window: false, focused: true }),
      ).rejects.toThrow(/focused requires own_window/);
      expect(chrome.windows.create).not.toHaveBeenCalled();
    });

    it('keeps unfocused behaviour and omits focused flag when focused is not set', async () => {
      const res = await openAgentTab({ url: 'https://example.com/login', own_window: true });
      expect(res).toEqual({ tabId: 901, windowId: 900 });
      expect(chrome.windows.create).toHaveBeenCalledWith({
        url: 'https://example.com/login',
        focused: false,
      });
    });
  });

  describe('navigateAgentTab', () => {
    function wireNavigationUpdates() {
      (chrome.tabs.update as any) = vi.fn(async (id: number, props: { url?: string }) => {
        if (props.url) {
          setTimeout(() => {
            updatedListeners.forEach((l) =>
              l(id, { status: 'loading', url: props.url }, {
                id,
                windowId: 900,
                url: props.url,
                status: 'loading',
              } as chrome.tabs.Tab),
            );
            updatedListeners.forEach((l) =>
              l(id, { status: 'complete' }, {
                id,
                windowId: 900,
                url: props.url,
                status: 'complete',
              } as chrome.tabs.Tab),
            );
          }, 0);
        }
        return { id, active: true };
      });
    }

    it('refocuses the window and activates the tab when focus is true and focus was taken', async () => {
      (chrome.tabs.get as any).mockResolvedValue({
        id: 901,
        windowId: 900,
        active: false,
        url: 'https://example.com/old',
        status: 'complete',
      });
      (chrome.windows.get as any).mockResolvedValue({ id: 900, focused: false });
      wireNavigationUpdates();

      const info = await navigateAgentTab({
        tabId: 901,
        url: 'https://example.com/next',
        timeout_ms: 1000,
        focus: true,
        windowId: 900,
      });
      expect(info).toMatchObject({ exists: true, url: 'https://example.com/next' });
      expect(chrome.windows.update).toHaveBeenCalledTimes(1);
      expect(chrome.windows.update).toHaveBeenCalledWith(900, { focused: true });
      expect(chrome.tabs.update).toHaveBeenCalledWith(901, { active: true });
      expect(chrome.tabs.update).toHaveBeenCalledWith(901, { url: 'https://example.com/next' });
    });

    it('refuses when the tab moved out of its expected windowId without focusing anything', async () => {
      (chrome.tabs.get as any).mockResolvedValue({
        id: 901,
        windowId: 999,
        active: false,
        url: 'https://example.com/old',
        status: 'complete',
      });

      await expect(
        navigateAgentTab({
          tabId: 901,
          url: 'https://example.com/next',
          timeout_ms: 1000,
          focus: true,
          windowId: 900,
        }),
      ).rejects.toThrow(/no longer in its window/);
      expect(chrome.windows.get).not.toHaveBeenCalled();
      expect(chrome.windows.update).not.toHaveBeenCalled();
      expect(chrome.tabs.update).not.toHaveBeenCalled();
    });

    it('reports windows.get errors instead of turning them into window-closed when tab still exists', async () => {
      (chrome.tabs.get as any).mockResolvedValue({
        id: 901,
        windowId: 900,
        active: true,
        url: 'https://example.com/old',
        status: 'complete',
      });
      (chrome.windows.get as any).mockRejectedValue(new Error('window service error'));

      await expect(
        navigateAgentTab({
          tabId: 901,
          url: 'https://example.com/next',
          timeout_ms: 1000,
          focus: true,
          windowId: 900,
        }),
      ).rejects.toThrow(/could not inspect function window/);
      expect(chrome.windows.update).not.toHaveBeenCalled();
    });

    it('skips window/tab focus updates when already focused and active, and leaves focus alone when focus is omitted', async () => {
      (chrome.tabs.get as any).mockResolvedValue({
        id: 901,
        windowId: 900,
        active: true,
        url: 'https://example.com/old',
        status: 'complete',
      });
      (chrome.windows.get as any).mockResolvedValue({ id: 900, focused: true });
      wireNavigationUpdates();

      await navigateAgentTab({
        tabId: 901,
        url: 'https://example.com/next',
        timeout_ms: 1000,
        focus: true,
        windowId: 900,
      });
      expect(chrome.windows.update).not.toHaveBeenCalled();
      expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
      expect(chrome.tabs.update).toHaveBeenCalledWith(901, { url: 'https://example.com/next' });

      (chrome.windows.get as any).mockResolvedValue({ id: 900, focused: false });
      await navigateAgentTab({
        tabId: 901,
        url: 'https://example.com/third',
        timeout_ms: 1000,
      });
      expect(chrome.windows.update).not.toHaveBeenCalled();
    });

    it('still navigates a non-focus tab after promoteToOwnWindow moves it to a new window', async () => {
      const opened = await openAgentTab({ url: 'https://example.com/start' });
      expect(opened).toEqual({ tabId: 902, windowId: 900 });
      (chrome.windows.update as any).mockClear();
      (chrome.tabs.get as any).mockResolvedValue({
        id: 902,
        windowId: 900,
        active: false,
        url: 'https://example.com/start',
        status: 'complete',
      });
      (chrome.windows.create as any).mockResolvedValueOnce({ id: 950 });
      await expect(promoteToOwnWindow(902)).resolves.toBe(950);

      (chrome.tabs.get as any).mockResolvedValue({
        id: 902,
        windowId: 950,
        active: true,
        url: 'https://example.com/start',
        status: 'complete',
      });
      wireNavigationUpdates();
      const info = await navigateAgentTab({
        tabId: 902,
        url: 'https://example.com/after-shot',
        timeout_ms: 1000,
      });
      expect(info).toMatchObject({ exists: true, url: 'https://example.com/after-shot' });
      expect(chrome.windows.update).not.toHaveBeenCalled();
    });
  });

  describe('pasteAgentTab', () => {
    it('refocuses on focus: true, stores hashed snapshot only, sends CDP paste events, detects same-length change, returns length only, and cleans up', async () => {
      const input = document.createElement('input');
      input.id = 'otp';
      input.value = '111111';
      const scrollSpy = vi.fn();
      input.scrollIntoView = scrollSpy;
      document.body.appendChild(input);

      (chrome.tabs.get as any).mockResolvedValue({
        id: 901,
        windowId: 900,
        active: false,
        url: 'https://example.com/otp',
        status: 'complete',
      });
      (chrome.windows.get as any).mockResolvedValue({ id: 900, focused: false });

      const calls: Array<{ method: string; params: any }> = [];
      const scriptResults: unknown[] = [];
      let snapshotDuringPaste: unknown;
      let checkCount = 0;

      (chrome.debugger.sendCommand as any) = vi.fn(
        async (_target: chrome.debugger.Debuggee, method: string, params: any) => {
          calls.push({ method, params });
          return {};
        },
      );
      (chrome.scripting.executeScript as any) = vi.fn(
        async (details: { func: (...args: any[]) => any; args?: any[] }) => {
          if (details.func.name === 'checkPasteValueInPage') {
            checkCount += 1;
            if (checkCount === 1) {
              snapshotDuringPaste = JSON.stringify(
                (globalThis as Record<string, unknown>).__mokutabPasteBefore,
              );
            }
            if (checkCount === 2) {
              // Same length, different characters: hash must detect the change.
              input.value = '222222';
            }
          }
          const result = details.func(...(details.args ?? []));
          scriptResults.push(result);
          return [{ result }];
        },
      );

      const result = await pasteAgentTab({
        tabId: 901,
        selector: '#otp',
        timeout_ms: 1000,
        focus: true,
        windowId: 900,
      });

      expect(result).toEqual({ length: 6 });
      expect(JSON.stringify(result)).not.toContain('222222');
      expect(JSON.stringify(scriptResults)).not.toContain('111111');
      expect(JSON.stringify(scriptResults)).not.toContain('222222');
      expect(snapshotDuringPaste).not.toContain('111111');
      expect(snapshotDuringPaste).toContain('6:');
      expect((globalThis as Record<string, unknown>).__mokutabPasteBefore).toBeUndefined();

      expect(chrome.windows.update).toHaveBeenCalledWith(900, { focused: true });
      expect(chrome.tabs.update).toHaveBeenCalledWith(901, { active: true });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(input);
      expect(chrome.debugger.attach).toHaveBeenCalledWith({ tabId: 901 }, '1.3');
      expect(calls).toEqual([
        {
          method: 'Input.dispatchKeyEvent',
          params: {
            type: 'keyDown',
            key: 'v',
            code: 'KeyV',
            windowsVirtualKeyCode: 86,
            modifiers: 2,
            commands: ['paste'],
          },
        },
        {
          method: 'Input.dispatchKeyEvent',
          params: {
            type: 'keyUp',
            key: 'v',
            code: 'KeyV',
            windowsVirtualKeyCode: 86,
            modifiers: 2,
          },
        },
      ]);
      expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 901 });
    });

    it('refuses when the tab moved out of its expected windowId before paste', async () => {
      (chrome.tabs.get as any).mockResolvedValue({
        id: 901,
        windowId: 999,
        active: false,
        url: 'https://example.com/otp',
        status: 'complete',
      });
      await expect(
        pasteAgentTab({ tabId: 901, selector: '#otp', focus: true, windowId: 900 }),
      ).rejects.toThrow(/no longer in its window/);
      expect(chrome.windows.update).not.toHaveBeenCalled();
      expect(chrome.debugger.attach).not.toHaveBeenCalled();
    });

    it('fails with a plain error when selector is missing or cannot take focus', async () => {
      await expect(pasteAgentTab({ tabId: 901, selector: '#absent' })).rejects.toThrow(
        /no element matched selector "#absent"/,
      );
      expect(chrome.debugger.attach).not.toHaveBeenCalled();

      const div = document.createElement('div');
      div.id = 'plain';
      div.scrollIntoView = vi.fn();
      document.body.appendChild(div);
      await expect(pasteAgentTab({ tabId: 901, selector: '#plain' })).rejects.toThrow(
        /could not take focus/,
      );
      expect(chrome.debugger.attach).not.toHaveBeenCalled();

      const disabled = document.createElement('input');
      disabled.id = 'off';
      disabled.disabled = true;
      disabled.scrollIntoView = vi.fn();
      document.body.appendChild(disabled);
      await expect(pasteAgentTab({ tabId: 901, selector: '#off' })).rejects.toThrow(
        /disabled and cannot take focus/,
      );
    });

    it('times out cleanly and removes __mokutabPasteBefore without leaking value when input does not change', async () => {
      vi.useFakeTimers();
      const input = document.createElement('input');
      input.id = 'otp';
      input.value = 'old-secret';
      input.scrollIntoView = vi.fn();
      document.body.appendChild(input);

      const scriptResults: unknown[] = [];
      (chrome.scripting.executeScript as any) = vi.fn(
        async (details: { func: (...args: any[]) => any; args?: any[] }) => {
          const result = details.func(...(details.args ?? []));
          scriptResults.push(result);
          return [{ result }];
        },
      );

      const pending = pasteAgentTab({
        tabId: 901,
        selector: '#otp',
        timeout_ms: 120,
      });
      const handled = expect(pending).rejects.toThrow(/did not change its value within 120 ms/);
      await vi.advanceTimersByTimeAsync(200);
      await handled;

      expect(JSON.stringify(scriptResults)).not.toContain('old-secret');
      expect((globalThis as Record<string, unknown>).__mokutabPasteBefore).toBeUndefined();
      expect(chrome.windows.update).not.toHaveBeenCalled();
    });

    it('refuses with held_by_person before focusing, injecting, or dispatching CDP paste', async () => {
      markTabHeld(901, true);
      let thrown: Error | undefined;
      try {
        await pasteAgentTab({ tabId: 901, selector: '#otp', focus: true, windowId: 900 });
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(JSON.parse(thrown!.message)).toEqual({
        error: {
          code: 'held_by_person',
          message: 'a person has control of this tab; retry later',
        },
      });
      expect(chrome.windows.update).not.toHaveBeenCalled();
      expect(chrome.tabs.update).not.toHaveBeenCalled();
      expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
      expect(chrome.debugger.attach).not.toHaveBeenCalled();
    });
  });
});
