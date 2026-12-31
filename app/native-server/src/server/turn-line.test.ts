import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { bridgeLeases } from '../mcp/tab-leases';
import { getInFlightMcpCallCount } from '../update-checker';
import { Server } from './index';
import { profileRegistry } from './profile-registry';
import { attachTurn, closeTurns } from './turn-line';
import { viewerStreamManager } from './viewer-stream';

/** The extension of profile "work". */
class Extension extends EventEmitter {
  sent: any[] = [];
  open: (payload: any) => object | null = ({ tabId }) => ({
    status: 'success',
    data: { tab: tabId ?? 50 },
  });

  send(raw: string): void {
    const message = JSON.parse(raw);
    this.sent.push(message);
    if (message.type !== NativeMessageType.TURN_OPEN) return;
    const payload = this.open(message.payload);
    if (payload) this.say({ responseToRequestId: message.requestId, payload });
  }

  say(message: object): void {
    this.emit('message', Buffer.from(JSON.stringify(message)));
  }

  tell(message: object, turn = this.turn): void {
    this.say({ type: NativeMessageType.TURN_MESSAGE, payload: { turn, message } });
  }

  get turn(): string {
    return this.sent.find(({ type }) => type === NativeMessageType.TURN_OPEN)?.payload.turn;
  }

  of(type: NativeMessageType): any[] {
    return this.sent.filter((message) => message.type === type).map(({ payload }) => payload);
  }

  close(): void {
    this.emit('close');
  }
}

class Client extends EventEmitter {
  readyState = 1;
  got: any[] = [];

  send(raw: string): void {
    this.got.push(JSON.parse(raw));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  say(message: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(message)));
  }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
let server: Server;
let extension: Extension;

beforeEach(async () => {
  server = new Server();
  extension = new Extension();
  profileRegistry.register('work', extension);
});

afterEach(() => {
  closeTurns();
  extension.close();
  bridgeLeases.clear();
  jest.restoreAllMocks();
});

async function connect(first: object): Promise<Client> {
  const client = new Client();
  attachTurn(client);
  client.say(first);
  await settle();
  return client;
}

const lease = (tabId: number) =>
  bridgeLeases.add({ lease: 'L1', owner: 'o', profile: 'work', tabId, last_used: 1 } as any);

describe('opening', () => {
  test('opens a new tab, which then belongs to a person', async () => {
    const client = await connect({ open: 'new', profile: 'work' });
    expect(client.got).toEqual([{ opened: 50 }]);
    expect(viewerStreamManager.isHeld('work', 50)).toBe(true);
    expect(viewerStreamManager.heldTabIdsIn('work')).toEqual([50]);
  });

  test('opens the tab that an agent has leased', async () => {
    lease(7);
    const client = await connect({ open: 'tab', profile: 'work', tab_id: 7 });
    expect(client.got).toEqual([{ opened: 7 }]);
    expect(viewerStreamManager.isHeld('work', 7)).toBe(true);
  });

  test.each([
    [{ open: 'tab', profile: 'work', tab_id: 8 }, 'not_leased'],
    [{ open: 'new', profile: 'other' }, 'no_profile'],
    [{ open: 'window', profile: 'work' }, 'bad_request'],
    [{ method: 'Page.reload' }, 'bad_request'],
  ])('refuses %j', async (first, code) => {
    const client = await connect(first);
    expect(client.got).toEqual([{ error: expect.any(String), code }]);
    expect(client.readyState).toBe(3);
    expect(extension.of(NativeMessageType.TURN_OPEN)).toEqual([]);
  });

  test('refuses a first message that is no JSON', async () => {
    const client = new Client();
    attachTurn(client);
    client.emit('message', Buffer.from('hello'));
    expect(client.got[0].code).toBe('bad_request');
    expect(client.readyState).toBe(3);
  });

  test('refuses a tab that a person has already', async () => {
    lease(7);
    await connect({ open: 'tab', profile: 'work', tab_id: 7 });
    const second = await connect({ open: 'tab', profile: 'work', tab_id: 7 });
    expect(second.got[0].code).toBe('held');
    expect(viewerStreamManager.isHeld('work', 7)).toBe(true);
  });

  test('says that an older extension needs an update', async () => {
    extension.open = () => ({ status: 'error', error: 'unknown request type turn_open' });
    const client = await connect({ open: 'new', profile: 'work' });
    expect(client.got).toEqual([{ error: 'Update the MokuTab extension.', code: 'old_extension' }]);
  });

  test('gives a leased tab back when the extension refuses', async () => {
    lease(7);
    extension.open = () => ({ status: 'error', error: 'This tab shows no web page.' });
    const client = await connect({ open: 'tab', profile: 'work', tab_id: 7 });
    expect(client.got[0]).toEqual({ error: 'This tab shows no web page.', code: 'failed' });
    expect(viewerStreamManager.isHeld('work', 7)).toBe(false);
  });

  test('allows eight at a time', async () => {
    const all = [];
    for (let i = 0; i < 9; i++) all.push(await connect({ open: 'new', profile: 'work' }));
    expect(all[7].got[0]).toHaveProperty('opened');
    expect(all[8].got[0].code).toBe('too_many');
  });
});

