#!/usr/bin/env node
/**
 * Bridge self-update: application half.
 *
 * run_host.bat / run_host.sh execute this BEFORE launching the node host, when
 * nothing locks the package directory, so `npm install -g` can replace the
 * running install safely. Detection lives in update-checker.ts, which drops
 * the update-pending.json flag this script consumes; keep the state-dir logic
 * in the two files in sync.
 *
 * Deliberately self-contained (no requires from dist): npm replaces the whole
 * package mid-run, and this file must not depend on anything it deletes. It is
 * fully loaded into memory before the install starts, always exits 0, and
 * never blocks the host launch: any failure is recorded in the flag
 * (attempts / last_error) and in <stateDir>/update.log, and the wrapper
 * carries on starting the existing version.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PACKAGE_NAME = '@mokuhub/mokutab-bridge';
const MAX_APPLY_ATTEMPTS = 3;
const ATTEMPT_BACKOFF_MS = 15 * 60_000;
const FLAG_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const LOCK_STALE_MS = 15 * 60_000;
const INSTALL_TIMEOUT_MS = 180_000;
const ROOT_TIMEOUT_MS = 15_000;
const LOG_MAX_BYTES = 256 * 1024;

/** Must mirror updateStateDir() in update-checker.ts, the 1.x variable name included. */
function stateDir(env = process.env) {
  const override = [env.MOKUTAB_UPDATE_STATE_DIR, env.WORKATOMCP_UPDATE_STATE_DIR].find(
    (value) => value !== undefined && value.trim() !== '',
  );
  if (override) return override;
  if (process.platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'mcp-chrome-bridge');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Logs', 'mcp-chrome-bridge');
  }
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'mcp-chrome-bridge');
}

/** Mirror env.ts readEnv() for MOKUTAB_SELF_UPDATE=0 (and its 1.x fallback). */
function isSelfUpdateDisabled(env = process.env) {
  const raw = [env.MOKUTAB_SELF_UPDATE, env.WORKATOMCP_SELF_UPDATE].find(
    (value) => value !== undefined && value.trim() !== '',
  );
  return raw !== undefined && raw.trim() === '0';
}

function writeLog(dir, logPath, message) {
  const line = `${new Date().toISOString()} [apply-update] ${message}\n`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    try {
      if (fs.statSync(logPath).size > LOG_MAX_BYTES) {
        fs.renameSync(logPath, `${logPath}.1`);
      }
    } catch {
      /* no log yet */
    }
    fs.appendFileSync(logPath, line);
  } catch {
    /* logging must never break the launch */
  }
  // Also surface in the wrapper log (stdout is redirected there).
  process.stdout.write(line);
}

