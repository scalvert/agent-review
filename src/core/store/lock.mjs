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
import { StoreError, BUSY } from './errors.mjs';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_STALE_MS = 30_000;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Whether a process with this PID is running on this machine.
 * @param {any} pid The process ID.
 * @returns {boolean} True when the process exists, even if it belongs to another user.
 */
export function alive(pid) {
  // eslint-disable-next-line unicorn/prefer-number-is-safe-integer -- isSafeInteger would newly treat a huge PID read from a lock file differently
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Reads a lock file.
 * @param {string} path The lock file.
 * @returns {{ text: string, mtimeMs: number } | null} Its content and when it
 * last changed, or null when it cannot be read.
 */
function readLock(path) {
  try {
    return { text: readFileSync(path, 'utf8'), mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Whether a lock was left behind: its process is gone, or it has no readable
 * PID and is older than staleMs.
 * @param {{ text: string, mtimeMs: number }} lock The lock, from readLock.
 * @param {number} staleMs How old a lock with no readable PID must be.
 * @returns {boolean} True when the lock may be reclaimed.
 */
function isStale({ text, mtimeMs }, staleMs) {
  let pid;
  try {
    pid = JSON.parse(text).pid;
  } catch {
    return Date.now() - mtimeMs > staleMs;
  }
  return !alive(pid);
}

/**
 * Creates a lock file, failing if it exists.
 * @param {string} path The lock file.
 * @param {string} token What to write in it.
 * @returns {boolean} True when this call created it.
 */
function create(path, token) {
  try {
    const fd = openSync(path, 'wx');
    try {
      writeSync(fd, token);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

const newToken = () =>
  JSON.stringify({
    pid: process.pid,
    token: randomBytes(8).toString('hex'),
    at: new Date().toISOString(),
  });

/**
 * Removes the lock at path if it is stale, holding the breaker while doing it.
 * @param {string} path The lock file.
 * @param {number} staleMs How old a lock with no readable PID must be.
 */
function reclaim(path, staleMs) {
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
 * @param {string} path The lock file.
 * @param {{ timeoutMs?: number, staleMs?: number }} [options] How long to wait, and how
 * old a lock with no readable PID must be before it is reclaimed.
 * @returns {string} The token that proves this writer holds the lock.
 */
export function acquire(path, { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {}) {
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
 * @param {string} path The lock file.
 * @param {string} token The token acquire returned.
 */
export function release(path, token) {
  if (readLock(path)?.text !== token) return;
  try {
    unlinkSync(path);
  } catch {
    // Already gone: nothing to release.
  }
}

/**
 * Runs a function while holding the lock, and releases it afterwards.
 * @template T
 * @param {string} path The lock file.
 * @param {() => T} run The work to do under the lock.
 * @param {{ timeoutMs?: number, staleMs?: number }} [options] As for acquire.
 * @returns {T} What run returns.
 */
export function withLock(path, run, options) {
  const token = acquire(path, options);
  try {
    return run();
  } finally {
    release(path, token);
  }
}
