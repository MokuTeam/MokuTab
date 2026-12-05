import { describe, expect, it, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  RESTART_EXIT_DEADLINE_MS,
  createIdleRestartPoller,
  createRestartHandler,
  isNewerSameMajor,
  parseVersion,
  readFlag,
  writeFlag,
  updateFlagPath,
  updateStateDir,
} from './update-checker';

describe('update-checker version logic', () => {
  it('parses plain x.y.z versions only', () => {
    expect(parseVersion('1.3.11')).toEqual([1, 3, 11]);
    expect(parseVersion(' 1.3.11 ')).toEqual([1, 3, 11]);
    expect(parseVersion('1.3.11-beta.1')).toBeNull();
    expect(parseVersion('1.3')).toBeNull();
    expect(parseVersion(undefined)).toBeNull();
    expect(parseVersion(42)).toBeNull();
  });

  it('accepts newer versions within the same major', () => {
    expect(isNewerSameMajor('1.3.12', '1.3.11')).toBe(true);
    expect(isNewerSameMajor('1.4.0', '1.3.11')).toBe(true);
  });

  it('rejects equal, older, cross-major, and malformed versions', () => {
    expect(isNewerSameMajor('1.3.11', '1.3.11')).toBe(false);
    expect(isNewerSameMajor('1.3.10', '1.3.11')).toBe(false);
    expect(isNewerSameMajor('2.0.0', '1.3.11')).toBe(false);
    expect(isNewerSameMajor('not-a-version', '1.3.11')).toBe(false);
    expect(isNewerSameMajor('1.4.0', 'garbage')).toBe(false);
  });
});

describe('update flag persistence', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-update-test-'));
    process.env.MOKUTAB_UPDATE_STATE_DIR = tempDir;
  });

  afterEach(() => {
    delete process.env.MOKUTAB_UPDATE_STATE_DIR;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('honors the state-dir override', () => {
    expect(updateStateDir()).toBe(tempDir);
    expect(updateFlagPath()).toBe(path.join(tempDir, 'update-pending.json'));
  });

  it('round-trips a flag', () => {
    expect(readFlag()).toBeNull();
    writeFlag({ version: '1.3.12', detected_at: '2026-08-18T00:00:00.000Z' });
    const flag = readFlag();
    expect(flag?.version).toBe('1.3.12');
    expect(flag?.detected_at).toBe('2026-08-18T00:00:00.000Z');
  });

  it('returns null for corrupt or versionless flags', () => {
    fs.writeFileSync(updateFlagPath(), 'not json');
    expect(readFlag()).toBeNull();
    fs.writeFileSync(updateFlagPath(), JSON.stringify({ detected_at: 'x' }));
    expect(readFlag()).toBeNull();
  });
});

describe('createRestartHandler', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('exits with 0 via the unrefd deadline when stop() never settles', () => {
    jest.useFakeTimers();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const unrefSpies: jest.Mock[] = [];
    const realSetTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation(((
      fn: (...args: any[]) => void,
      ms?: number,
    ) => {
      const handle = realSetTimeout(fn, ms);
      const origUnref = handle.unref?.bind(handle);
      const unrefMock = jest.fn(() => origUnref?.() ?? handle);
      (handle as any).unref = unrefMock;
      unrefSpies.push(unrefMock);
      return handle;
    }) as typeof setTimeout);

    const stop = jest.fn(() => new Promise<void>(() => {}));
    const requestRestart = createRestartHandler({ stop });

    requestRestart();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(unrefSpies).toHaveLength(1);
    expect(unrefSpies[0]).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();

    jest.advanceTimersByTime(RESTART_EXIT_DEADLINE_MS - 1);
    expect(exitSpy).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('exits with 0 when stop() rejects and ignores the deadline afterwards', async () => {
    jest.useFakeTimers();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stop = jest.fn(() => Promise.reject(new Error('close failed')));
    const requestRestart = createRestartHandler({ stop });

    requestRestart();
    await Promise.resolve();
    await Promise.resolve();

    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    jest.advanceTimersByTime(RESTART_EXIT_DEADLINE_MS);
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });

  it('ignores a second requestRestart call while the first is in flight', async () => {
    jest.useFakeTimers();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    let resolveStop!: () => void;
    const stop = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        }),
    );
    const requestRestart = createRestartHandler({ stop });

    requestRestart();
    requestRestart();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exitSpy).not.toHaveBeenCalled();

    resolveStop();
    await Promise.resolve();
    await Promise.resolve();

    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    jest.advanceTimersByTime(RESTART_EXIT_DEADLINE_MS);
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });

  it('exits with 0 immediately when stop() throws synchronously', () => {
    jest.useFakeTimers();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stop = jest.fn(() => {
      throw new Error('sync boom');
    });
    const requestRestart = createRestartHandler({ stop });

    requestRestart();

    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    jest.advanceTimersByTime(RESTART_EXIT_DEADLINE_MS);
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });
});

describe('createIdleRestartPoller', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-poller-test-'));
    process.env.MOKUTAB_UPDATE_STATE_DIR = tempDir;
  });

  afterEach(() => {
    delete process.env.MOKUTAB_UPDATE_STATE_DIR;
    fs.rmSync(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('triggers requestRestart and logs only once across repeated idle polls', () => {
    writeFlag({ version: '2.7.1', detected_at: '2026-12-05T00:00:00.000Z' });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const requestRestart = jest.fn();
    const poll = createIdleRestartPoller('2.7.0', requestRestart, {
      startedAt: 0,
      getLastActivityAt: () => 0,
      now: () => 15 * 60_000,
    });

    poll();
    poll();
    poll();

    expect(requestRestart).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});
