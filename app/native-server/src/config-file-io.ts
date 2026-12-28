/**
 * Shared by the writers of config.json (the module switch and the team share policy): a lock so
 * two of them never read the same old file and then overwrite each other, and an atomic write
 * that keeps the file's mode and writes through a symlink instead of replacing it.
 */
import * as fs from 'fs';
import * as path from 'path';

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 10_000;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run `job` while holding `<file>.lock` (a directory: creating it is atomic). */
export function withConfigLock<T>(file: string, job: () => T, waitMs = LOCK_WAIT_MS): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        // A holder that died leaves the directory behind: after a while it is taken over.
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmdirSync(lock);
      } catch {
        /* released meanwhile */
      }
      if (Date.now() > until) throw new Error(`${file} is being changed by another process`);
      sleep(20);
    }
  }
  try {
    return job();
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {
      /* already gone */
    }
  }
}

/** Write `text` to `file` through a temp file; a symlink is followed and the mode is kept. */
export function writeConfigAtomic(file: string, text: string): void {
  let target = file;
  let mode: number | null = null;
  try {
    target = fs.realpathSync(file);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    /* a new file */
  }
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    if (mode !== null) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