describe('an open turn', () => {
  test('carries commands, answers and events of its own tab only', async () => {
    const client = await connect({ open: 'new', profile: 'work' });
    client.say({ id: 1, method: 'Page.reload', tab: 50, loader: 'L', turn: 'x', extra: 1 });
    expect(extension.of(NativeMessageType.TURN_COMMAND)).toEqual([
      { turn: extension.turn, id: 1, tab: 50, loader: 'L', method: 'Page.reload' },
    ]);
    extension.tell({ id: 1, result: {} });
    extension.tell({ event: 'Page.loadEventFired', tab: 50 });
    extension.tell({ event: 'Page.loadEventFired', tab: 51 }, 'another');
    expect(client.got.slice(1)).toEqual([
      { id: 1, result: {} },
      { event: 'Page.loadEventFired', tab: 50 },
    ]);
  });

  test('keeps the bridge from restarting for an update', async () => {
    const before = getInFlightMcpCallCount();
    const client = await connect({ open: 'new', profile: 'work' });
    expect(getInFlightMcpCallCount()).toBe(before + 1);
    client.close();
    extension.tell({ ended: 'closed' });
    expect(getInFlightMcpCallCount()).toBe(before);
  });

  test('ends when the client says so, after the browser is as before', async () => {
    const client = await connect({ open: 'new', profile: 'work' });
    client.say({ close: true });
    expect(extension.of(NativeMessageType.TURN_CLOSE)).toEqual([{ turn: extension.turn }]);
    expect(client.readyState).toBe(1);
    extension.tell({ ended: 'closed' });
    expect(client.got.at(-1)).toEqual({ ended: 'closed' });
    expect(client.readyState).toBe(3);
  });

  test('gives the tab back only after the extension has put it back', async () => {
    lease(7);
    const client = await connect({ open: 'tab', profile: 'work', tab_id: 7 });
    const free = jest.fn();
    viewerStreamManager.onHoldEnd('work', 7, free);
    client.close();
    expect(extension.of(NativeMessageType.TURN_CLOSE)).toHaveLength(1);
    expect(viewerStreamManager.isHeld('work', 7)).toBe(true);
    extension.tell({ ended: 'closed' });
    expect(viewerStreamManager.isHeld('work', 7)).toBe(false);
    expect(free).toHaveBeenCalledTimes(1);
  });

  test('is closed in the browser when the client left while it opened', async () => {
    extension.open = () => null;
    const client = await connect({ open: 'new', profile: 'work' });
    client.close();
    expect(extension.of(NativeMessageType.TURN_CLOSE)).toHaveLength(1);
  });

  test('ends with its browser and with the bridge', async () => {
    const one = await connect({ open: 'new', profile: 'work' });
    extension.close();
    expect(one.got.at(-1)).toEqual({ ended: 'browser_gone' });
    extension = new Extension();
    profileRegistry.register('work', extension);
    const two = await connect({ open: 'new', profile: 'work' });
    closeTurns();
    expect(two.got.at(-1)).toEqual({ ended: 'bridge_stopped' });
    expect(viewerStreamManager.heldTabIdsIn('work')).toEqual([]);
  });
});

test('needs the token, and no page can open it', async () => {
  const app = server.getInstance() as any;
  await app.ready();
  await expect(app.injectWS('/view/turn')).rejects.toThrow(/401/);
  const headers = { origin: 'https://evil.example' };
  await expect(app.injectWS('/view/turn', { headers })).rejects.toThrow(/403/);
  await app.close();
});
