import { describe, expect, it, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  RESTART_EXIT_DEADLINE_MS,
  beginInFlightMcpCall,
  createIdleRestartPoller,
  createRestartHandler,
  defaultRealpathSync,
  endInFlightMcpCall,
  isInsideNodeModules,
  isNewerSameMajor,
  isSelfUpdateDisabled,
  parseVersion,
  readFlag,
  resetInFlightMcpCallsForTest,
  startUpdateChecker,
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
    resetInFlightMcpCallsForTest();
  });

  afterEach(() => {
    resetInFlightMcpCallsForTest();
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

  it('skips restart while in-flight MCP calls > 0 and restarts once they complete', () => {
    writeFlag({ version: '2.7.1', detected_at: '2026-12-05T00:00:00.000Z' });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const requestRestart = jest.fn();
    const poll = createIdleRestartPoller('2.7.0', requestRestart, {
      startedAt: 0,
      getLastActivityAt: () => 0,
      now: () => 15 * 60_000,
    });

    beginInFlightMcpCall();
    poll();
    poll();
    expect(requestRestart).not.toHaveBeenCalled();

    endInFlightMcpCall();
    poll();
    expect(requestRestart).toHaveBeenCalledTimes(1);
  });
});

describe('self-update install guards', () => {
  let tempDir: string;
  let stateDir: string;
  const origFetch = global.fetch;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-guard-test-'));
    stateDir = path.join(tempDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    process.env.MOKUTAB_UPDATE_STATE_DIR = stateDir;
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    global.fetch = origFetch;
    delete process.env.MOKUTAB_UPDATE_STATE_DIR;
    delete process.env.MOKUTAB_SELF_UPDATE;
    delete process.env.WORKATOMCP_SELF_UPDATE;
    fs.rmSync(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  describe('isInsideNodeModules', () => {
    it('accepts Unix and mixed-case Windows node_modules paths', () => {
      expect(
        isInsideNodeModules('/usr/local/lib/node_modules/@mokuhub/mokutab-bridge', 'linux'),
      ).toBe(true);
      expect(
        isInsideNodeModules(
          'C:\\Users\\user\\AppData\\Roaming\\npm\\Node_Modules\\@mokuhub\\mokutab-bridge',
          'win32',
        ),
      ).toBe(true);
    });

    it('rejects repo checkouts and paths with node_modules only as a substring', () => {
      expect(isInsideNodeModules('/home/user/work/MokuTab/app/native-server', 'linux')).toBe(false);
      expect(
        isInsideNodeModules('/tmp/my_node_modules_backup/@mokuhub/mokutab-bridge', 'linux'),
      ).toBe(false);
    });

    it('rejects a symlink inside node_modules that points to a repo checkout', () => {
      const repoDir = path.join(tempDir, 'repo', 'app', 'native-server');
      const scopeDir = path.join(tempDir, 'global', 'node_modules', '@mokuhub');
      const linkDir = path.join(scopeDir, 'mokutab-bridge');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(scopeDir, { recursive: true });
      fs.symlinkSync(repoDir, linkDir, 'dir');

      expect(isInsideNodeModules(linkDir)).toBe(false);
    });
  });

  describe('isSelfUpdateDisabled', () => {
    it('honors MOKUTAB_SELF_UPDATE=0, whitespace, and the 1.x fallback', () => {
      expect(isSelfUpdateDisabled({ MOKUTAB_SELF_UPDATE: '0' })).toBe(true);
      expect(isSelfUpdateDisabled({ MOKUTAB_SELF_UPDATE: ' 0 ' })).toBe(true);
      expect(isSelfUpdateDisabled({ WORKATOMCP_SELF_UPDATE: '0' })).toBe(true);
      expect(isSelfUpdateDisabled({ MOKUTAB_SELF_UPDATE: '1', WORKATOMCP_SELF_UPDATE: '0' })).toBe(
        false,
      );
      expect(isSelfUpdateDisabled({})).toBe(false);
    });
  });

  describe('defaultRealpathSync', () => {
    it('prefers fs.realpathSync.native on win32 and fs.realpathSync elsewhere', () => {
      if (typeof fs.realpathSync.native === 'function') {
        expect(defaultRealpathSync('win32')).toBe(fs.realpathSync.native);
      }
      expect(defaultRealpathSync('linux')).toBe(fs.realpathSync);
    });
  });

  describe('startUpdateChecker', () => {
    it('never spawns npm, fetches, writes a flag, or restarts from a repo layout', async () => {
      const repoPkgDir = path.join(tempDir, 'repo', 'app', 'native-server');
      fs.mkdirSync(repoPkgDir, { recursive: true });
      fs.writeFileSync(path.join(repoPkgDir, 'package.json'), JSON.stringify({ version: '2.7.0' }));
      writeFlag({ version: '2.7.1', detected_at: '2026-12-06T00:00:00.000Z' });

      jest.useFakeTimers();
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const requestRestart = jest.fn();
      const resolveGlobalNpmRoot = jest.fn(async () => ({
        ok: true as const,
        root: path.join(tempDir, 'global', 'node_modules'),
      }));

      await startUpdateChecker(requestRestart, {
        packageDir: repoPkgDir,
        resolveGlobalNpmRoot,
        startedAt: 0,
        getLastActivityAt: () => 0,
        now: () => 20 * 60_000,
      });

      expect(resolveGlobalNpmRoot).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]?.[0]).toContain('outside node_modules');

      await jest.advanceTimersByTimeAsync(20 * 60_000);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(requestRestart).not.toHaveBeenCalled();
      expect(readFlag()?.version).toBe('2.7.1');
    });

    it('never spawns npm, fetches, writes a flag, or restarts when MOKUTAB_SELF_UPDATE=0', async () => {
      const globalPkgDir = path.join(tempDir, 'node_modules', '@mokuhub', 'mokutab-bridge');
      fs.mkdirSync(globalPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(globalPkgDir, 'package.json'),
        JSON.stringify({ version: '2.7.0' }),
      );
      writeFlag({ version: '2.7.1', detected_at: '2026-12-06T00:00:00.000Z' });

      jest.useFakeTimers();
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const requestRestart = jest.fn();
      const resolveGlobalNpmRoot = jest.fn(async () => ({
        ok: true as const,
        root: path.join(tempDir, 'node_modules'),
      }));

      await startUpdateChecker(requestRestart, {
        packageDir: globalPkgDir,
        env: { MOKUTAB_SELF_UPDATE: '0' },
        resolveGlobalNpmRoot,
        startedAt: 0,
        getLastActivityAt: () => 0,
        now: () => 20 * 60_000,
      });

      expect(resolveGlobalNpmRoot).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]?.[0]).toContain('MOKUTAB_SELF_UPDATE=0');

      await jest.advanceTimersByTimeAsync(20 * 60_000);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(requestRestart).not.toHaveBeenCalled();
      expect(readFlag()?.version).toBe('2.7.1');
    });

    it('never writes a flag or calls requestRestart for a local non-global node_modules install', async () => {
      const globalRoot = path.join(tempDir, 'global', 'node_modules');
      const localPkgDir = path.join(
        tempDir,
        'project',
        'node_modules',
        '@mokuhub',
        'mokutab-bridge',
      );
      fs.mkdirSync(globalRoot, { recursive: true });
      fs.mkdirSync(localPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(localPkgDir, 'package.json'),
        JSON.stringify({ version: '2.7.0' }),
      );

      jest.useFakeTimers();
      const fetchMock = jest.fn(async () => ({
        ok: true,
        json: async () => ({ version: '2.7.1' }),
      }));
      global.fetch = fetchMock as unknown as typeof fetch;
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const requestRestart = jest.fn();
      const resolveGlobalNpmRoot = jest.fn(async () => ({
        ok: true as const,
        root: globalRoot,
      }));

      await startUpdateChecker(requestRestart, {
        packageDir: localPkgDir,
        env: {},
        resolveGlobalNpmRoot,
        startedAt: 0,
        getLastActivityAt: () => 0,
        now: () => 20 * 60_000,
      });

      expect(resolveGlobalNpmRoot).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]?.[0]).toContain('not the global npm install');

      await jest.advanceTimersByTimeAsync(20 * 60_000);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readFlag()).toBeNull();
      expect(requestRestart).not.toHaveBeenCalled();
    });

    it('fails closed when npm root -g fails or throws', async () => {
      const pkgDir = path.join(tempDir, 'node_modules', '@mokuhub', 'mokutab-bridge');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '2.7.0' }));

      jest.useFakeTimers();
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const requestRestart = jest.fn();

      await startUpdateChecker(requestRestart, {
        packageDir: pkgDir,
        env: {},
        resolveGlobalNpmRoot: async () => ({ ok: false, reason: 'timeout' }),
        startedAt: 0,
        getLastActivityAt: () => 0,
        now: () => 20 * 60_000,
      });

      await startUpdateChecker(requestRestart, {
        packageDir: pkgDir,
        env: {},
        resolveGlobalNpmRoot: async () => {
          throw new Error('boom');
        },
        startedAt: 0,
        getLastActivityAt: () => 0,
        now: () => 20 * 60_000,
      });

      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy.mock.calls[0]?.[0]).toContain('could not verify global npm install');
      expect(errorSpy.mock.calls[1]?.[0]).toContain('could not verify global npm install');

      await jest.advanceTimersByTimeAsync(20 * 60_000);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readFlag()).toBeNull();
      expect(requestRestart).not.toHaveBeenCalled();
    });

    it('still detects updates and triggers idle restart when running from the global npm install', async () => {
      const globalRoot = path.join(tempDir, 'node_modules');
      const globalPkgDir = path.join(globalRoot, '@mokuhub', 'mokutab-bridge');
      fs.mkdirSync(globalPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(globalPkgDir, 'package.json'),
        JSON.stringify({ version: '2.7.0' }),
      );

      jest.useFakeTimers();
      const fetchMock = jest.fn(async () => ({
        ok: true,
        json: async () => ({ version: '2.7.1' }),
      }));
      global.fetch = fetchMock as unknown as typeof fetch;
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const requestRestart = jest.fn();

      await startUpdateChecker(requestRestart, {
        packageDir: globalPkgDir,
        env: {},
        resolveGlobalNpmRoot: async () => ({ ok: true, root: globalRoot }),
        startedAt: 0,
        getLastActivityAt: () => 0,
        now: () => 20 * 60_000,
      });

      await jest.advanceTimersByTimeAsync(35_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readFlag()?.version).toBe('2.7.1');

      await jest.advanceTimersByTimeAsync(60_000);
      expect(requestRestart).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
    });
  });
});
