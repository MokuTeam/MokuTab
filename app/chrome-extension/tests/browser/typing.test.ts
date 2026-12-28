import { beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { cdpSessionManager as manager } from '@/utils/cdp-session-manager';
import { computerTool } from '@/entrypoints/background/tools/browser/computer';
import { keyboardTool } from '@/entrypoints/background/tools/browser/keyboard';

const tab = { id: 82 };
const api = chrome as any;
const run = (action = 'type') => (computerTool as any).executeAction({ action, text: 'a' }, tab);

beforeEach(() => {
  api.debugger.getTargets = vi.fn().mockResolvedValue([]);
  api.scripting = {
    executeScript: vi.fn(async ({ func, args }: any) => [{ result: func(...args) }]),
  };
  document.body.innerHTML = '<textarea></textarea>';
  document.querySelector('textarea')!.focus();
});

it('tries attach even with another client', async () => {
  api.debugger.getTargets.mockResolvedValue([{ tabId: tab.id, attached: true }]);
  await manager.withSession(tab.id, 'computer', async () => {
    expect(api.debugger.attach).toHaveBeenCalledOnce();
    await manager.detachUntracked(tab.id);
    expect(api.debugger.detach).not.toHaveBeenCalled();
  });
});

it('recovers an untracked extension session once', async () => {
  api.debugger.attach.mockRejectedValueOnce(
    new Error('Another debugger is already attached to the tab'),
  );
  await manager.withSession(tab.id, 'computer', async () => {
    expect(api.debugger.attach).toHaveBeenCalledTimes(2);
    expect(api.debugger.detach).toHaveBeenCalledOnce();
  });
});

it.each(['type', 'key'])('reports refused attach for %s without fallback', async (action) => {
  const fallback = vi
    .spyOn(keyboardTool, 'execute')
    .mockResolvedValue({ content: [], isError: false });
  api.debugger.attach.mockRejectedValueOnce(new Error('Restricted target'));
  const response = await run(action);
  expect(response.isError).toBe(true);
  expect(JSON.stringify(response)).toContain('Restricted target');
  expect(fallback).not.toHaveBeenCalled();
  expect(api.debugger.detach).not.toHaveBeenCalled();
});

it('rejects unchanged text without returning the field', async () => {
  document.querySelector('textarea')!.value = 'private example';
  const response = await run();
  expect(response.isError).toBe(true);
  expect(JSON.stringify(response)).toContain('text_not_inserted');
  expect(JSON.stringify(response)).not.toContain('private example');
});

it('accepts reformatted text without exposing it', async () => {
  api.debugger.sendCommand.mockImplementationOnce(async () => {
    document.querySelector('textarea')!.value = 'formatted';
  });
  const response = await run();
  expect(JSON.parse(response.content[0].text).verified).toBe(true);
  expect(JSON.stringify(response)).not.toContain('formatted');
});

it('marks an inaccessible field unverified', async () => {
  api.scripting.executeScript.mockRejectedValue(new Error('unavailable'));
  expect(JSON.parse((await run()).content[0].text).verified).toBe(false);
});

it('checks printable keyboard events but allows shortcuts', async () => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const win = frame.contentWindow as any;
  win.document.body.innerHTML = '<input>';
  win.document.querySelector('input').focus();
  win.chrome = api;
  win.eval(readFileSync('inject-scripts/keyboard-helper.js', 'utf8'));
  const listener = api.runtime.onMessage.addListener.mock.calls.at(-1)[0];
  const send = (keys: string) =>
    new Promise<any>((resolve) => listener({ action: 'simulateKeyboard', keys }, null, resolve));
  expect((await send('Ctrl+A')).success).toBe(true);
  expect((await send('H,i')).error).toContain('text_not_inserted');
  for (const type of ['keydown', 'keypress']) {
    win.document.addEventListener(type, (e: Event) => e.preventDefault(), { once: true });
    expect((await send('j')).success).toBe(true);
  }
});

it.each(['input', 'beforeinput'])(
  'does not advise a retry after a handled %s in a frame',
  async (type) => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const doc = frame.contentDocument!;
    doc.body.innerHTML = '<textarea></textarea>';
    const field = doc.querySelector('textarea')!;
    field.focus();
    field.addEventListener(type, (e) => {
      e.stopPropagation();
      if (type === 'beforeinput') e.preventDefault();
      field.value = '';
    });
    api.debugger.sendCommand.mockImplementationOnce(async () => {
      if (type === 'input') field.value = 'example';
      field.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    });
    const result = await run();
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text).verified).toBe(false);
  },
);

it('still reports an unchanged field after an uncancelled beforeinput', async () => {
  api.debugger.sendCommand.mockImplementationOnce(async () => {
    document.activeElement!.dispatchEvent(
      new Event('beforeinput', { bubbles: true, cancelable: true }),
    );
  });
  expect((await run()).isError).toBe(true);
});

it.each([1, 2])('bounds probe %i even when document_idle never arrives', async (slow) => {
  vi.useFakeTimers();
  try {
    const execute = api.scripting.executeScript;
    if (slow === 2) execute.mockResolvedValueOnce([{ result: true }]);
    execute.mockImplementationOnce(() => new Promise(() => {}));
    const pending = run();
    await vi.advanceTimersByTimeAsync(1000);
    expect(execute).toHaveBeenCalledTimes(slow);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ injectImmediately: true }));
    expect(JSON.parse((await pending).content[0].text).verified).toBe(false);
    expect(api.debugger.sendCommand).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
