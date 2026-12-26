// An exclusive lock on one path, for writers on one machine.
//
// The lock is a file created with O_EXCL, holding the owner's PID and a
// random token. A writer that cannot get it within timeoutMs fails with
// store/busy, having done nothing.
//
// Reclaiming a lock left by a crash is the dangerous part: two waiters can
// both see the same dead lock, and the slower one must not delete the lock
// the faster one just took. So:
//
// - A lock is stale only when its process is gone. A lock held by a live
//   process is never removed, however old; the writer reports busy, and a
//   person can remove the lock. (A lock file with no readable PID, left by
//   a crash during creation, is stale once it is older than staleMs.)
// - Only the holder of a short "breaker" lock (<path>.break, also O_EXCL)
//   may remove a stale lock, and only after reading it again under the
//   breaker. Others wait. So no two waiters reclaim at once.
// - A breaker left by a crash is removed when its process is gone. That is
//   the one remaining window, and it needs two crashes in a row.
//
// Not covered: state directories shared between machines over a network
// file system, where O_EXCL and PIDs are not reliable.
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { StoreError, BUSY, errorCode } from './errors.ts';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_STALE_MS = 30_000;

/**
 * How long to wait for a lock, and how old a lock with no readable PID must be before it is reclaimed.
 */
export interface LockOptions {
  timeoutMs?: number | undefined;
  staleMs?: number | undefined;
}

/**
 * A lock file's content and when it last changed.
 */
interface LockFile {
  text: string;
  mtimeMs: number;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Whether a process with this PID is running on this machine.
 * @param pid The process ID.
 * @returns True when the process exists, even if it belongs to another user.
 */
export function alive(pid: unknown) {
  // eslint-disable-next-line unicorn/prefer-number-is-safe-integer -- isSafeInteger would newly treat a huge PID read from a lock file differently
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

/**
 * Reads a lock file.
 * @param path The lock file.
 * @returns Its content and when it
 * last changed, or null when it cannot be read.
 */
function readLock(path: string): LockFile | null {
  try {
    return { text: readFileSync(path, 'utf8'), mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Whether a lock was left behind: its process is gone, or it has no readable
 * PID and is older than staleMs.
 * @param lock The lock, from readLock.
 * @param lock.text The lock file's content.
 * @param lock.mtimeMs When it last changed.
 * @param staleMs How old a lock with no readable PID must be.
 * @returns True when the lock may be reclaimed.
 */
function isStale({ text, mtimeMs }: LockFile, staleMs: number): boolean {
  let pid: unknown;
  try {
    // JSON null throws here too, like text that is not JSON.
    pid = (JSON.parse(text) as { pid?: unknown }).pid;
  } catch {
    return Date.now() - mtimeMs > staleMs;
  }
  return !alive(pid);
}

/**
 * Creates a lock file, failing if it exists.
 * @param path The lock file.
 * @param token What to write in it.
 * @returns True when this call created it.
 */
function create(path: string, token: string) {
  try {
    const fd = openSync(path, 'wx');
    try {
      writeSync(fd, token);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    return false;
  }
}

const newToken = (): string =>
  JSON.stringify({
    pid: process.pid,
    token: randomBytes(8).toString('hex'),
    at: new Date().toISOString(),
  });

/**
 * Removes the lock at path if it is stale, holding the breaker while doing it.
 * @param path The lock file.
 * @param staleMs How old a lock with no readable PID must be.
 */
function reclaim(path: string, staleMs: number): void {
  const breaker = `${path}.break`;
  const token = newToken();
  if (!create(breaker, token)) {
    const b = readLock(breaker);
    if (b && isStale(b, staleMs)) {
      try {
        unlinkSync(breaker);
      } catch {
        // Another waiter removed it first.
      }
    }
    return;
  }
  try {
    const held = readLock(path);
    if (held && isStale(held, staleMs)) {
      try {
        unlinkSync(path);
      } catch {
        // Already gone: nothing to reclaim.
      }
    }
  } finally {
    if (readLock(breaker)?.text === token) {
      try {
        unlinkSync(breaker);
      } catch {
        // Already gone: nothing to release.
      }
    }
  }
}

/**
 * Takes the lock at path, waiting up to timeoutMs.
 * @param path The lock file.
 * @param options How long to wait, and how
 * old a lock with no readable PID must be before it is reclaimed.
 * @param options.timeoutMs How long to wait.
 * @param options.staleMs How old a lock with no readable PID must be before it is reclaimed.
 * @returns The token that proves this writer holds the lock.
 */
export function acquire(
  path: string,
  { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS }: LockOptions = {}
): string {
  const token = newToken();
  const deadline = Date.now() + timeoutMs;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    if (create(path, token)) return token;
    const held = readLock(path);
    if (held && isStale(held, staleMs)) {
      reclaim(path, staleMs);
      // Retry at once only if the lock is gone. If another waiter holds the
      // breaker, wait like any other writer, so the deadline still applies.
      if (!readLock(path)) continue;
    }
    if (Date.now() > deadline) {
      throw new StoreError(
        BUSY,
        `busy: another writer holds ${path}, so nothing was written. Retry; if no review command is running, remove the lock file.`,
        { lock: path }
      );
    }
    sleep(wait + Math.floor(Math.random() * wait));
  }
}

/**
 * Releases the lock, if this token still holds it.
 * @param path The lock file.
 * @param token The token acquire returned.
 */
export function release(path: string, token: string): void {
  if (readLock(path)?.text !== token) return;
  try {
    unlinkSync(path);
  } catch {
    // Already gone: nothing to release.
  }
}

/**
 * Runs a function while holding the lock, and releases it afterwards.
 * @param path The lock file.
 * @param run The work to do under the lock.
 * @param options As for acquire.
 * @returns What run returns.
 */
export function withLock<T>(path: string, run: () => T, options?: LockOptions): T {
  const token = acquire(path, options);
  try {
    return run();
  } finally {
    release(path, token);
  }
}
