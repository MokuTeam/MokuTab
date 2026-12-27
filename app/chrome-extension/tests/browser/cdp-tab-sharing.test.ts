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
  afterEach(() => vi.useRealTimers());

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

    // One wait is enough: the next capture waits for its turn only.
    running[1].end();
    void screenshot();
    await vi.advanceTimersByTimeAsync(0);
    expect(running.map(({ clip }) => clip)).toEqual([true, false]);
    for (const entry of [...running]) entry.end();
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
    for (const entry of [...running]) entry.end();
  });

  it('of different tabs run at the same time', async () => {
    void viewer();
    void cdpSessionManager.sendCommand(TAB + 1, 'Page.captureScreenshot', {});
    await vi.waitFor(() => expect(running).toHaveLength(2));
    for (const entry of [...running]) entry.end();
  });
});
