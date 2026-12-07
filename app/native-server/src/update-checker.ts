/**
 * Bridge self-update: detection half.
 *
 * The live bridge polls the npm registry (same-major versions only) and, when
 * a newer version exists, drops an update-pending.json flag into the state
 * directory it shares with apply-update.cjs. Application happens there: the
 * run_host wrapper scripts execute apply-update.cjs BEFORE the node host
 * starts, when nothing locks the package directory, so `npm install -g` can
 * replace it safely (a running bridge holds locks that make the same install
 * fail with EBUSY on Windows).
 *
 * To close the loop without user action, the checker also restarts the host
 * once an update is pending and the MCP surface has been idle long enough:
 * exiting cleanly makes the extension's reconnect logic respawn the host via
 * the wrapper, which applies the update, and the new version comes up in its
 * place. Repeated apply failures (attempts >= MAX_APPLY_ATTEMPTS, tracked in
 * the flag by apply-update.cjs) stop the restart loop.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readEnv } from './env';

export const UPDATE_STATE_DIR_ENV = 'MOKUTAB_UPDATE_STATE_DIR';
export const SELF_UPDATE_ENV = 'MOKUTAB_SELF_UPDATE';

const LOG_PREFIX = '[UpdateChecker]';
const PACKAGE_NAME = '@mokuhub/mokutab-bridge';
const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;

const INITIAL_CHECK_DELAY_MS = 30_000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const REGISTRY_TIMEOUT_MS = 5_000;
const IDLE_POLL_INTERVAL_MS = 60_000;
const IDLE_RESTART_AFTER_MS = 10 * 60_000;
const MIN_UPTIME_BEFORE_RESTART_MS = 5 * 60_000;
export const MAX_APPLY_ATTEMPTS = 3;
export const RESTART_EXIT_DEADLINE_MS = 5_000;

export interface UpdateFlag {
  version: string;
  detected_at: string;
  attempts?: number;
  last_attempt_at?: string;
  last_error?: string;
}

const startedAt = Date.now();
let lastActivityAt = Date.now();

/** Stamp MCP/HTTP activity; the idle restart only fires when this goes quiet. */
export function markMcpActivity(): void {
  lastActivityAt = Date.now();
}

/**
 * State dir shared with apply-update.cjs (keep both implementations in sync).
 * It keeps its 1.x name (mcp-chrome-bridge) on purpose: the update flag, the
 * default profile, watches, the fn-runs log and the operations journal live
 * here and stay where an upgrade in place finds them. The wrapper logs moved
 * to their own mokutab-bridge dir (scripts/utils.ts getLogDir).
 * MOKUTAB_UPDATE_STATE_DIR (or WORKATOMCP_UPDATE_STATE_DIR) overrides for tests.
 */
export function updateStateDir(): string {
  const override = readEnv(UPDATE_STATE_DIR_ENV);
  if (override) return override;
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'mcp-chrome-bridge');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Logs', 'mcp-chrome-bridge');
  }
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'mcp-chrome-bridge');
}

export function updateFlagPath(): string {
  return path.join(updateStateDir(), 'update-pending.json');
}

export function parseVersion(v: unknown): [number, number, number] | null {
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** True when candidate is a newer version within the SAME major as current. */
export function isNewerSameMajor(candidate: unknown, current: unknown): boolean {
  const c = parseVersion(candidate);
  const cur = parseVersion(current);
  if (!c || !cur) return false;
  if (c[0] !== cur[0]) return false;
  if (c[1] !== cur[1]) return c[1] > cur[1];
  return c[2] > cur[2];
}

export function readFlag(): UpdateFlag | null {
  try {
    const raw = fs.readFileSync(updateFlagPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parseVersion(parsed.version)) return null;
    return parsed as UpdateFlag;
  } catch {
    return null;
  }
}

export function writeFlag(flag: UpdateFlag): void {
  const dir = updateStateDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(updateFlagPath(), JSON.stringify(flag, null, 2), 'utf8');
}

function deleteFlag(): void {
  try {
    fs.unlinkSync(updateFlagPath());
  } catch {
    /* already gone */
  }
}

/** True when MOKUTAB_SELF_UPDATE=0 (or its 1.x fallback) disables self-update. */
export function isSelfUpdateDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readEnv(SELF_UPDATE_ENV, env)?.trim() === '0';
}

/**
 * Cheap start-time check: true when the resolved package directory sits under
 * a `node_modules` directory (repo checkouts and symlinked `npm link` targets
 * resolve outside `node_modules` and return false).
 */
export function isInsideNodeModules(
  packageDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let candidate = packageDir;
  if (platform === process.platform) {
    try {
      candidate = fs.realpathSync(packageDir);
    } catch {
      /* synthetic or missing path: inspect as given */
    }
  }
  const segments = candidate.split(/[\\/]+/);
  return segments.some((segment) =>
    platform === 'win32' ? segment.toLowerCase() === 'node_modules' : segment === 'node_modules',
  );
}

function readOwnVersion(packageDir: string = path.resolve(__dirname, '..')): string | null {
  try {
    const raw = fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8');
    const version = JSON.parse(raw)?.version;
    return parseVersion(version) ? version : null;
  } catch {
    return null;
  }
}

