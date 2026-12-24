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
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { checkReference, reviewPaths, type ReviewPaths, type ReviewReference } from './paths.ts';
import { alive, withLock } from './lock.ts';
import { writeFileAtomic } from './atomic.ts';
import { StoreError, INVALID } from './errors.ts';

export const LEASE_SCHEMA = 'agent-review.lease/v1';
export const DEFAULT_LEASE_MS = 4 * 3_600_000;
export const MAX_LEASE_MS = 7 * 86_400_000;

/**
 * A lease file's content.
 */
export interface LeaseRecord {
  schema: typeof LEASE_SCHEMA;
  id: string;
  actor: string;
  pid: number | null;
  acquiredAt: string;
  renewedAt: string;
  expiresAt: string;
}

/**
 * A lease workdir took or renewed.
 */
export interface Lease extends LeaseRecord {
  renewed: boolean;
}

/**
 * A lease as readLeases reports it, with whether it still counts and why
 * not. A lease file that cannot be read has only its ID.
 */
export interface LeaseStatus {
  id: string;
  actor: string | null;
  pid: number | null;
  acquiredAt?: string;
  expiresAt: string | null;
  live: boolean;
  why: string | null;
}

/**
 * The work directory, whether workdir created it, and the caller's lease.
 */
export interface Workdir {
  path: string;
  created: boolean;
  lease: Lease;
}

/**
 * The options workdir takes.
 */
export interface WorkdirOptions {
  actor?: unknown;
  lease?: unknown;
  leaseMs?: number | undefined;
  pid?: unknown;
  now?: number | undefined;
}

/**
 * What one walk over a work directory found.
 */
export interface WorkdirScan {
  bytes: number;
  newestMs: number;
  repos: string[];
  unreadable: string[];
}

const ACTOR = /^(human|agent):[^\s]/;
const LEASE_ID = /^[0-9a-f]{12}$/;
const leaseDirectory = (paths: ReviewPaths): string => path.join(paths.dir, 'leases');
const leaseFile = (paths: ReviewPaths, id: string): string =>
  path.join(leaseDirectory(paths), `${id}.json`);

/**
 * Checks a lease ID a caller gave.
 * @param id The lease ID.
 */
function checkLeaseId(id: unknown): asserts id is string {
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
 * @param root The state root.
 * @param reference The review.
 * @param options The
 * actor taking the lease, a lease ID to renew, how long the lease lasts, the process it is bound to, and the time now.
 * @param options.actor The actor taking the lease: human:<name> or agent:<runtime>.
 * @param options.lease A lease ID to renew.
 * @param options.leaseMs How long the lease lasts.
 * @param options.pid The process the lease is bound to.
 * @param options.now The time now.
 * @returns The work directory, whether this call created it, and the lease.
 */
export function workdir(
  root: string,
  reference: ReviewReference,
  {
    actor,
    lease = null,
    leaseMs = DEFAULT_LEASE_MS,
    pid = null,
    now = Date.now(),
  }: WorkdirOptions = {}
): Workdir {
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
  if (pid !== null && (!Number.isInteger(pid) || (pid as number) <= 0))
    throw new StoreError(INVALID, `pid must be a process ID, got ${JSON.stringify(pid)}`);
  // pid is null or a whole number above 0.
  const processId = pid as number | null;
  if (lease !== null) checkLeaseId(lease);
  const leaseId = lease as string | null;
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
    const id = leaseId ?? randomBytes(6).toString('hex');
    const before = leaseId ? readLease(leaseFile(paths, id)) : null;
    if (before && before.actor !== actor)
      throw new StoreError(INVALID, `lease ${id} belongs to ${before.actor}, not ${actor}`);
    const record: LeaseRecord = {
      schema: LEASE_SCHEMA,
      id,
      actor,
      pid: processId ?? before?.pid ?? null,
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
 * @param root The state root.
 * @param reference The review.
 * @param options The lease ID, and the actor that holds it.
 * @param options.lease The lease ID.
 * @param options.actor The actor that holds it.
 * @returns Whether a lease was removed.
 */
export function releaseWorkdir(
  root: string,
  reference: ReviewReference,
  { lease, actor }: { lease?: unknown; actor?: unknown }
): { released: boolean; lease: string } {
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
 * @param file The lease file.
 * @returns The lease, or null when the file cannot be read or is not a lease.
 */
function readLease(file: string): LeaseRecord | null {
  try {
    // The harness wrote the file; its schema says it is a lease.
    const l = JSON.parse(readFileSync(file, 'utf8')) as LeaseRecord;
    return l.schema === LEASE_SCHEMA ? l : null;
  } catch {
    return null;
  }
}

/**
 * Every lease on a review, each with whether it still counts and why not.
 * A lease file that cannot be read counts, until it is older than the
 * longest lease: an unknown lease is not a released one.
 * @param root The state root.
 * @param reference The review.
 * @param options The time now.
 * @param options.now The time now.
 * @returns The leases, soonest to expire first.
 */
export function readLeases(
  root: string,
  reference: ReviewReference,
  { now = Date.now() }: { now?: number | undefined } = {}
): LeaseStatus[] {
  const paths = reviewPaths(root, reference);
  const directory = leaseDirectory(paths);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((n) => n.endsWith('.json'))
    .map((n): LeaseStatus => {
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
 * @param root The state root.
 * @param reference The review.
 * @param options The time now.
 * @param options.now The time now.
 */
export function pruneLeases(
  root: string,
  reference: ReviewReference,
  { now = Date.now() }: { now?: number | undefined } = {}
): void {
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
 * @param file The path to look at.
 * @returns Its status, or null.
 */
function lstatOrNull(file: string): Stats | null {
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
 * @param directory The work directory.
 * @returns What the walk found.
 */
export function scanWorkdir(directory: string): WorkdirScan {
  let bytes = 0;
  let newestMs = lstatSync(directory).mtimeMs;
  const repos: string[] = [];
  const unreadable: string[] = [];
  const stack = [directory];
  while (stack.length > 0) {
    // The loop runs only while the stack has an entry.
    const d = stack.pop() as string;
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
        // Some file systems report no block count.
        const blocks = st.blocks as number | null | undefined;
        bytes += blocks == null ? st.size : blocks * 512;
        if (st.mtimeMs > newestMs) newestMs = st.mtimeMs;
        if (st.isDirectory()) stack.push(p);
      }
    }
  }
  return { bytes, newestMs, repos, unreadable };
}
