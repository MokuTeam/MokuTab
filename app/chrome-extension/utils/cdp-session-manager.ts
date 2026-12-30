import { TOOL_NAMES } from '@mokuhub/mokutab-shared';

type OwnerTag = string;

interface TabSessionState {
  refCount: number;
  owners: Set<OwnerTag>;
  attachedByUs: boolean;
  screencastOp?: Promise<void>;
}

const DEBUGGER_PROTOCOL_VERSION = '1.3';

/** Default ceiling for one CDP command: a page that never answers must not hold a tool forever. */
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
/**
 * Commands that legitimately run long (user scripts, traces, big captures).
 * They get the bridge-call ceiling instead of the short default.
 */
const LONG_COMMAND_TIMEOUT_MS = 115_000;
const LONG_METHODS = new Set([
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.awaitPromise',
  'Tracing.end',
  'Page.captureScreenshot',
  'Network.getResponseBody',
  'DOMSnapshot.captureSnapshot',
  'Accessibility.getFullAXTree',
]);

/**
 * The first waiter starts the clock. All waiters share that deadline so a
 * capture that never ends costs one wait, even if the first waiter came late.
 */
const CAPTURE_TURN_MS = 2_000;
/** For one change of the screencast, with its place in the queue. A slow page can take seconds. */
const SCREENCAST_TIMEOUT_MS = 10_000;

/** The cheapest screencast there is, for an owner that only needs the page to draw. */
const ANY_FRAMES = { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 1 };

export interface SendCommandOptions {
  /** Reject when Chrome has not answered within this many ms. */
  timeoutMs?: number;
  /** False: fail when the session has ended, instead of attaching the debugger again. */
  attach?: boolean;
}

function commandTimeout(method: string, params: any, options?: SendCommandOptions): number {
  if (typeof options?.timeoutMs === 'number' && options.timeoutMs > 0) return options.timeoutMs;
  const base = LONG_METHODS.has(method) ? LONG_COMMAND_TIMEOUT_MS : DEFAULT_COMMAND_TIMEOUT_MS;
  // A command that carries its own CDP timeout (Runtime.evaluate) gets a little more than that.
  const own = typeof params?.timeout === 'number' ? params.timeout + 5_000 : 0;
  return Math.max(base, own);
}

class CDPSessionManager {
  private sessions = new Map<number, TabSessionState>();
  /**
   * Who uses the screencast of a tab. Chrome has one per session: a second start
   * fails, and one stop ends it for everybody.
   */
  private screencasts = new Map<number, Set<OwnerTag>>();
  /** The capture that Chrome works on, per tab, and until when others wait for it. */
  private captures = new Map<number, { done: Promise<void>; waitUntil?: number }>();

  constructor() {
    // The browser ends a session on its own when the user clicks Cancel on the
    // "being debugged" bar, DevTools takes over, or the target goes away. Our
    // own detach() does not fire this. Without it the tab would stay "attached
    // by us" forever and every later command would fail.
    try {
      chrome.debugger.onDetach.addListener((source) => {
        if (typeof source.tabId !== 'number') return;
        this.sessions.delete(source.tabId);
        this.screencasts.delete(source.tabId);
        this.tabOps.delete(source.tabId);
      });
    } catch {
      /* debugger API unavailable (tests) */
    }
  }

  private getState(tabId: number): TabSessionState | undefined {
    return this.sessions.get(tabId);
  }

  /** True while this extension holds a debugger session on the tab (any owner). */
  isAttached(tabId: number): boolean {
    return Boolean(this.getState(tabId)?.attachedByUs);
  }

  private setState(tabId: number, state: TabSessionState) {
    this.sessions.set(tabId, state);
  }

  /**
   * Attach and detach for one tab run one at a time. Without this, two first
   * attaches both saw "not attached" (the second failed with "Another debugger
   * is already attached"), and an attach during a detach bumped a state that was then deleted.
   */
  private tabOps = new Map<number, Promise<unknown>>();