async function checkOnce(currentVersion: string): Promise<void> {
  let latest: string | undefined;
  try {
    const res = await fetch(REGISTRY_URL, {
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return;
    latest = (await res.json())?.version;
  } catch {
    return; // offline / registry down: try again next interval
  }
  if (!isNewerSameMajor(latest, currentVersion)) return;

  const existing = readFlag();
  if (existing && existing.version === latest) return; // already flagged
  writeFlag({ version: latest as string, detected_at: new Date().toISOString() });
  console.error(
    `${LOG_PREFIX} ${PACKAGE_NAME} ${latest} available (running ${currentVersion}); ` +
      'flagged for install on next host spawn',
  );
}

export interface RestartHandlerOptions {
  stop: () => Promise<void>;
  exit?: (code: number) => void;
  deadlineMs?: number;
}

/**
 * Build the requestRestart callback for startUpdateChecker: stop the server
 * and exit(0) when it settles, or at the deadline if stop() hangs or fails.
 * A second call while the first is in flight does nothing.
 */
export function createRestartHandler({
  stop,
  exit = (code) => process.exit(code),
  deadlineMs = RESTART_EXIT_DEADLINE_MS,
}: RestartHandlerOptions): () => void {
  let inFlight = false;
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    exit(0);
  };

  return () => {
    if (inFlight) return;
    inFlight = true;
    const timer = setTimeout(finish, deadlineMs);
    timer.unref?.();

    let stopPromise: Promise<void>;
    try {
      stopPromise = Promise.resolve(stop());
    } catch {
      clearTimeout(timer);
      finish();
      return;
    }

    stopPromise
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        finish();
      });
  };
}

export interface IdleRestartPollerOptions {
  now?: () => number;
  startedAt?: number;
  getLastActivityAt?: () => number;
}

/**
 * Build the idle-poll callback that triggers at most one restart once an
 * update is pending, uptime exceeds MIN_UPTIME_BEFORE_RESTART_MS, and MCP
 * activity has been quiet for IDLE_RESTART_AFTER_MS.
 */
export function createIdleRestartPoller(
  currentVersion: string,
  requestRestart: () => void,
  opts: IdleRestartPollerOptions = {},
): () => void {
  const nowFn = opts.now ?? Date.now;
  const bootAt = opts.startedAt ?? startedAt;
  const getLastActivity = opts.getLastActivityAt ?? (() => lastActivityAt);
  let loopWarned = false;
  let restartRequested = false;

  return () => {
    if (restartRequested) return;
    const flag = readFlag();
    if (!flag) return;
    if (!isNewerSameMajor(flag.version, currentVersion)) {
      deleteFlag(); // applied already, or stale/foreign flag
      return;
    }
    if ((flag.attempts ?? 0) >= MAX_APPLY_ATTEMPTS) {
      if (!loopWarned) {
        loopWarned = true;
        console.error(
          `${LOG_PREFIX} update to ${flag.version} failed ${flag.attempts} times; ` +
            `giving up on auto-apply. See update.log in ${updateStateDir()}. ` +
            `Manual fix: npm i -g ${PACKAGE_NAME}@latest`,
        );
      }
      return;
    }
    const now = nowFn();
    if (now - bootAt < MIN_UPTIME_BEFORE_RESTART_MS) return;
    if (now - getLastActivity() < IDLE_RESTART_AFTER_MS) return;
    restartRequested = true;
    console.error(
      `${LOG_PREFIX} idle with ${flag.version} pending; restarting host to apply ` +
        `(running ${currentVersion})`,
    );
    requestRestart();
  };
}

export interface StartUpdateCheckerOptions {
  packageDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
  startedAt?: number;
  getLastActivityAt?: () => number;
}

/**
 * Start the background version check and the idle-restart watcher.
 * requestRestart must shut the host down cleanly and exit(0); the extension's
 * reconnect logic respawns it through the wrapper, which applies the update.
 */
export function startUpdateChecker(
  requestRestart: () => void,
  opts: StartUpdateCheckerOptions = {},
): void {
  if (isSelfUpdateDisabled(opts.env)) {
    console.error(`${LOG_PREFIX} self-update disabled by ${SELF_UPDATE_ENV}=0`);
    return;
  }
  const packageDir = opts.packageDir ?? path.resolve(__dirname, '..');
  if (!isInsideNodeModules(packageDir, opts.platform)) {
    console.error(
      `${LOG_PREFIX} running outside node_modules (${packageDir}); self-update disabled`,
    );
    return;
  }
  const currentVersion = readOwnVersion(packageDir);
  if (!currentVersion) {
    console.error(`${LOG_PREFIX} could not read own version; self-update disabled`);
    return;
  }
  const poll = createIdleRestartPoller(currentVersion, requestRestart, {
    now: opts.now,
    startedAt: opts.startedAt,
    getLastActivityAt: opts.getLastActivityAt,
  });
  setTimeout(() => void checkOnce(currentVersion), INITIAL_CHECK_DELAY_MS).unref();
  setInterval(() => void checkOnce(currentVersion), CHECK_INTERVAL_MS).unref();
  setInterval(poll, IDLE_POLL_INTERVAL_MS).unref();
}
