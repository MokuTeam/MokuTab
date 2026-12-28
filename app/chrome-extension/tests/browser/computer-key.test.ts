import { expect, it } from 'vitest';
import { computerTool } from '@/entrypoints/background/tools/browser/computer';

it.each([
  ['Backspace', 'Backspace', 'Backspace', 8, 0, undefined],
  ['Enter', 'Enter', 'Enter', 13, 0, '\r'],
  ['ArrowLeft Delete', 'ArrowLeft', 'ArrowLeft', 37, 0, undefined],
  ['ctrl+a', 'a', 'KeyA', 65, 2, undefined],
  ['cmd+a', 'a', 'KeyA', 65, 4, undefined],
  ['Return', 'Enter', 'Enter', 13, 0, '\r'],
  ['F12', 'F12', 'F12', 123, 0, undefined],
])('dispatches %s with browser key codes', async (text, key, code, vk, modifiers, value) => {
  const result = await (computerTool as any).executeAction({ action: 'key', text }, { id: 83 });
  expect(result.isError).toBe(false);
  const events = (chrome.debugger.sendCommand as any).mock.calls
    .filter((call: unknown[]) => call[1] === 'Input.dispatchKeyEvent')
    .map((call: unknown[]) => call[2]);
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  expect(events[0]).toMatchObject({ ...base, type: value ? 'keyDown' : 'rawKeyDown' });
  expect(events[0].text).toBe(value);
  expect(events[1]).toEqual({ ...base, type: 'keyUp' });
  if (text === 'ctrl+a') expect(events[0].commands).toEqual(['selectAll']);
  if (text === 'ArrowLeft Delete') {
    const del = {
      ...base,
      key: 'Delete',
      code: 'Delete',
      windowsVirtualKeyCode: 46,
      nativeVirtualKeyCode: 46,
    };
    expect(events.slice(2)).toEqual([
      { ...del, type: 'rawKeyDown' },
      { ...del, type: 'keyUp' },
    ]);
  } else expect(events).toHaveLength(2);
});