  private serialize<T>(tabId: number, op: () => Promise<T>): Promise<T> {
    const previous = this.tabOps.get(tabId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(op);
    const tail = run.catch(() => undefined);
    this.tabOps.set(tabId, tail);
    tail.then(() => {
      if (this.tabOps.get(tabId) === tail) this.tabOps.delete(tabId);
    });
    return run;
  }

  attach(tabId: number, owner: OwnerTag = 'unknown'): Promise<void> {
    return this.serialize(tabId, async () => {
      const state = this.getState(tabId);
      if (state && state.attachedByUs) {
        state.refCount += 1;
        state.owners.add(owner);
        return;
      }

      // getTargets().attached counts every client. Chrome can share the tab.
      try {
        await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
      } catch (error) {
        if (!/another debugger is already attached/i.test(String(error))) throw error;
        // This extension still has a session from before a worker restart.
        await chrome.debugger.detach({ tabId });
        await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
      }
      this.setState(tabId, { refCount: 1, owners: new Set([owner]), attachedByUs: true });
    });
  }

  // Only end a leftover extension session. Another tool may have attached
  // while the caller was checking the target list.
  detachUntracked(tabId: number): Promise<void> {
    return this.serialize(tabId, async () => {
      if (!this.isAttached(tabId)) await chrome.debugger.detach({ tabId });
    });
  }

  detach(tabId: number, owner: OwnerTag = 'unknown'): Promise<void> {
    return this.serialize(tabId, async () => {
      const state = this.getState(tabId);
      if (!state) return; // Nothing to do

      // Update ownership/refcount
      if (state.owners.has(owner)) state.owners.delete(owner);
      state.refCount = Math.max(0, state.refCount - 1);

      if (state.refCount > 0) {
        // Still in use by other owners
        return;
      }

      // We are the last owner
      this.sessions.delete(tabId);
      this.screencasts.delete(tabId);
      try {
        if (state.attachedByUs) {
          await chrome.debugger.detach({ tabId });
        }
      } catch (e) {
        // Best-effort detach; ignore
      }
    });
  }

  /**
   * Convenience wrapper: ensures attach before fn, and balanced detach after.
   */
  async withSession<T>(tabId: number, owner: OwnerTag, fn: () => Promise<T>): Promise<T> {
    await this.attach(tabId, owner);
    try {
      return await fn();
    } finally {
      await this.detach(tabId, owner);
    }
  }

  /**
   * Send a CDP command. Requires that this manager has attached to the tab.
   * If not attached by us, will attempt a one-shot attach around the call.
   */
  async sendCommand<T = any>(
    tabId: number,
    method: string,
    params?: object,
    options?: SendCommandOptions,
  ): Promise<T> {
    const timeoutMs = commandTimeout(method, params, options);
    const run = (ms: number) => this.sendWithTimeout<T>(tabId, method, params, ms);
    const send = () =>
      method === 'Page.captureScreenshot' ? this.inTurn(tabId, timeoutMs, run) : run(timeoutMs);
    const state = this.getState(tabId);
    if (state && state.attachedByUs) {
      return send();
    }
    if (options?.attach === false) {
      throw new Error(`CDP ${method}: the debugger is not attached to tab ${tabId} any more.`);
    }
    // Fallback: temporary session
    return await this.withSession<T>(tabId, `send:${method}`, send);
  }

  /**
   * Captures of one tab take turns. One with a clip and a scale (the viewer,
   * zoom) changes how the page is shown while it runs. A second one at that
   * moment takes the change for the normal state and puts it back at its end:
   * the page stays shrunk and shifted, also for the person who opens the tab,
   * until the debugger is gone. The wait is part of `timeoutMs`; `capture` gets
   * what is left of it.
   */
  private async inTurn<T>(
    tabId: number,
    timeoutMs: number,
    capture: (timeLeftMs: number) => Promise<T>,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (let other = this.captures.get(tabId); other; other = this.captures.get(tabId)) {
      other.waitUntil ??= Date.now() + CAPTURE_TURN_MS;
      const waitMs = Math.min(other.waitUntil, deadline) - Date.now();
      if (waitMs <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const enough = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      });
      await Promise.race([other.done, enough]);
      clearTimeout(timer);
    }
    const timeLeftMs = deadline - Date.now();
    if (timeLeftMs <= 0) {
      throw new Error(
        `CDP Page.captureScreenshot on tab ${tabId} waited ${timeoutMs} ms for another capture of the tab.`,
      );
    }
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const turn = { done };
    this.captures.set(tabId, turn);
    try {
      return await capture(timeLeftMs);
    } finally {
      finish();
      if (this.captures.get(tabId) === turn) this.captures.delete(tabId);
    }
  }

