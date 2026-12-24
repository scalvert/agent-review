// Work directories: scratch space for one review, such as a checkout of the
// pull request head, a model's profile or eval output. Each review has one,
// at <review dir>/work, so the harness knows which review a directory
// belongs to.
//
// Whoever uses a work directory holds a lease on it: a file in
// <review dir>/leases/ that names the actor and when the lease runs out.
// gc never removes a work directory with a live lease. Leases live outside
// work/, so removing a work directory never removes the record of who held
// it.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { checkReference, reviewPaths } from './paths.mjs';
import { alive, withLock } from './lock.mjs';
import { writeFileAtomic } from './atomic.mjs';
import { StoreError, INVALID } from './errors.mjs';

export const LEASE_SCHEMA = 'agent-review.lease/v1';
export const DEFAULT_LEASE_MS = 4 * 3_600_000;
export const MAX_LEASE_MS = 7 * 86_400_000;

const ACTOR = /^(human|agent):[^\s]/;
const LEASE_ID = /^[0-9a-f]{12}$/;
const leaseDirectory = (paths) => path.join(paths.dir, 'leases');
const leaseFile = (paths, id) => path.join(leaseDirectory(paths), `${id}.json`);

/**
 * Checks a lease ID a caller gave.
 * @param {unknown} id The lease ID.
 */
function checkLeaseId(id) {
  if (!LEASE_ID.test(String(id)))
    throw new StoreError(
      INVALID,
      `a lease ID is 12 hex characters, as review workdir returned it, got ${JSON.stringify(id)}`
    );
}

/**
 * The review's work directory, created if it is missing, with a lease for
 * the caller. Without a lease ID it takes a new lease; with one it renews
 * that lease, or takes it again under the same ID if it ran out. The lease
 * runs leaseMs from now. A pid ends it early: once that process exits, the
 * lease no longer counts, so a crashed agent does not hold a directory for
 * the rest of its lease. A pid never makes a lease last longer. A renewal
 * without a pid keeps the one the lease already has.
 * @param {string} root The state root.
 * @param {{ repo?: any, key?: any }} reference The review.
 * @param {{ actor?: string | undefined, lease?: string | null | undefined, leaseMs?: number | undefined, pid?: number | null | undefined, now?: number | undefined }} [options] The
 * actor taking the lease, a lease ID to renew, how long the lease lasts, the process it is bound to, and the time now.
 * @returns {{ path: string, created: boolean, lease: object }} The work directory, whether this call created it, and the lease.
 */
export function workdir(
  root,
  reference,
  { actor, lease = null, leaseMs = DEFAULT_LEASE_MS, pid = null, now = Date.now() } = {}
) {
  // The reference is checked first, so its error comes before any other.
  checkReference(reference);
  if (typeof actor !== 'string' || !ACTOR.test(actor))
    throw new StoreError(
      INVALID,
      `actor must be human:<name> or agent:<runtime>, got ${JSON.stringify(actor)}`
    );
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || leaseMs > MAX_LEASE_MS)
    throw new StoreError(
      INVALID,
      `a lease lasts more than 0 and at most ${MAX_LEASE_MS / 3_600_000} hours`
    );
  // eslint-disable-next-line unicorn/prefer-number-is-safe-integer -- isSafeInteger would newly refuse a huge pid that is accepted today
  if (pid !== null && (!Number.isInteger(pid) || pid <= 0))
    throw new StoreError(INVALID, `pid must be a process ID, got ${JSON.stringify(pid)}`);
  if (lease !== null) checkLeaseId(lease);
  const paths = reviewPaths(root, reference);
  if (!existsSync(paths.log)) {
    throw new StoreError(
      INVALID,
      `no review ${reference.repo} ${reference.key} under ${root}; start it before asking for a work directory`
    );
  }
  return withLock(paths.lock, () => {
    const isCreated = !existsSync(paths.work);
    mkdirSync(paths.work, { recursive: true });
    mkdirSync(leaseDirectory(paths), { recursive: true });
    const id = lease ?? randomBytes(6).toString('hex');
    const before = lease ? readLease(leaseFile(paths, id)) : null;
    if (before && before.actor !== actor)
      throw new StoreError(INVALID, `lease ${id} belongs to ${before.actor}, not ${actor}`);
    const record = {
      schema: LEASE_SCHEMA,
      id,
      actor,
      pid: pid ?? before?.pid ?? null,
      acquiredAt: before?.acquiredAt ?? new Date(now).toISOString(),
      renewedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + leaseMs).toISOString(),
    };
    writeFileAtomic(leaseFile(paths, id), `${JSON.stringify(record, null, 2)}\n`);
    return { path: paths.work, created: isCreated, lease: { ...record, renewed: Boolean(before) } };
  });
}

