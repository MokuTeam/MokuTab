/**
 * WS /view/turn: one tab for a person, and nobody else, as long as the socket
 * lives. The bridge only carries: what is allowed and how it ends is decided
 * in the extension (turn.ts). docs/VIEWER-API.md has the contract.
 */
import { randomUUID } from 'node:crypto';
import { NativeMessageType } from '@mokuhub/mokutab-shared';
import { bridgeLeases } from '../mcp/tab-leases';
import { beginInFlightMcpCall, endInFlightMcpCall } from '../update-checker';
import { profileRegistry } from './profile-registry';
import { viewerStreamManager, type ViewerWebSocket } from './viewer-stream';

const MAX_TURNS = 8;
const OPEN_TIMEOUT_MS = 30_000;

interface Turn {
  id: string;
  socket: ViewerWebSocket;
  profile: string | null;
  open: boolean;
  release?: () => void;
}

const turns = new Map<string, Turn>();

function tell(turn: Turn, message: object): void {
  if (turn.socket.readyState === 1) turn.socket.send(JSON.stringify(message));
}

function finish(turn: Turn): void {
  if (!turns.delete(turn.id)) return;
  turn.release?.();
  endInFlightMcpCall();
}

/** Nothing is left to put back: say it and hang up. */
function over(turn: Turn, message: object): void {
  tell(turn, message);
  finish(turn);
  turn.socket.close(1000);
}

async function open(turn: Turn, message: Record<string, unknown>): Promise<void> {
  const { open: kind, profile, tab_id: tabId } = message;
  const refuse = (code: string, text: string) => over(turn, { error: text, code });
  if ((kind !== 'new' && kind !== 'tab') || typeof profile !== 'string') {
    return refuse('bad_request', 'The first message has to open a tab.');
  }
  if (profileRegistry.getConnectionSerial(profile) === null) {
    return refuse('no_profile', `Profile "${profile}" is not connected.`);
  }
  if (kind === 'tab') {
    if (typeof tabId !== 'number' || !bridgeLeases.findByTab(profile, tabId)) {
      return refuse('not_leased', 'No agent has leased this tab.');
    }
    if (viewerStreamManager.isHeld(profile, tabId)) {
      return refuse('held', 'A person has control of this tab already.');
    }
    turn.release = viewerStreamManager.hold(profile, tabId);
  }
  turn.profile = profile;
  try {
    const reply = await profileRegistry.sendRequest(
      profile,
      { turn: turn.id, ...(kind === 'tab' ? { tabId } : {}) },
      NativeMessageType.TURN_OPEN,
      OPEN_TIMEOUT_MS,
    );
    if (reply?.status !== 'success') throw new Error(reply?.error ?? 'The extension refused.');
    if (!turns.has(turn.id)) return;
    turn.release ??= viewerStreamManager.hold(profile, reply.data.tab);
    turn.open = true;
    tell(turn, { opened: reply.data.tab });
  } catch (error) {
    // It may still open after a timeout.
    profileRegistry.notify(profile, NativeMessageType.TURN_CLOSE, { turn: turn.id });
    const text = error instanceof Error ? error.message : String(error);
    const old = text.startsWith('unknown request type');
    refuse(old ? 'old_extension' : 'failed', old ? 'Update the MokuTab extension.' : text);
  }
}

function hear(turn: Turn, raw: unknown): void {
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(String(raw));
    if (typeof message !== 'object' || !message) throw new Error();
  } catch {
    const refusal = { error: 'Not a JSON object.', code: 'bad_request' };
    if (turn.profile === null) over(turn, refusal);
    else tell(turn, refusal);
    return;
  }
  if (turn.profile === null) void open(turn, message);
  else if (message.close === true) close(turn);
  else if (turn.open) {
    const { id, tab, session, loader, method, params } = message;
    const command = { turn: turn.id, id, tab, session, loader, method, params };
    profileRegistry.notify(turn.profile, NativeMessageType.TURN_COMMAND, command);
  } else tell(turn, { id: message.id, error: 'The tab is not open yet.' });
}

/** The extension puts the browser back and answers with `ended`. */
function close(turn: Turn): void {
  if (turn.profile !== null)
    profileRegistry.notify(turn.profile, NativeMessageType.TURN_CLOSE, { turn: turn.id });
}

export function attachTurn(socket: ViewerWebSocket): void {
  const turn: Turn = { id: randomUUID(), socket, profile: null, open: false };
  if (turns.size >= MAX_TURNS) {
    tell(turn, { error: `At most ${MAX_TURNS} turns at a time.`, code: 'too_many' });
    socket.close(1008);
    return;
  }
  turns.set(turn.id, turn);
  // Counts as work: the bridge must not restart for an update in the middle.
  beginInFlightMcpCall();
  socket.on('message', (raw: unknown) => hear(turn, raw));
  const gone = () => {
    if (!turns.has(turn.id)) return;
    close(turn);
    // The agent gets the tab back when the extension says that it is as before.
    if (turn.profile === null) finish(turn);
  };
  socket.on('close', gone);
  socket.on('error', gone);
}

let installed = false;

export function installTurns(): void {
  if (installed) return;
  installed = true;
  profileRegistry.onMessage(NativeMessageType.TURN_MESSAGE, (profile, payload) => {
    const turn = turns.get(payload?.turn);
    if (!turn || turn.profile !== profile) return;
    if (payload.message?.ended === undefined) tell(turn, payload.message);
    // Before `open` its answer says more.
    else if (turn.open || turn.socket.readyState !== 1) over(turn, payload.message);
  });
  profileRegistry.onDeregister((profile) => {
    for (const turn of [...turns.values()])
      if (turn.profile === profile) over(turn, { ended: 'browser_gone' });
  });
}

export function closeTurns(): void {
  for (const turn of [...turns.values()]) over(turn, { ended: 'bridge_stopped' });
}
