import { readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import { clickTool } from '@/entrypoints/background/tools/browser/interaction';
import { computerTool } from '@/entrypoints/background/tools/browser/computer';

const api = chrome as any;
let win: any;
let click: (id: string, double?: boolean) => Promise<any>;

beforeEach(() => {
  document.body.innerHTML = '';
  const frame = document.createElement('iframe');
  document.body.append(frame);
  win = frame.contentWindow;
  win.document.body.innerHTML =
    '<input id="first"><div id="box" tabindex="0"><p id="inside">a</p></div>' +
    '<button id="button">Go</button><textarea id="second"></textarea><p id="text">b</p>';
  win.chrome = api;
  win.Element.prototype.scrollIntoView = () => {};
  win.eval(readFileSync('inject-scripts/click-helper.js', 'utf8'));
  const listener = api.runtime.onMessage.addListener.mock.calls.at(-1)[0];
  click = (id, double = false) => {
    win.__claudeElementMap = { r: { deref: () => win.document.getElementById(id) } };
    return new Promise((resolve) =>
      listener({ action: 'clickElement', ref: 'r', double }, null, resolve),
    );
  };
  win.document.getElementById('first').focus();
});

const active = () => win.document.activeElement.id || win.document.activeElement.tagName;

it.each([
  ['second', 'second'],
  ['button', 'button'],
  ['inside', 'box'],
  ['text', 'BODY'],
])('a click on %s moves the focus to %s', async (id, focused) => {
  expect((await click(id)).success).toBe(true);
  expect(active()).toBe(focused);
});

it('moves the focus before mouseup and click', async () => {
  const seen: string[] = [];
  for (const type of ['mousedown', 'mouseup', 'click'])
    win.document.addEventListener(type, () => seen.push(type + ' ' + active()));
  await click('second');
  expect(seen).toEqual(['mousedown first', 'mouseup second', 'click second']);
});

it('keeps the focus where a widget passes it on', async () => {
  const doc = win.document;
  doc.getElementById('box').addEventListener('focus', () => doc.getElementById('second').focus());
  for (let i = 0; i < 2; i++) {
    await click('inside');
    expect(active()).toBe('second');
  }
});

it('finds the field inside a web component', async () => {
  const host = win.document.getElementById('text');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<input id="one"><input id="two">';
  root.elementFromPoint = () => root.getElementById('two');
  root.getElementById('one').focus();
  await click('text');
  expect(root.activeElement.id).toBe('two');
});

it('focuses the button around slotted text', async () => {
  const host = win.document.getElementById('box');
  host.removeAttribute('tabindex');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<button><slot></slot></button>';
  await click('inside');
  expect(root.activeElement.tagName).toBe('BUTTON');
});

it('leaves the focus alone when mousedown removes the element', async () => {
  win.document.addEventListener('mousedown', (e: any) => e.target.remove());
  await click('button');
  expect(active()).toBe('first');
});

it('keeps the focus when the page cancels mousedown', async () => {
  win.document.addEventListener('mousedown', (e: Event) => e.preventDefault());
  await click('button');
  expect(active()).toBe('first');
});

it.each([
  ['<button>Go</button>', 'button'],
  ['<input type="checkbox">', 'input'],
  ['<div tabindex="0">text</div>', 'div'],
  ['<p>text</p>', 'none'],
])('type inserts nothing with the focus on %s', async (html, selector) => {
  document.body.innerHTML = html;
  (document.querySelector(selector) as HTMLElement | null)?.focus();
  api.scripting = {
    executeScript: vi.fn(async ({ func, args }: any) => [{ result: func(...args) }]),
  };
  const response = await (computerTool as any).executeAction(
    { action: 'type', text: 'a' },
    { id: 82 },
  );
  expect(JSON.stringify(response)).toContain('text_not_inserted');
  const sent = api.debugger.sendCommand.mock.calls.map((call: any[]) => call[1]);
  expect(sent).not.toContain('Input.insertText');
});

it('types into an editable element', async () => {
  document.body.innerHTML = '<div tabindex="0"></div>';
  const field = document.querySelector('div')!;
  Object.defineProperty(field, 'isContentEditable', { value: true });
  field.focus();
  api.scripting = {
    executeScript: vi.fn(async ({ func, args }: any) => [{ result: func(...args) }]),
  };
  api.debugger.sendCommand.mockImplementationOnce(async () => {
    field.textContent = 'a';
  });
  const response = await (computerTool as any).executeAction(
    { action: 'type', text: 'a' },
    { id: 82 },
  );
  expect(JSON.parse(response.content[0].text).verified).toBe(true);
});

it('cannot verify text that an EditContext takes', async () => {
  document.body.innerHTML = '<div tabindex="0"></div>';
  const field = document.querySelector('div') as any;
  field.editContext = {};
  field.focus();
  api.scripting = {
    executeScript: vi.fn(async ({ func, args }: any) => [{ result: func(...args) }]),
  };
  const response = await (computerTool as any).executeAction(
    { action: 'type', text: 'a' },
    { id: 82 },
  );
  expect(JSON.parse(response.content[0].text).verified).toBe(false);
});

it.each(['type', 'key'])('%s returns the error of a failed click', async (action) => {
  vi.spyOn(clickTool, 'execute').mockResolvedValueOnce({
    content: [{ type: 'text', text: 'ref not found' }],
    isError: true,
  });
  const response = await (computerTool as any).executeAction(
    { action, text: 'a', ref: 'ref_1' },
    { id: 82 },
  );
  expect(JSON.stringify(response)).toContain('ref not found');
  expect(api.debugger.attach).not.toHaveBeenCalled();
});