/**
 * Ends a lease. Releasing one that is already gone is not an error, so a
 * retry is safe.
 * @param {string} root The state root.
 * @param {{ repo?: any, key?: any }} reference The review.
 * @param {{ lease?: any, actor?: any }} options The lease ID, and the actor that holds it.
 * @returns {{ released: boolean, lease: string }} Whether a lease was removed.
 */
export function releaseWorkdir(root, reference, { lease, actor }) {
  checkLeaseId(lease);
  if (typeof actor !== 'string' || !ACTOR.test(actor))
    throw new StoreError(
      INVALID,
      `actor must be human:<name> or agent:<runtime>, got ${JSON.stringify(actor)}`
    );
  const paths = reviewPaths(root, reference);
  return withLock(paths.lock, () => {
    const file = leaseFile(paths, lease);
    const held = readLease(file);
    if (!held) return { released: false, lease };
    if (held.actor !== actor)
      throw new StoreError(INVALID, `lease ${lease} belongs to ${held.actor}, not ${actor}`);
    unlinkSync(file);
    return { released: true, lease };
  });
}

/**
 * Reads a lease file.
 * @param {string} file The lease file.
 * @returns {any} The lease, or null when the file cannot be read or is not a lease.
 */
function readLease(file) {
  try {
    const l = JSON.parse(readFileSync(file, 'utf8'));
    return l.schema === LEASE_SCHEMA ? l : null;
  } catch {
    return null;
  }
}

/**
 * Every lease on a review, each with whether it still counts and why not.
 * A lease file that cannot be read counts, until it is older than the
 * longest lease: an unknown lease is not a released one.
 * @param {string} root The state root.
 * @param {{ repo?: any, key?: any }} reference The review.
 * @param {{ now?: number }} [options] The time now.
 * @returns {any[]} The leases, soonest to expire first.
 */
export function readLeases(root, reference, { now = Date.now() } = {}) {
  const paths = reviewPaths(root, reference);
  const directory = leaseDirectory(paths);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((n) => n.endsWith('.json'))
    .map((n) => {
      const file = path.join(directory, n);
      const l = readLease(file);
      if (!l) {
        const mtime = lstatSync(file).mtimeMs;
        const isLive = now - mtime < MAX_LEASE_MS;
        return {
          id: n.replace(/\.json$/, ''),
          actor: null,
          pid: null,
          expiresAt: null,
          live: isLive,
          why: isLive
            ? 'the lease file cannot be read'
            : 'an unreadable lease file older than the longest lease',
        };
      }
      const isExpired = Date.parse(l.expiresAt) <= now;
      const isExited = l.pid !== null && !alive(l.pid);
      return {
        id: l.id,
        actor: l.actor,
        pid: l.pid,
        acquiredAt: l.acquiredAt,
        expiresAt: l.expiresAt,
        live: !isExpired && !isExited,
        why: isExpired ? 'expired' : isExited ? `process ${l.pid} has exited` : null,
      };
    })
    .toSorted((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)));
}

/**
 * Removes the lease files that no longer count. gc does this when it removes
 * a work directory.
 * @param {string} root The state root.
 * @param {{ repo?: any, key?: any }} reference The review.
 * @param {{ now?: number }} [options] The time now.
 */
export function pruneLeases(root, reference, { now = Date.now() } = {}) {
  const paths = reviewPaths(root, reference);
  const leases = readLeases(root, reference, { now });
  for (const l of leases) {
    if (l.live) continue;
    try {
      unlinkSync(leaseFile(paths, l.id));
    } catch {
      // Already gone, or another process removed it: either way it no longer counts.
    }
  }
}

/**
 * The file's status without following a link, or null when it is gone.
 * @param {string} file The path to look at.
 * @returns {import("node:fs").Stats | null} Its status, or null.
 */
function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
}

/**
 * One walk over a work directory: the bytes it holds on disk, its newest
 * modification, every git repository inside it, and any directory that
 * could not be read. Symbolic links are counted, never followed.
 * @param {string} directory The work directory.
 * @returns {{ bytes: number, newestMs: number, repos: string[], unreadable: string[] }} What the walk found.
 */
export function scanWorkdir(directory) {
  let bytes = 0;
  let newestMs = lstatSync(directory).mtimeMs;
  const repos = [];
  const unreadable = [];
  const stack = [directory];
  while (stack.length > 0) {
    const d = /** @type {string} */ (stack.pop());
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      unreadable.push(d);
      continue;
    }
    // A .git directory, or a .git file for a linked worktree.
    if (entries.some((entry) => entry.name === '.git')) repos.push(d);
    for (const entry of entries) {
      const p = path.join(d, entry.name);
      // An entry that vanished since the directory was read is skipped.
      const st = lstatOrNull(p);
      if (st) {
        bytes += st.blocks == null ? st.size : st.blocks * 512;
        if (st.mtimeMs > newestMs) newestMs = st.mtimeMs;
        if (st.isDirectory()) stack.push(p);
      }
    }
  }
  return { bytes, newestMs, repos, unreadable };
}
