import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cdpSessionManager } from '@/utils/cdp-session-manager';

/** The viewer and a screenshot can work on one tab, and Chrome has one screencast per session. */

const chromeAny = globalThis.chrome as any;
const TAB = 71;
const LARGE = { format: 'jpeg', maxWidth: 1280 };

/** What Chrome does: the running screencast, or null. */
let screencast: any;

beforeEach(async () => {
  screencast = null;
  chromeAny.debugger.getTargets = vi.fn().mockResolvedValue([]);
  chromeAny.debugger.attach = vi.fn().mockResolvedValue(undefined);
  chromeAny.debugger.detach = vi.fn(async () => {
    screencast = null;
  });
  chromeAny.debugger.sendCommand = vi.fn(async (_target: any, method: string, params: any) => {
    if (method === 'Page.startScreencast') {
      if (screencast) throw new Error('Screencast is already active');
      screencast = params;
    }
    if (method === 'Page.stopScreencast') screencast = null;
    return {};
  });
  await cdpSessionManager.attach(TAB, 'viewer');
});

afterEach(async () => {
  await cdpSessionManager.detach(TAB, 'viewer');
});

describe('the screencast of a tab with two users', () => {
  it('goes on for the viewer when a screenshot is done', async () => {
    await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
    await cdpSessionManager.startScreencast(TAB, 'screenshot');
    expect(screencast).toEqual(LARGE);

    await cdpSessionManager.stopScreencast(TAB, 'screenshot');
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

  it('lets a screenshot share the stream at once while a resize gets no answer', async () => {
    vi.useFakeTimers();
    try {
      await cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      chromeAny.debugger.sendCommand.mockImplementationOnce(() => new Promise(() => {}));
      const finished: string[] = [];
      const resize = cdpSessionManager
        .startScreencast(TAB, 'viewer', { ...LARGE, maxWidth: 640 })
        .catch(() => finished.push('resize'));
      await vi.advanceTimersByTimeAsync(100);
      await cdpSessionManager.startScreencast(TAB, 'screenshot');
      expect(cdpSessionManager.usesScreencast(TAB, 'screenshot')).toBe(true);
      await cdpSessionManager.stopScreencast(TAB, 'screenshot');
      const close = cdpSessionManager
        .stopScreencast(TAB, 'viewer')
        .then(() => finished.push('close'));
      expect(finished).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(finished).toEqual(['resize', 'close']);
      await Promise.all([resize, close]);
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

  it('counts queue time against the timeout of the next command', async () => {
    vi.useFakeTimers();
    try {
      const send = chromeAny.debugger.sendCommand;
      send.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 750)));
      send.mockImplementationOnce(() => new Promise(() => {}));
      const start = cdpSessionManager.startScreencast(TAB, 'viewer', LARGE);
      const failed = vi.fn();
      const stop = cdpSessionManager
        .stopScreencast(TAB, 'viewer', { timeoutMs: 1_000 })
        .catch(failed);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(send).toHaveBeenCalledTimes(2);
      expect(failed).toHaveBeenCalledOnce();
      await Promise.all([start, stop]);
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
