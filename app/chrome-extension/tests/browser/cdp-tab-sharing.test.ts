import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cdpSessionManager } from '@/utils/cdp-session-manager';

/** The viewer and a screenshot can work on one tab, and Chrome has one screencast per session. */

const chromeAny = globalThis.chrome as any;
const TAB = 71;
const LARGE = { format: 'jpeg', maxWidth: 1280 };
const [onDetach] = chromeAny.debugger.onDetach.addListener.mock.calls[0];

/** What Chrome does: the running screencast, or null. */
let screencast: any;
let session: { line: Promise<unknown> };
function act(method: string, params: any, own = session) {
  if (own !== session) throw new Error('Debugger is not attached');
  if (method === 'Page.startScreencast') {
    if (screencast) throw new Error('Screencast is already active');
    screencast = params;
  }
  if (method === 'Page.stopScreencast') screencast = null;
  return {};
}

/** Chrome works through the commands of a session in order, also behind a slow one. */
function inOrder(work: (own: typeof session) => unknown) {
  const own = session;
  const answer = own.line.then(() => work(own));
  own.line = answer.catch(() => undefined);
  return answer;
}

beforeEach(async () => {
  screencast = null;
  chromeAny.debugger.getTargets = vi.fn().mockResolvedValue([]);
  chromeAny.debugger.attach = vi.fn(async () => {
    session = { line: Promise.resolve() };
  });
  chromeAny.debugger.detach = vi.fn(async () => {
    screencast = null;
  });
  chromeAny.debugger.sendCommand = vi.fn((_target: any, method: string, params: any) =>
    inOrder((own) => act(method, params, own)),
  );
  await cdpSessionManager.attach(TAB, 'viewer');
});

afterEach(async () => {
  await cdpSessionManager.detach(TAB, 'viewer');
});

