type KeySpec = { key: string; code: string; vk: number; text?: string };

const NAMED_KEYS: Record<string, KeySpec> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

export function resolveKey(main: string): KeySpec | undefined {
  const name = main.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, name)) return NAMED_KEYS[name];
  const upper = main.toUpperCase();
  if (/^f([1-9]|1[0-2])$/.test(name)) {
    return { key: upper, code: upper, vk: 111 + Number(name.slice(1)) };
  }
  if (main.length !== 1) return undefined;
  const code = /[a-z]/i.test(main) ? `Key${upper}` : /[0-9]/.test(main) ? `Digit${main}` : '';
  return { key: main, code, vk: code ? upper.charCodeAt(0) : 0, text: main };
}

export function keyEvents(spec: KeySpec, modifiers: number) {
  const { key, code, vk, text } = spec;
  const base = { key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  const printable = text !== undefined && (modifiers & ~8) === 0;
  // Chromium on macOS needs an explicit editing command for Control+A.
  const selectAll = modifiers === 2 && code === 'KeyA';
  return [
    {
      ...base,
      type: printable ? 'keyDown' : 'rawKeyDown',
      ...(printable ? { text } : {}),
      ...(selectAll ? { commands: ['selectAll'] } : {}),
    },
    { ...base, type: 'keyUp' },
  ];
}