  // A resize is one operation, including the stop. Keep the queue on the
  // session so a delayed restart cannot attach again after Cancel.
  private changeScreencast(
    tabId: number,
    kind: 'start' | 'stop',
    options: SendCommandOptions | undefined,
    change: (timeLeft: () => SendCommandOptions) => Promise<void>,
  ): Promise<void> {
    const session = this.getState(tabId);
    if (!session) return Promise.reject(new Error(`No debugger session on tab ${tabId}.`));
    const budget = options?.timeoutMs ?? SCREENCAST_TIMEOUT_MS;
    const deadline = Date.now() + budget;
    const expired = () => new Error(`Screencast on tab ${tabId} timed out after ${budget} ms.`);
    const timeLeft = () => {
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) throw expired();
      return { timeoutMs, attach: false };
    };
    let timer: ReturnType<typeof setTimeout>;
    const waiting = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(expired()), budget);
    });
    const run = (session.screencastOp ?? Promise.resolve()).then(() => {
      // A start hands its deadline to Chrome. A stop can outlive its caller.
      if (kind === 'start') clearTimeout(timer);
      if (this.getState(tabId) !== session) throw new Error(`Debugger detached from tab ${tabId}.`);
      return change(timeLeft);
    });
    // Timing out a waiter must not let the next call overtake the current one.
    const tail = run.catch(() => undefined);
    session.screencastOp = tail;
    tail.then(() => {
      if (kind === 'stop') clearTimeout(timer);
      if (session.screencastOp === tail) delete session.screencastOp;
    });
    return Promise.race([run, waiting]);
  }

  /**
   * Start the tab's screencast for one owner. With `params` a running one starts
   * again with them. Without, any frames will do, and a running one is shared.
   */
  async startScreencast(
    tabId: number,
    owner: OwnerTag,
    params?: object,
    options?: SendCommandOptions,
  ): Promise<void> {
    const shared = this.screencasts.get(tabId);
    if (shared?.size && !params && !this.getState(tabId)?.screencastOp) {
      shared.add(owner);
      return;
    }
    return this.changeScreencast(tabId, 'start', options, async (timeLeft) => {
      const initial = timeLeft();
      const shared = this.screencasts.get(tabId);
      if (shared?.size && !params) {
        shared.add(owner);
        return;
      }
      // An empty set means that a command failed. Start from a known state.
      const users = shared ?? new Set<OwnerTag>();
      this.screencasts.set(tabId, users);
      try {
        if (shared) {
          await this.sendCommand(tabId, 'Page.stopScreencast', undefined, initial);
          if (this.screencasts.get(tabId) !== users) {
            throw new Error(`Debugger detached from tab ${tabId}.`);
          }
        }
        users.add(owner);
        await this.sendCommand(tabId, 'Page.startScreencast', params ?? ANY_FRAMES, timeLeft());
      } catch (error) {
        // Chrome may still carry out a command that ran into its limit, but it
        // keeps their order: a stop sent now comes after it. The empty set
        // stays, so that the next start begins with a stop too.
        users.clear();
        if (this.screencasts.get(tabId) === users) {
          void this.sendCommand(tabId, 'Page.stopScreencast', undefined, {
            attach: false,
            timeoutMs: SCREENCAST_TIMEOUT_MS,
          }).catch(() => undefined);
        }
        throw error;
      }
    });
  }

  /** Whether the frames of the tab's screencast are meant for this owner too. */
  usesScreencast(tabId: number, owner: OwnerTag): boolean {
    return this.screencasts.get(tabId)?.has(owner) ?? false;
  }

  /** End one owner's use of the screencast. It stops with its last user. */
  async stopScreencast(
    tabId: number,
    owner: OwnerTag,
    options?: SendCommandOptions,
  ): Promise<void> {
    const session = this.getState(tabId);
    if (!session) return;
    const shared = this.screencasts.get(tabId);
    if (!session.screencastOp && (!shared || shared.size > 1)) {
      shared?.delete(owner);
      return;
    }
    return this.changeScreencast(tabId, 'stop', options, async () => {
      const users = this.screencasts.get(tabId);
      if (!users) return;
      users.delete(owner);
      if (users.size) return;
      // The caller can stop waiting, but the last user still owes Chrome a stop.
      await this.sendCommand(tabId, 'Page.stopScreencast', undefined, {
        attach: false,
        timeoutMs: SCREENCAST_TIMEOUT_MS,
      });
      if (this.screencasts.get(tabId) === users) this.screencasts.delete(tabId);
    });
  }

  private sendWithTimeout<T>(
    tabId: number,
    method: string,
    params: object | undefined,
    timeoutMs: number,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `CDP ${method} on tab ${tabId} got no answer within ${timeoutMs} ms ` +
              '(the page may be blocked by a JS dialog or hung).',
          ),
        );
      }, timeoutMs);
      Promise.resolve(chrome.debugger.sendCommand({ tabId }, method, params)).then(
        (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
}

export const cdpSessionManager = new CDPSessionManager();
