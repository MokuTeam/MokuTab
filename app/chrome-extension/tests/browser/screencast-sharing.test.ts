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