function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function isNewerSameMajor(candidate, current) {
  const c = parseVersion(candidate);
  const cur = parseVersion(current);
  if (!c || !cur) return false;
  if (c[0] !== cur[0]) return false;
  if (c[1] !== cur[1]) return c[1] > cur[1];
  return c[2] > cur[2];
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function deleteFlag(flagPath) {
  try {
    fs.unlinkSync(flagPath);
  } catch {
    /* already gone */
  }
}

function recordFailure(flagPath, flag, error) {
  try {
    flag.attempts = (flag.attempts || 0) + 1;
    flag.last_attempt_at = new Date().toISOString();
    flag.last_error = String(error).slice(0, 512);
    fs.writeFileSync(flagPath, JSON.stringify(flag, null, 2), 'utf8');
  } catch {
    /* best effort */
  }
}

function acquireLock(lockPath) {
  try {
    fs.mkdirSync(lockPath);
    return true;
  } catch {
    try {
      const age = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (age > LOCK_STALE_MS) {
        fs.rmdirSync(lockPath);
        fs.mkdirSync(lockPath);
        return true;
      }
    } catch {
      /* fall through */
    }
    return false;
  }
}

function releaseLock(lockPath) {
  try {
    fs.rmdirSync(lockPath);
  } catch {
    /* best effort */
  }
}

/** Build the npm invocation: prefer npm-cli.js next to node (no shell quirks). */
function npmInvocation(installArgs) {
  const nodeDir = path.dirname(process.execPath);
  const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(npmCli)) {
    return { command: process.execPath, args: [npmCli, ...installArgs], shell: false };
  }
  const npmBin = path.join(nodeDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
  if (fs.existsSync(npmBin)) {
    return { command: npmBin, args: installArgs, shell: process.platform === 'win32' };
  }
  return { command: 'npm', args: installArgs, shell: true };
}

function resolveGlobalNpmRoot(opts = {}) {
  const run = opts.spawnSync || spawnSync;
  const invoke = opts.npmInvocation || npmInvocation;
  const { command, args, shell } = invoke(['root', '-g']);
  try {
    const result = run(command, args, {
      shell,
      cwd: os.tmpdir(),
      timeout: ROOT_TIMEOUT_MS,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.error) {
      return { ok: false, reason: String(result.error) };
    }
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || '').trim();
      return {
        ok: false,
        reason: `npm root -g exited ${result.status}${detail ? `: ${detail.slice(-256)}` : ''}`,
      };
    }
    const root = (result.stdout || '').trim();
    if (!root) {
      return { ok: false, reason: 'npm root -g returned empty output' };
    }
    return { ok: true, root };
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
}

function defaultRealpathSync(platform = process.platform) {
  return platform === 'win32' && typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native
    : fs.realpathSync;
}

function hasNodeModulesSegment(dirPath, platform = process.platform) {
  const segments = String(dirPath).split(/[\\/]+/);
  return segments.some((segment) =>
    platform === 'win32' ? segment.toLowerCase() === 'node_modules' : segment === 'node_modules',
  );
}

/**
 * Compare realpath(packageDir) with <realpath(globalRoot)>/@mokuhub/mokutab-bridge.
 * Deliberately does NOT realpath the joined expected path: an npm-link symlink at
 * @mokuhub/mokutab-bridge would resolve back to the repo checkout and match realPkg.
 */
function compareGlobalPackageDir(packageDir, globalRoot, opts = {}) {
  const platform = opts.platform || process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const realpath = opts.realpathSync || defaultRealpathSync(platform);
  if (!globalRoot || !String(globalRoot).trim()) {
    return { ok: false, reason: 'empty npm root -g output' };
  }
  const normalize = (p) => {
    const resolved = pathMod.resolve(p);
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  try {
    const realPkg = realpath(packageDir);
    const realRoot = realpath(String(globalRoot).trim());
    const expected = pathMod.join(realRoot, ...PACKAGE_NAME.split('/'));
    return {
      ok: normalize(realPkg) === normalize(expected),
      realPkg,
      expected,
    };
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : String(err) };
  }
}

function main(opts = {}) {
  const env = opts.env || process.env;
  const dir = stateDir(env);
  const flagPath = path.join(dir, 'update-pending.json');
  const lockPath = path.join(dir, 'update.lock');
  const logPath = path.join(dir, 'update.log');
  const log = opts.log || ((message) => writeLog(dir, logPath, message));
  const runSpawn = opts.spawnSync || spawnSync;
  const invokeNpm = opts.npmInvocation || npmInvocation;

  const flag = readJson(flagPath);
  if (!flag) return { action: 'none' }; // nothing pending: the common fast path

  if (isSelfUpdateDisabled(env)) {
    log('self-update disabled by MOKUTAB_SELF_UPDATE=0: self-update skipped');
    return { action: 'skipped', reason: 'disabled' };
  }

  const packageDir = opts.packageDir || path.resolve(__dirname, '..');
  const platform = opts.platform || process.platform;
  const realpath = opts.realpathSync || defaultRealpathSync(platform);
  const target = flag.version;

  let realPkg;
  let realPkgError;
  try {
    realPkg = realpath(packageDir);
  } catch (err) {
    realPkgError = err && err.message ? err.message : String(err);
  }

  // Fast path before spawning npm: repo checkouts and npm-link targets resolve outside node_modules.
  if (!realPkgError && !hasNodeModulesSegment(realPkg, platform)) {
    log(`not the global npm install (${realPkg}): self-update skipped, update it by hand`);
    return { action: 'skipped', reason: 'not_global' };
  }

  if (flag.detected_at && Date.now() - Date.parse(flag.detected_at) > FLAG_MAX_AGE_MS) {
    log(`flag for ${target} is stale (detected ${flag.detected_at}), clearing`);
    deleteFlag(flagPath);
    return { action: 'cleared', reason: 'stale' };
  }
  if ((flag.attempts || 0) >= MAX_APPLY_ATTEMPTS) {
    log(`update to ${target} already failed ${flag.attempts} times, skipping (manual fix needed)`);
    return { action: 'skipped', reason: 'max_attempts' };
  }
  if (flag.last_attempt_at && Date.now() - Date.parse(flag.last_attempt_at) < ATTEMPT_BACKOFF_MS) {
    log(`last attempt at ${flag.last_attempt_at} was recent, backing off`);
    return { action: 'skipped', reason: 'backoff' };
  }

  if (realPkgError) {
    const reason = `could not verify global npm install (${realPkgError})`;
    log(`${reason}: self-update skipped`);
    recordFailure(flagPath, flag, reason);
    return { action: 'failed', reason: 'realpath_failed' };
  }

  const rootResult = resolveGlobalNpmRoot({ spawnSync: runSpawn, npmInvocation: invokeNpm });
  if (!rootResult.ok) {
    const reason = `could not verify global npm install (${rootResult.reason})`;
    log(`${reason}: self-update skipped`);
    recordFailure(flagPath, flag, reason);
    return { action: 'failed', reason: 'root_check_failed' };
  }

  const globalCheck = compareGlobalPackageDir(packageDir, rootResult.root, {
    platform,
    realpathSync: realpath,
  });
  if (!globalCheck.ok) {
    if (globalCheck.reason) {
      const reason = `could not verify global npm install (${globalCheck.reason})`;
      log(`${reason}: self-update skipped`);
      recordFailure(flagPath, flag, reason);
      return { action: 'failed', reason: 'realpath_failed' };
    }
    log(
      `not the global npm install (${globalCheck.realPkg}): self-update skipped, update it by hand`,
    );
    return { action: 'skipped', reason: 'not_global' };
  }

  const packageJsonPath = path.join(packageDir, 'package.json');
  const currentVersion = readJson(packageJsonPath)?.version;

  if (!parseVersion(target) || !isNewerSameMajor(target, currentVersion)) {
    log(`flag version ${target} vs current ${currentVersion}: nothing to do, clearing flag`);
    deleteFlag(flagPath);
    return { action: 'cleared', reason: 'not_newer' };
  }
  if (!acquireLock(lockPath)) {
    log('another update is in progress, skipping');
    return { action: 'skipped', reason: 'locked' };
  }

  try {
    const { command, args, shell } = invokeNpm([
      'install',
      '-g',
      `${PACKAGE_NAME}@${target}`,
      '--no-audit',
      '--no-fund',
      '--loglevel=warn',
    ]);
    log(`installing ${PACKAGE_NAME}@${target} (current ${currentVersion}) via ${command}`);
    const result = runSpawn(command, args, {
      shell,
      cwd: os.tmpdir(),
      timeout: INSTALL_TIMEOUT_MS,
      encoding: 'utf8',
      windowsHide: true,
    });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    if (result.status !== 0) {
      const reason = result.error
        ? String(result.error)
        : `npm exited ${result.status}: ${output.slice(-512)}`;
      log(`install failed: ${reason}`);
      recordFailure(flagPath, flag, reason);
      return { action: 'failed', reason };
    }
    // Verify what actually landed on disk before declaring success.
    const installedVersion = readJson(packageJsonPath)?.version;
    if (installedVersion === target) {
      log(`installed ${PACKAGE_NAME}@${target}`);
      deleteFlag(flagPath);
      return { action: 'installed' };
    } else {
      const reason = `npm exited 0 but package.json reports ${installedVersion}`;
      log(reason);
      recordFailure(flagPath, flag, reason);
      return { action: 'failed', reason };
    }
  } catch (err) {
    const message = err && err.stack ? err.stack : String(err);
    log(`unexpected error: ${message}`);
    recordFailure(flagPath, flag, err);
    return { action: 'failed', reason: message };
  } finally {
    releaseLock(lockPath);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    try {
      const dir = stateDir();
      writeLog(dir, path.join(dir, 'update.log'), `fatal: ${err && err.stack ? err.stack : err}`);
    } catch {
      /* nothing left to do */
    }
  }
  process.exitCode = 0;
}

module.exports = {
  stateDir,
  isSelfUpdateDisabled,
  defaultRealpathSync,
  hasNodeModulesSegment,
  npmInvocation,
  resolveGlobalNpmRoot,
  compareGlobalPackageDir,
  main,
};