describe('the screencast of a tab with two users', () => {
  it('goes on for the viewer when a screenshot is done', async () => {
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    const start = cdpSessionManager.startScreencast(TAB, 'screenshot');
    expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(true);
    await start;
    expect(screencast).toEqual(LARGE);

    const stop = cdpSessionManager.stopScreencast(TAB, 'screenshot');
    expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(false);
    await stop;
    expect(chromeAny.debugger.sendCommand).toHaveBeenCalledOnce();
    expect(screencast).toEqual(LARGE);

    await cdpSessionManager.stopScreencast(TAB, 'viewer');
    expect(screencast).toBeNull();
  });

  it('goes on for the screenshot when the viewer stops', async () => {
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    await cdpSessionManager.startScreencast(TAB, 'screenshot');

    await cdpSessionManager.stopScreencast(TAB, 'viewer');
    expect(screencast).not.toBeNull();

    await cdpSessionManager.stopScreencast(TAB, 'screenshot');
    expect(screencast).toBeNull();
  });

  it('gives the viewer its own size when it starts during a screenshot, or changes it', async () => {
    await cdpSessionManager.startScreencast(TAB, 'screenshot');
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    expect(screencast).toEqual(LARGE);

    await cdpSessionManager.startScreencast(TAB, 'viewer', { ...LARGE, maxWidth: 640 });
    expect(screencast).toEqual({ ...LARGE, maxWidth: 640 });
  });

  it('keeps the viewer when a restart and a new frame size come together', async () => {
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    const small = { ...LARGE, maxWidth: 640 };

    const resize = cdpSessionManager.startScreencast(TAB, 'viewer', small);
    const restart = cdpSessionManager
      .stopScreencast(TAB, 'viewer')
      .then(() => cdpSessionManager.startScreencast(TAB, 'viewer', small));
    const results = await Promise.allSettled([resize, restart]);

    expect(screencast).toEqual(small);
    expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(true);
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled']);
  });

  it('waits for the stop to finish before starting at the new size', async () => {
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    const send = chromeAny.debugger.sendCommand;
    send.mockClear();
    let finishStop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      finishStop = resolve;
    });
    send.mockImplementationOnce(async () => {
      await stopped;
      screencast = null;
    });
    const small = { ...LARGE, maxWidth: 640 };
    const resize = cdpSessionManager.startScreencast(TAB, 'viewer', small);
    const stop = cdpSessionManager.stopScreencast(TAB, 'viewer');
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const sent = send.mock.calls.map((call: any[]) => call[1]);
    finishStop();
    await Promise.all([resize, stop]);
    expect(sent).toEqual(['Page.stopScreencast']);
    expect(screencast).toBeNull();
    expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(false);
  });

  function holdNextCommand() {
    const send = chromeAny.debugger.sendCommand;
    let release!: () => void;
    let fail!: (error: Error) => void;
    const answer = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    send.mockImplementationOnce((_target: any, method: string, params: any) =>
      inOrder(async (own) => {
        await answer;
        return act(method, params, own);
      }),
    );
    return { release, fail };
  }

  it('removes the screenshot even when its stop timed out in the queue', async () => {
    vi.useFakeTimers();
    try {
      await cdpSessionManager.startScreencast(TAB, 'screenshot');
      const send = chromeAny.debugger.sendCommand;
      const { release } = holdNextCommand();
      const viewer = cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenLastCalledWith({ tabId: TAB }, 'Page.stopScreencast', undefined);
      const stop = cdpSessionManager.stopScreencast(TAB, 'screenshot', { timeoutMs: 1_000 });
      const timeout = expect(stop).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(1_000);
      await timeout;
      release();
      await viewer;
      expect(screencast).toEqual(LARGE);
      await cdpSessionManager.stopScreencast(TAB, 'viewer');
      expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(false);
      expect(screencast).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not bring back a viewer that stopped during a shared resize', async () => {
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    await cdpSessionManager.startScreencast(TAB, 'screenshot');
    const send = chromeAny.debugger.sendCommand;
    send.mockClear();
    const { release } = holdNextCommand();
    const small = { ...LARGE, maxWidth: 640 };
    const resize = cdpSessionManager.startScreencast(TAB, 'viewer', small);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const stop = cdpSessionManager.stopScreencast(TAB, 'viewer');
    release();
    await Promise.all([resize, stop]);
    expect(screencast).toEqual(small);
    await cdpSessionManager.stopScreencast(TAB, 'screenshot');
    expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(false);
    expect(screencast).toBeNull();
  });

  const owners = ['viewer', 'screenshot'];
  const changes = ['start', 'resize', 'stop'];
  const pairs = [
    // First change, initial users, delayed reply, expected users and width before the next change.
    ['start', 0, 'slow', ['viewer'], 16],
    ['start', 0, 'fail', [], null],
    ['start', 0, 'late', [], null],
    ['start', 0, 'detach', [], null],
    ['resize', 1, 'slow', ['viewer'], 640],
    ['resize', 1, 'fail', [], null],
    ['resize', 1, 'late', [], null],
    ['resize', 1, 'detach', [], null],
    ['resize', 1, 'slow start', ['viewer'], 640],
    ['resize', 1, 'fail start', [], null],
    ['resize', 1, 'detach start', [], null],
    ['resize', 1, 'late start', [], null],
    ['resize', 2, 'slow', owners, 640],
    ['resize', 2, 'fail', [], null],
    ['resize', 2, 'late', [], null],
    ['resize', 2, 'detach', [], null],
    ['resize', 2, 'slow start', owners, 640],
    ['resize', 2, 'fail start', [], null],
    ['resize', 2, 'detach start', [], null],
    ['resize', 2, 'late start', [], null],
    ['stop', 1, 'slow', [], null],
    ['stop', 1, 'fail', [], null],
    ['stop', 1, 'detach', [], null],
  ] as const;

  it.each(
    pairs.flatMap(([first, count, reply, users, width]) =>
      changes.flatMap((second) =>
        owners.map((owner) => ({ first, count, reply, users, width, second, owner })),
      ),
    ),
  )('$first ($count users, $reply) then $second for $owner', async (test) => {
    vi.useFakeTimers();
    try {
      const { first, count, reply, users, width, second, owner } = test;
      if (count) await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      if (count === 2) await cdpSessionManager.startScreencast(TAB, 'screenshot');
      const send = chromeAny.debugger.sendCommand;
      send.mockClear();
      let pending = holdNextCommand();
      const change = (action: string, user: string, maxWidth: number, timeoutMs: number) => {
        if (action === 'stop') return cdpSessionManager.stopScreencast(TAB, user, { timeoutMs });
        const params = action === 'resize' ? { ...LARGE, maxWidth } : undefined;
        return cdpSessionManager.startScreencast(TAB, user, params, { timeoutMs });
      };
      const one = change(first, 'viewer', 640, 1_000);
      await vi.advanceTimersByTimeAsync(0);
      const two = change(second, owner, 320, 2_000);
      const results = Promise.allSettled([one, two]);
      await vi.advanceTimersByTimeAsync(100);
      expect(send).toHaveBeenCalledOnce();
      if (reply.endsWith(' start')) {
        const restart = holdNextCommand();
        pending.release();
        await vi.advanceTimersByTimeAsync(100);
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[1][1]).toBe('Page.startScreencast');
        pending = restart;
      }
      if (reply.startsWith('late')) {
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(one).rejects.toThrow();
        pending.release();
        await vi.advanceTimersByTimeAsync(0);
      } else if (reply.startsWith('slow')) pending.release();
      else pending.fail(new Error('refused'));
      if (reply.startsWith('detach')) {
        screencast = null;
        onDetach({ tabId: TAB }, 'canceled_by_user');
      }
      const [a, b] = await results;
      const expected = new Set<string>(users);
      let expectedWidth: number | null = width;
      if (reply.startsWith('detach')) {
        expect([a.status, b.status]).toEqual(['rejected', 'rejected']);
        expect(send).toHaveBeenCalledTimes(reply === 'detach' ? 1 : 2);
        expect(cdpSessionManager.isAttached(TAB)).toBe(false);
      } else {
        expect(a.status).toBe(reply.startsWith('slow') ? 'fulfilled' : 'rejected');
        expect(b.status).toBe('fulfilled');
        if (second === 'stop') expected.delete(owner);
        else expected.add(owner);
        expectedWidth = second === 'resize' ? 320 : (width ?? 16);
      }
      for (const user of owners) {
        expect(cdpSessionManager.usesScreencast(TAB, user)).toBe(expected.has(user));
      }
      if (expected.size) expect(screencast.maxWidth).toBe(expectedWidth);
      else expect(screencast).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a late start even if nobody calls again', async () => {
    vi.useFakeTimers();
    try {
      const send = chromeAny.debugger.sendCommand;
      const { release } = holdNextCommand();
      const start = cdpSessionManager.startScreencast(TAB, 'viewer', LARGE, { timeoutMs: 1_000 });
      const failure = expect(start).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1_001);
      await failure;
      expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(false);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(send.mock.calls.map((call: any[]) => call[1])).toEqual([
        'Page.startScreencast',
        'Page.stopScreencast',
      ]);
      expect(screencast).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not share the old stream after both a resize and its cleanup failed', async () => {
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    const send = chromeAny.debugger.sendCommand;
    send.mockRejectedValueOnce(new Error('resize')).mockRejectedValueOnce(new Error('cleanup'));
    await expect(cdpSessionManager.startScreencast(TAB, 'viewer', LARGE)).rejects.toThrow('resize');
    expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(false);
    expect(screencast).toEqual(LARGE);
    await cdpSessionManager.startScreencast(TAB, 'screenshot');
    expect(screencast.maxWidth).toBe(16);
    await cdpSessionManager.stopScreencast(TAB, 'screenshot');
    expect(screencast).toBeNull();
  });

  it('does not send late cleanup to a new debugger session on the tab', async () => {
    vi.useFakeTimers();
    try {
      const { fail } = holdNextCommand();
      const start = cdpSessionManager.startScreencast(TAB, 'viewer', LARGE, { timeoutMs: 1_000 });
      const failure = expect(start).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1_001);
      await failure;
      onDetach({ tabId: TAB }, 'canceled_by_user');
      await cdpSessionManager.attach(TAB, 'viewer');
      await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      fail(new Error('old session ended'));
      await vi.advanceTimersByTimeAsync(0);
      const sent = chromeAny.debugger.sendCommand.mock.calls.map((call: any[]) => call[1]);
      expect(sent).toEqual([
        'Page.startScreencast',
        'Page.stopScreencast', // Behind the late start, still in the old session.
        'Page.startScreencast',
      ]);
      expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(true);
      expect(screencast).toEqual(LARGE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disarms the queue timer so it cannot reject a start before the command timer', async () => {
    vi.useFakeTimers();
    try {
      const { release } = holdNextCommand();
      const start = cdpSessionManager.startScreencast(TAB, 'viewer', LARGE, { timeoutMs: 1_000 });
      // Same deadline, after the queue timer was armed but before the command timer.
      setTimeout(release, 1_000);
      const result = Promise.allSettled([start]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(screencast).toEqual(LARGE);
      expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(true);
      expect((await result)[0].status).toBe('fulfilled');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start a screenshot after it timed out in the queue', async () => {
    vi.useFakeTimers();
    try {
      await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      const { release } = holdNextCommand();
      const resize = cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      await vi.advanceTimersByTimeAsync(0);
      const share = cdpSessionManager.startScreencast(TAB, 'screenshot', undefined, {
        timeoutMs: 1_000,
      });
      const result = Promise.allSettled([share]);
      await vi.advanceTimersByTimeAsync(1_000);
      release();
      await resize;
      await cdpSessionManager.stopScreencast(TAB, 'viewer');
      expect((await result)[0].status).toBe('rejected');
      expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(false);
      expect(screencast).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not stop an unused stream or block the next start', async () => {
    const send = chromeAny.debugger.sendCommand;
    await cdpSessionManager.stopScreencast(TAB, 'viewer');
    expect(send).not.toHaveBeenCalled();
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    expect(send).toHaveBeenCalledOnce();
    expect(screencast).toEqual(LARGE);
    await Promise.all([
      cdpSessionManager.stopScreencast(TAB, 'viewer'),
      cdpSessionManager.stopScreencast(TAB, 'screenshot'),
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(screencast).toBeNull();
  });

  it('orders a stop and a start of the same owner in one turn', async () => {
    await cdpSessionManager.startScreencast(TAB, 'screenshot');
    const stop = cdpSessionManager.stopScreencast(TAB, 'screenshot');
    const start = cdpSessionManager.startScreencast(TAB, 'screenshot');
    await Promise.all([stop, start]);
    expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(true);
    expect(screencast.maxWidth).toBe(16);
    await cdpSessionManager.stopScreencast(TAB, 'screenshot');
    expect(screencast).toBeNull();
  });

  it('queues a new start behind a stop for the same owner even before it joined', async () => {
    vi.useFakeTimers();
    try {
      await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      const { release } = holdNextCommand();
      const resize = cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      await vi.advanceTimersByTimeAsync(0);
      const stop = cdpSessionManager.stopScreencast(TAB, 'screenshot');
      const start = cdpSessionManager.startScreencast(TAB, 'screenshot');
      expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(false);
      release();
      await Promise.all([resize, stop, start]);
      await cdpSessionManager.stopScreencast(TAB, 'viewer');
      expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(true);
      expect(screencast).toEqual(LARGE);
      await cdpSessionManager.stopScreencast(TAB, 'screenshot');
      expect(screencast).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits the wait of a returning owner behind its own queued stop', async () => {
    vi.useFakeTimers();
    try {
      await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      await cdpSessionManager.startScreencast(TAB, 'screenshot');
      chromeAny.debugger.sendCommand.mockImplementationOnce(() => new Promise(() => {}));
      const finished: string[] = [];
      const resize = cdpSessionManager
        .startScreencast(TAB, 'viewer', { ...LARGE, maxWidth: 640 })
        .catch(() => finished.push('resize'));
      await vi.advanceTimersByTimeAsync(100);
      const stop = cdpSessionManager.stopScreencast(TAB, 'screenshot');
      const share = cdpSessionManager.startScreencast(TAB, 'screenshot', undefined, {
        timeoutMs: 1_000,
      });
      const timeout = expect(share).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(1_000);
      await timeout;
      expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(true);
      const close = cdpSessionManager.stopScreencast(TAB, 'viewer');
      expect(finished).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(finished).toEqual(['resize']);
      await Promise.all([resize, stop, close]);
      expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(false);
      expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(false);
      expect(screencast).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a viewer on a slow page the time to start', async () => {
    vi.useFakeTimers();
    try {
      chromeAny.debugger.sendCommand.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(resolve, 2_500, {})),
      );
      const start = cdpSessionManager
        .startScreencast(TAB, 'viewer', LARGE)
        .then(() => 'started', String);
      await vi.advanceTimersByTimeAsync(2_600);
      expect(await start).toBe('started');
      expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts queue time against the caller but lets the stop finish in its own time', async () => {
    vi.useFakeTimers();
    try {
      const send = chromeAny.debugger.sendCommand;
      const starting = holdNextCommand();
      const stopping = holdNextCommand();
      const start = cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      const failed = vi.fn();
      const stop = cdpSessionManager
        .stopScreencast(TAB, 'viewer', { timeoutMs: 1_000 })
        .catch(failed);
      await vi.advanceTimersByTimeAsync(750);
      starting.release();
      await vi.advanceTimersByTimeAsync(250);
      expect(send).toHaveBeenCalledTimes(2);
      expect(failed).toHaveBeenCalledOnce();
      await Promise.all([start, stop]);
      expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(false);
      const next = cdpSessionManager.startScreencast(TAB, 'screenshot');
      await vi.advanceTimersByTimeAsync(500);
      expect(send).toHaveBeenCalledTimes(2);
      stopping.release();
      await next;
      expect(screencast.maxWidth).toBe(16);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forgets every owner if the stream stopped and the new start failed', async () => {
    await cdpSessionManager.startScreencast(TAB, 'screenshot');
    const send = chromeAny.debugger.sendCommand;
    send
      .mockImplementationOnce(send.getMockImplementation())
      .mockRejectedValueOnce(new Error('refused'));
    await expect(cdpSessionManager.startScreencast(TAB, 'viewer', LARGE)).rejects.toThrow(
      'refused',
    );
    expect(screencast).toBeNull();
    expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(false);
    expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(false);
    await cdpSessionManager.startScreencast(TAB, 'screenshot');
    expect(screencast).not.toBeNull();
  });

  it('drops a queued resize with its session instead of attaching again', async () => {
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    chromeAny.debugger.attach.mockClear();
    chromeAny.debugger.sendCommand.mockImplementationOnce(() =>
      cdpSessionManager.detach(TAB, 'viewer'),
    );
    const results = await Promise.allSettled([
      cdpSessionManager.startScreencast(TAB, 'viewer', LARGE),
      cdpSessionManager.startScreencast(TAB, 'viewer', { ...LARGE, maxWidth: 640 }),
    ]);
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(chromeAny.debugger.attach).not.toHaveBeenCalled();
    expect(cdpSessionManager.usesScreencast(TAB, 'viewer')).toBe(false);
  });

  it('does not attach the debugger again to stop one that ended with its session', async () => {
    await cdpSessionManager.startScreencast(TAB, 'screenshot');
    await cdpSessionManager.detach(TAB, 'viewer');
    chromeAny.debugger.attach.mockClear();

    await cdpSessionManager.stopScreencast(TAB, 'screenshot');

    expect(chromeAny.debugger.attach).not.toHaveBeenCalled();
  });
});

describe('captures of a tab', () => {
  /** The captures that Chrome works on now, each with the way to end it. */
  let running: Array<{ clip: boolean; end: () => void }>;

  beforeEach(() => {
    running = [];
    chromeAny.debugger.sendCommand = vi.fn((_target: any, method: string, params: any) =>
      method === 'Page.captureScreenshot'
        ? new Promise((resolve) => {
            const entry = {
              clip: 'clip' in params,
              end: () => {
                running.splice(running.indexOf(entry), 1);
                resolve({ data: 'UE5H' });
              },
            };
            running.push(entry);
          })
        : Promise.resolve({}),
    );
  });
  afterEach(() => {
    for (const entry of [...running]) entry.end();
    vi.useRealTimers();
  });

  const viewer = () =>
    cdpSessionManager.sendCommand(TAB, 'Page.captureScreenshot', { clip: { scale: 0.5 } });
  const screenshot = () => cdpSessionManager.sendCommand(TAB, 'Page.captureScreenshot', {});
  const flush = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  it('take turns: two at a time leave the page shrunk and shifted', async () => {
    const all = [viewer(), screenshot(), viewer()];
    const order: boolean[] = [];
    for (let i = 0; i < 3; i += 1) {
      await flush();
      expect(running).toHaveLength(1);
      order.push(running[0].clip);
      running[0].end();
    }
    await Promise.all(all);
    expect(order).toEqual([true, false, true]);
  });

  it('do not wait for one that never ends', async () => {
    vi.useFakeTimers();
    void viewer().catch(() => undefined);
    void screenshot();
    await vi.advanceTimersByTimeAsync(1_900);
    expect(running.map(({ clip }) => clip)).toEqual([true]);

    await vi.advanceTimersByTimeAsync(200);
    expect(running.map(({ clip }) => clip)).toEqual([true, false]);
  });

  it('wait once for one that never ends, then take turns again', async () => {
    vi.useFakeTimers();
    void viewer();
    void screenshot();
    void screenshot();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(running.map(({ clip }) => clip)).toEqual([true, false]);

    running[1].end();
    await vi.advanceTimersByTimeAsync(0);
    expect(running.map(({ clip }) => clip)).toEqual([true, false]);
  });

  it('wait out a slow one, also when they come late in it', async () => {
    vi.useFakeTimers();
    const slow = viewer();
    await vi.advanceTimersByTimeAsync(1_500);
    void screenshot();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(running.map(({ clip }) => clip)).toEqual([true]);

    running[0].end();
    await slow;
    await vi.advanceTimersByTimeAsync(0);
    expect(running.map(({ clip }) => clip)).toEqual([false]);
  });

  it('count the wait as part of their own time', async () => {
    vi.useFakeTimers();
    void viewer().catch(() => undefined);
    const short = cdpSessionManager.sendCommand(
      TAB,
      'Page.captureScreenshot',
      {},
      { timeoutMs: 1_000 },
    );
    const outcome = expect(short).rejects.toThrow(/waited 1000 ms for another capture/);
    await vi.advanceTimersByTimeAsync(1_000);
    await outcome;
    // It never reached Chrome, and the next one still waits for the first.
    void screenshot();
    await vi.advanceTimersByTimeAsync(900);
    expect(running.map(({ clip }) => clip)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(200);
    expect(running.map(({ clip }) => clip)).toEqual([true, false]);
  });

  it('of different tabs run at the same time', async () => {
    void viewer();
    void cdpSessionManager.sendCommand(TAB + 1, 'Page.captureScreenshot', {});
    await vi.waitFor(() => expect(running).toHaveLength(2));
  });
});
