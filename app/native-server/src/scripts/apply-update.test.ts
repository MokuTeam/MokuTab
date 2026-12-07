import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { compareGlobalPackageDir as checkerCompareGlobalPackageDir } from '../update-checker';

const applyUpdate = require('./apply-update.cjs');

const SCRIPT_PATH = path.resolve(__dirname, 'apply-update.cjs');

describe('apply-update.cjs global install guard', () => {
  let tempDir: string;
  let stateDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokutab-apply-test-'));
    stateDir = path.join(tempDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function writeFlag(flag: Record<string, unknown>): string {
    const flagPath = path.join(stateDir, 'update-pending.json');
    fs.writeFileSync(flagPath, JSON.stringify(flag, null, 2), 'utf8');
    return flagPath;
  }

  function readFlag(flagPath: string): Record<string, unknown> | null {
    if (!fs.existsSync(flagPath)) return null;
    return JSON.parse(fs.readFileSync(flagPath, 'utf8'));
  }

  describe('compareGlobalPackageDir', () => {
    it('matches the global package directory after resolving parent symlinks', () => {
      const realRoot = path.join(tempDir, 'real-global', 'node_modules');
      const pkgDir = path.join(realRoot, '@mokuhub', 'mokutab-bridge');
      const symlinkRoot = path.join(tempDir, 'link-global-root');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.symlinkSync(realRoot, symlinkRoot, 'dir');

      const result = applyUpdate.compareGlobalPackageDir(pkgDir, symlinkRoot);
      expect(result.ok).toBe(true);
    });

    it('matches Windows paths case-insensitively', () => {
      const result = applyUpdate.compareGlobalPackageDir(
        'C:\\Users\\user\\AppData\\Roaming\\npm\\node_modules\\@mokuhub\\mokutab-bridge',
        'c:\\users\\user\\appdata\\roaming\\npm\\NODE_MODULES',
        {
          platform: 'win32',
          realpathSync: (p: string) => p,
        },
      );
      expect(result.ok).toBe(true);
    });

    it('rejects a repo checkout, local node_modules, and an npm-linked package', () => {
      const globalRoot = path.join(tempDir, 'global', 'node_modules');
      const repoDir = path.join(tempDir, 'repo', 'app', 'native-server');
      const localPkgDir = path.join(
        tempDir,
        'project',
        'node_modules',
        '@mokuhub',
        'mokutab-bridge',
      );
      const linkedScope = path.join(globalRoot, '@mokuhub');
      const linkedPkg = path.join(linkedScope, 'mokutab-bridge');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(localPkgDir, { recursive: true });
      fs.mkdirSync(linkedScope, { recursive: true });
      fs.symlinkSync(repoDir, linkedPkg, 'dir');

      expect(applyUpdate.compareGlobalPackageDir(repoDir, globalRoot).ok).toBe(false);
      expect(applyUpdate.compareGlobalPackageDir(localPkgDir, globalRoot).ok).toBe(false);
      expect(applyUpdate.compareGlobalPackageDir(linkedPkg, globalRoot).ok).toBe(false);
    });

    it('fails closed on empty global root or realpathSync failure', () => {
      expect(applyUpdate.compareGlobalPackageDir('/tmp/pkg', '').ok).toBe(false);
      expect(
        applyUpdate.compareGlobalPackageDir('/tmp/pkg', '/tmp/root', {
          realpathSync: () => {
            throw new Error('ENOENT');
          },
        }).ok,
      ).toBe(false);
    });

    it('uses fs.realpathSync.native on win32 and fs.realpathSync elsewhere', () => {
      if (typeof fs.realpathSync.native === 'function') {
        expect(applyUpdate.defaultRealpathSync('win32')).toBe(fs.realpathSync.native);
      }
      expect(applyUpdate.defaultRealpathSync('linux')).toBe(fs.realpathSync);
    });

    it('matches update-checker compareGlobalPackageDir across all layouts', () => {
      const globalRoot = path.join(tempDir, 'global', 'node_modules');
      const repoDir = path.join(tempDir, 'repo', 'app', 'native-server');
      const localPkg = path.join(tempDir, 'project', 'node_modules', '@mokuhub', 'mokutab-bridge');
      const linkedScope = path.join(globalRoot, '@mokuhub');
      const linkedPkg = path.join(linkedScope, 'mokutab-bridge');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(localPkg, { recursive: true });
      fs.mkdirSync(linkedScope, { recursive: true });
      fs.symlinkSync(repoDir, linkedPkg, 'dir');

      const symlinkRoot = path.join(tempDir, 'symlink-root');
      const realRoot = path.join(tempDir, 'real-root', 'node_modules');
      const realGlobalPkg = path.join(realRoot, '@mokuhub', 'mokutab-bridge');
      fs.mkdirSync(realGlobalPkg, { recursive: true });
      fs.symlinkSync(realRoot, symlinkRoot, 'dir');

      const fixtures: Array<{
        name: string;
        packageDir: string;
        globalRoot: string;
        opts?: { platform?: NodeJS.Platform; realpathSync?: (p: string) => string };
        expectedOk: boolean;
      }> = [
        { name: 'global', packageDir: realGlobalPkg, globalRoot: realRoot, expectedOk: true },
        {
          name: 'global with symlink root',
          packageDir: realGlobalPkg,
          globalRoot: symlinkRoot,
          expectedOk: true,
        },
        { name: 'repo', packageDir: repoDir, globalRoot, expectedOk: false },
        { name: 'local node_modules', packageDir: localPkg, globalRoot, expectedOk: false },
        { name: 'npm link', packageDir: linkedPkg, globalRoot, expectedOk: false },
        {
          name: 'win32 case match',
          packageDir:
            'C:\\Users\\User\\AppData\\Roaming\\npm\\node_modules\\@mokuhub\\mokutab-bridge',
          globalRoot: 'c:\\users\\user\\appdata\\roaming\\npm\\NODE_MODULES',
          opts: { platform: 'win32', realpathSync: (p) => p },
          expectedOk: true,
        },
        {
          name: 'win32 mismatch',
          packageDir: 'C:\\Work\\MokuTab\\app\\native-server',
          globalRoot: 'C:\\Users\\User\\AppData\\Roaming\\npm\\node_modules',
          opts: { platform: 'win32', realpathSync: (p) => p },
          expectedOk: false,
        },
      ];

      for (const fixture of fixtures) {
        const applyRes = applyUpdate.compareGlobalPackageDir(
          fixture.packageDir,
          fixture.globalRoot,
          fixture.opts,
        );
        const checkerRes = checkerCompareGlobalPackageDir(
          fixture.packageDir,
          fixture.globalRoot,
          fixture.opts,
        );
        expect({ fixture: fixture.name, ok: applyRes.ok }).toEqual({
          fixture: fixture.name,
          ok: fixture.expectedOk,
        });
        expect({ fixture: fixture.name, ok: checkerRes.ok }).toEqual({
          fixture: fixture.name,
          ok: applyRes.ok,
        });
      }
    });
  });

  describe('main', () => {
    it('does nothing and never runs npm when no flag is pending', () => {
      const spawnCalls: Array<{ command: string; args: string[] }> = [];
      const logs: string[] = [];

      const res = applyUpdate.main({
        env: { MOKUTAB_UPDATE_STATE_DIR: stateDir },
        packageDir: path.join(tempDir, 'repo'),
        log: (msg: string) => logs.push(msg),
        spawnSync: (command: string, args: string[]) => {
          spawnCalls.push({ command, args });
          return { status: 0, stdout: '', stderr: '' };
        },
      });

      expect(res).toEqual({ action: 'none' });
      expect(spawnCalls).toHaveLength(0);
      expect(logs).toHaveLength(0);
    });

    it('skips without running npm or touching the flag when MOKUTAB_SELF_UPDATE=0', () => {
      const flagPath = writeFlag({
        version: '2.7.1',
        detected_at: '2026-12-06T00:00:00.000Z',
      });
      const pkgDir = path.join(tempDir, 'global', 'node_modules', '@mokuhub', 'mokutab-bridge');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '2.7.0' }));
      const spawnCalls: Array<{ command: string; args: string[] }> = [];
      const logs: string[] = [];

      const res = applyUpdate.main({
        env: { MOKUTAB_UPDATE_STATE_DIR: stateDir, MOKUTAB_SELF_UPDATE: '0' },
        packageDir: pkgDir,
        log: (msg: string) => logs.push(msg),
        spawnSync: (command: string, args: string[]) => {
          spawnCalls.push({ command, args });
          return { status: 0, stdout: '', stderr: '' };
        },
      });

      expect(res).toEqual({ action: 'skipped', reason: 'disabled' });
      expect(spawnCalls).toHaveLength(0);
      expect(readFlag(flagPath)).toEqual({
        version: '2.7.1',
        detected_at: '2026-12-06T00:00:00.000Z',
      });
      expect(logs).toEqual(['self-update disabled by MOKUTAB_SELF_UPDATE=0: self-update skipped']);
    });

    it.each(['repo', 'npm_link'] as const)(
      'skips %s without spawning npm at all and preserves the flag',
      (layout) => {
        const globalRoot = path.join(tempDir, 'global', 'node_modules');
        fs.mkdirSync(globalRoot, { recursive: true });

        const repoDir = path.join(tempDir, 'repo', 'app', 'native-server');
        fs.mkdirSync(repoDir, { recursive: true });
        // Version >= flag on purpose: non-global install must not even clear the global flag.
        fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ version: '2.7.2' }));

        let pkgDir: string;
        if (layout === 'repo') {
          pkgDir = repoDir;
        } else {
          const scopeDir = path.join(globalRoot, '@mokuhub');
          fs.mkdirSync(scopeDir, { recursive: true });
          pkgDir = path.join(scopeDir, 'mokutab-bridge');
          fs.symlinkSync(repoDir, pkgDir, 'dir');
        }

        const initialFlag = {
          version: '2.7.1',
          detected_at: '2026-12-06T00:00:00.000Z',
        };
        const flagPath = writeFlag(initialFlag);
        const spawnCalls: Array<{ command: string; args: string[] }> = [];
        const logs: string[] = [];

        const res = applyUpdate.main({
          env: { MOKUTAB_UPDATE_STATE_DIR: stateDir },
          packageDir: pkgDir,
          log: (msg: string) => logs.push(msg),
          npmInvocation: (args: string[]) => ({ command: 'npm', args, shell: false }),
          spawnSync: (command: string, args: string[]) => {
            spawnCalls.push({ command, args });
            return { status: 0, stdout: `${globalRoot}\n`, stderr: '' };
          },
        });

        expect(res).toEqual({ action: 'skipped', reason: 'not_global' });
        expect(spawnCalls).toEqual([]);
        expect(readFlag(flagPath)).toEqual(initialFlag);
        expect(logs[0]).toBe(
          `not the global npm install (${fs.realpathSync(pkgDir)}): self-update skipped, update it by hand`,
        );
      },
    );

    it('never runs npm install and preserves the flag for local node_modules', () => {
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

      const initialFlag = {
        version: '2.7.1',
        detected_at: new Date().toISOString(),
      };
      const flagPath = writeFlag(initialFlag);
      const spawnCalls: Array<{ command: string; args: string[] }> = [];
      const logs: string[] = [];

      const res = applyUpdate.main({
        env: { MOKUTAB_UPDATE_STATE_DIR: stateDir },
        packageDir: localPkgDir,
        log: (msg: string) => logs.push(msg),
        npmInvocation: (args: string[]) => ({ command: 'npm', args, shell: false }),
        spawnSync: (command: string, args: string[]) => {
          spawnCalls.push({ command, args });
          return { status: 0, stdout: `${globalRoot}\n`, stderr: '' };
        },
      });

      expect(res).toEqual({ action: 'skipped', reason: 'not_global' });
      expect(spawnCalls).toEqual([{ command: 'npm', args: ['root', '-g'] }]);
      expect(readFlag(flagPath)).toEqual(initialFlag);
      expect(logs[0]).toBe(
        `not the global npm install (${fs.realpathSync(localPkgDir)}): self-update skipped, update it by hand`,
      );
    });

    it.each([
      {
        name: 'non-zero exit status',
        result: { status: 1, stdout: '', stderr: 'npm ERR!' },
        expectedReason: 'root_check_failed',
      },
      {
        name: 'spawn error',
        result: { status: null, error: new Error('ENOENT'), stdout: '', stderr: '' },
        expectedReason: 'root_check_failed',
      },
      {
        name: 'empty stdout',
        result: { status: 0, stdout: '   \n', stderr: '' },
        expectedReason: 'root_check_failed',
      },
      {
        name: 'nonexistent global root',
        result: { status: 0, stdout: '/does/not/exist/mokutab-test\n', stderr: '' },
        expectedReason: 'realpath_failed',
      },
    ])(
      'records failure for backoff and 3-attempt cap when npm root -g returns $name',
      ({ result, expectedReason }) => {
        const pkgDir = path.join(tempDir, 'global', 'node_modules', '@mokuhub', 'mokutab-bridge');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '2.7.0' }));
        const flagPath = writeFlag({
          version: '2.7.1',
          detected_at: new Date().toISOString(),
        });
        const spawnCalls: string[][] = [];
        const logs: string[] = [];

        const res = applyUpdate.main({
          env: { MOKUTAB_UPDATE_STATE_DIR: stateDir },
          packageDir: pkgDir,
          log: (msg: string) => logs.push(msg),
          npmInvocation: (args: string[]) => ({ command: 'npm', args, shell: false }),
          spawnSync: (_command: string, args: string[]) => {
            spawnCalls.push(args);
            return result;
          },
        });

        expect(res).toEqual({ action: 'failed', reason: expectedReason });
        expect(spawnCalls).toEqual([['root', '-g']]);
        const updatedFlag = readFlag(flagPath);
        expect(updatedFlag?.attempts).toBe(1);
        expect(typeof updatedFlag?.last_attempt_at).toBe('string');
        expect(String(updatedFlag?.last_error)).toContain('could not verify global npm install');
        expect(logs[0]).toContain('could not verify global npm install');

        // Immediate re-run respects backoff without spawning npm root -g again.
        const backoffCalls: string[][] = [];
        const backoffRes = applyUpdate.main({
          env: { MOKUTAB_UPDATE_STATE_DIR: stateDir },
          packageDir: pkgDir,
          log: () => undefined,
          spawnSync: (_command: string, args: string[]) => {
            backoffCalls.push(args);
            return result;
          },
        });
        expect(backoffRes).toEqual({ action: 'skipped', reason: 'backoff' });
        expect(backoffCalls).toEqual([]);
      },
    );

    it('stops running npm root -g once attempts reach MAX_APPLY_ATTEMPTS', () => {
      const pkgDir = path.join(tempDir, 'global', 'node_modules', '@mokuhub', 'mokutab-bridge');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '2.7.0' }));
      writeFlag({
        version: '2.7.1',
        detected_at: new Date().toISOString(),
        attempts: 3,
      });
      const spawnCalls: string[][] = [];

      const res = applyUpdate.main({
        env: { MOKUTAB_UPDATE_STATE_DIR: stateDir },
        packageDir: pkgDir,
        log: () => undefined,
        spawnSync: (_command: string, args: string[]) => {
          spawnCalls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        },
      });

      expect(res).toEqual({ action: 'skipped', reason: 'max_attempts' });
      expect(spawnCalls).toEqual([]);
    });

    it('clears a stale global flag even when attempts >= MAX_APPLY_ATTEMPTS', () => {
      const pkgDir = path.join(tempDir, 'global', 'node_modules', '@mokuhub', 'mokutab-bridge');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '2.7.0' }));
      const flagPath = writeFlag({
        version: '2.7.1',
        detected_at: new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString(),
        attempts: 3,
      });
      const spawnCalls: string[][] = [];

      const res = applyUpdate.main({
        env: { MOKUTAB_UPDATE_STATE_DIR: stateDir },
        packageDir: pkgDir,
        log: () => undefined,
        spawnSync: (_command: string, args: string[]) => {
          spawnCalls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        },
      });

      expect(res).toEqual({ action: 'cleared', reason: 'stale' });
      expect(spawnCalls).toEqual([]);
      expect(readFlag(flagPath)).toBeNull();
    });

    it('installs and clears the flag when packageDir is the global npm install', () => {
      const globalRoot = path.join(tempDir, 'global', 'node_modules');
      const pkgDir = path.join(globalRoot, '@mokuhub', 'mokutab-bridge');
      fs.mkdirSync(pkgDir, { recursive: true });
      const pkgJsonPath = path.join(pkgDir, 'package.json');
      fs.writeFileSync(pkgJsonPath, JSON.stringify({ version: '2.7.0' }));

      const flagPath = writeFlag({
        version: '2.7.1',
        detected_at: new Date().toISOString(),
      });
      const spawnCalls: string[][] = [];
      const logs: string[] = [];

      const res = applyUpdate.main({
        env: { MOKUTAB_UPDATE_STATE_DIR: stateDir },
        packageDir: pkgDir,
        log: (msg: string) => logs.push(msg),
        npmInvocation: (args: string[]) => ({ command: 'npm', args, shell: false }),
        spawnSync: (_command: string, args: string[]) => {
          spawnCalls.push(args);
          if (args[0] === 'root') {
            return { status: 0, stdout: `${globalRoot}\n`, stderr: '' };
          }
          if (args[0] === 'install') {
            fs.writeFileSync(pkgJsonPath, JSON.stringify({ version: '2.7.1' }));
            return { status: 0, stdout: 'added 1 package', stderr: '' };
          }
          return { status: 1, stdout: '', stderr: 'unexpected args' };
        },
      });

      expect(res).toEqual({ action: 'installed' });
      expect(spawnCalls).toEqual([
        ['root', '-g'],
        [
          'install',
          '-g',
          '@mokuhub/mokutab-bridge@2.7.1',
          '--no-audit',
          '--no-fund',
          '--loglevel=warn',
        ],
      ]);
      expect(readFlag(flagPath)).toBeNull();
      expect(logs).toContain('installed @mokuhub/mokutab-bridge@2.7.1');
    });

    it('runs cleanly as a child process with MOKUTAB_SELF_UPDATE=0', () => {
      const initialFlag = { version: '2.7.1', detected_at: '2026-12-06T00:00:00.000Z' };
      const flagPath = writeFlag(initialFlag);

      const child = spawnSync(process.execPath, [SCRIPT_PATH], {
        env: {
          ...process.env,
          MOKUTAB_UPDATE_STATE_DIR: stateDir,
          MOKUTAB_SELF_UPDATE: '0',
        },
        encoding: 'utf8',
      });

      expect(child.status).toBe(0);
      expect(readFlag(flagPath)).toEqual(initialFlag);
      const logContent = fs.readFileSync(path.join(stateDir, 'update.log'), 'utf8');
      expect(logContent).toContain(
        'self-update disabled by MOKUTAB_SELF_UPDATE=0: self-update skipped',
      );
    });
  });
});
