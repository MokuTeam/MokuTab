import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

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

    it.each(['repo', 'local_node_modules', 'npm_link'] as const)(
      'never runs npm install and preserves the flag for %s',
      (layout) => {
        const globalRoot = path.join(tempDir, 'global', 'node_modules');
        fs.mkdirSync(globalRoot, { recursive: true });

        let pkgDir: string;
        const repoDir = path.join(tempDir, 'repo', 'app', 'native-server');
        fs.mkdirSync(repoDir, { recursive: true });
        // Version >= flag on purpose: non-global install must not even clear the global flag.
        fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ version: '2.7.2' }));

        if (layout === 'repo') {
          pkgDir = repoDir;
        } else if (layout === 'local_node_modules') {
          pkgDir = path.join(tempDir, 'project', 'node_modules', '@mokuhub', 'mokutab-bridge');
          fs.mkdirSync(pkgDir, { recursive: true });
          fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '2.7.0' }));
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
        expect(spawnCalls).toEqual([{ command: 'npm', args: ['root', '-g'] }]);
        expect(readFlag(flagPath)).toEqual(initialFlag);
        expect(logs[0]).toBe(
          `not the global npm install (${fs.realpathSync(pkgDir)}): self-update skipped, update it by hand`,
        );
      },
    );

    it.each([
      {
        name: 'non-zero exit status',
        result: { status: 1, stdout: '', stderr: 'npm ERR!' },
      },
      {
        name: 'spawn error',
        result: { status: null, error: new Error('ENOENT'), stdout: '', stderr: '' },
      },
      {
        name: 'empty stdout',
        result: { status: 0, stdout: '   \n', stderr: '' },
      },
      {
        name: 'nonexistent global root',
        result: { status: 0, stdout: '/does/not/exist/mokutab-test\n', stderr: '' },
      },
    ])(
      'fails closed without installing or counting an attempt when npm root -g returns $name',
      ({ result }) => {
        const pkgDir = path.join(tempDir, 'global', 'node_modules', '@mokuhub', 'mokutab-bridge');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '2.7.0' }));
        const initialFlag = { version: '2.7.1', detected_at: '2026-12-06T00:00:00.000Z' };
        const flagPath = writeFlag(initialFlag);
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

        expect(res.action).toBe('skipped');
        expect(spawnCalls).toEqual([['root', '-g']]);
        expect(readFlag(flagPath)).toEqual(initialFlag);
        expect(logs[0]).toContain('could not verify global npm install');
      },
    );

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
