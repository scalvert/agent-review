// Which work directories are in use, and which can go. Each gets one status
// and one answer, removable or not, with the reasons, so a person or an
// agent asks the harness instead of guessing from timestamps.
//
//   in-use     a live lease: someone said they are using it
//   protected  something would be lost or cannot be checked: git work, an
//              unreadable directory or review, a held lock, a link
//   in-review  the round is reviewing or verifying
//   paused     reported, complete, invalidated or not started, with the
//              pull request open or unknown
//   done       the pull request is merged or closed           (removable)
//   idle       nothing changed for idleDays                   (removable)
//
// The first that applies wins, so a live lease or git work keeps a
// directory whatever else is true. done needs CLOSED_GRACE_DAYS without a
// change, and in-review and paused become idle after idleDays.
//
// gc removes work directories and nothing else. A review's events,
// snapshot and leases' history are never touched.
//
// The core runs no programs. What it cannot see from the file system comes
// from callbacks: checkRepo(path) says why a git repository inside a work
// directory must be kept, and hostState(ref) says whether the pull request
// is open, merged or closed.
import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { listReviews, reviewPaths } from '../store/paths.mjs';
import { withLock } from '../store/lock.mjs';
import { pruneLeases, readLeases, scanWorkdir } from '../store/workdir.mjs';
import { StoreError, BUSY, INVALID } from '../store/errors.mjs';
import { openReview } from './review.mjs';
import { next } from './next.mjs';

export const DEFAULT_IDLE_DAYS = 30;
// A merged or closed review's work directory is kept this long after its
// last change, for an agent finishing up without a lease.
export const CLOSED_GRACE_DAYS = 1;
export const WORKDIR_STATUSES = ['in-use', 'protected', 'in-review', 'paused', 'done', 'idle'];
const DAY_MS = 86_400_000;
const IN_REVIEW = new Set(['reviewing', 'verifying']);

// Whole days elapsed. Activity a moment after now counts as zero days, not -1:
// now is whole milliseconds while mtimeMs is fractional, so a file written in
// the same millisecond that now was read can look newer than now.
const days = (ms) => Math.max(0, Math.floor(ms / DAY_MS));
const relativePath = (base, p) => path.relative(base, p) || '.';

/**
 * One review's work directory, assessed now.
 * ownLock: the caller holds the review's lock, so the lock file is not a
 * reason to keep it.
 * @param {string} root The state root.
 * @param {{ repo: string, key: string }} reference The review.
 * @param {{ now?: number | undefined, idleDays?: number | undefined, host?: { state: string, reason?: string | null } | null | undefined, checkRepo?: ((path: string) => { code: string, message: string }[]) | undefined, ownLock?: boolean | undefined }} [options] The time, the idle threshold, the pull request's state, a git check, and whether the caller holds the lock.
 * @returns {any} The directory's status, whether it can be removed, and why; null if it has none.
 */
export function assessWorkdir(
  root,
  reference,
  {
    now = Date.now(),
    idleDays = DEFAULT_IDLE_DAYS,
    host = null,
    checkRepo = () => [],
    ownLock = false,
  } = {}
) {
  const paths = reviewPaths(root, reference);
  let st;
  try {
    st = lstatSync(paths.work);
  } catch {
    return null;
  }
  const base = {
    repo: reference.repo,
    key: reference.key,
    path: paths.work,
    bytes: 0,
    idleDays: null,
    lastActivityAt: null,
    host,
    review: /** @type {{ status: string, round: any, waitingOn: string | null } | null} */ (null),
    leases: readLeases(root, reference, { now }),
  };
  // Only a real directory is a work directory. A link is never walked or
  // removed: what it points to is not the harness's to delete.
  if (!st.isDirectory())
    return {
      ...base,
      status: 'protected',
      removable: false,
      reasons: [
        {
          code: 'not-a-directory',
          message: `${paths.work} is not a directory; remove it by hand if it is not needed`,
        },
      ],
    };

  const scan = scanWorkdir(paths.work);
  const lastActivityMs = Math.max(scan.newestMs, lstatSync(paths.log).mtimeMs);
  const idle = days(now - lastActivityMs);
  const item = {
    ...base,
    bytes: scan.bytes,
    idleDays: idle,
    lastActivityAt: new Date(lastActivityMs).toISOString(),
  };

  let reviewError = null;
  try {
    const n = next(openReview(root, reference).read());
    item.review = { status: n.status, round: n.round ?? null, waitingOn: n.waitingOn ?? null };
  } catch (error) {
    reviewError = error;
  }

  const live = item.leases.filter((l) => l.live);
  if (live.length > 0) {
    return {
      ...item,
      status: 'in-use',
      removable: false,
      reasons: live.map((l) => ({
        code: 'leased',
        message: l.actor
          ? `leased by ${l.actor}${l.pid ? ` (process ${l.pid})` : ''} until ${l.expiresAt}`
          : `lease ${l.id}: ${l.why}`,
      })),
    };
  }

  const keep = [];
  if (!ownLock && existsSync(paths.lock))
    keep.push({ code: 'locked', message: "a writer holds the review's lock" });
  if (reviewError)
    keep.push({
      code: 'review-unreadable',
      message: `the review cannot be read (${reviewError.code ?? 'error'}): ${reviewError.message.split('\n', 1)[0]}`,
    });
  for (const d of scan.unreadable)
    keep.push({ code: 'unreadable', message: `${relativePath(paths.work, d)} cannot be read` });
  for (const r of scan.repos)
    for (const why of checkRepo(r))
      keep.push({
        ...why,
        path: relativePath(paths.work, r),
        message: `${relativePath(paths.work, r)}: ${why.message}`,
      });
  if (keep.length > 0) return { ...item, status: 'protected', removable: false, reasons: keep };

  if (host && (host.state === 'merged' || host.state === 'closed') && idle >= CLOSED_GRACE_DAYS)
    return {
      ...item,
      status: 'done',
      removable: true,
      reasons: [
        {
          code: `host-${host.state}`,
          message: `the pull request is ${host.state}; no lease, and idle ${idle} days`,
        },
      ],
    };
  if (idle >= idleDays)
    return {
      ...item,
      status: 'idle',
      removable: true,
      reasons: [{ code: 'idle', message: `no lease, and idle ${idle} days, at least ${idleDays}` }],
    };
  if (host && (host.state === 'merged' || host.state === 'closed')) {
    return {
      ...item,
      status: 'paused',
      removable: false,
      reasons: [
        {
          code: 'grace',
          message: `the pull request is ${host.state}, but the directory changed under ${CLOSED_GRACE_DAYS} day ago`,
        },
      ],
    };
  }
  const status = item.review && IN_REVIEW.has(item.review.status) ? 'in-review' : 'paused';
  const where = item.review
    ? `the review is ${item.review.status}${item.review.round ? ` (round ${item.review.round})` : ''}`
    : 'the review';
  const pr = host?.state === 'open' ? ', the pull request is open' : '';
  return {
    ...item,
    status,
    removable: false,
    reasons: [{ code: status, message: `${where}${pr}; idle ${idle} days, under ${idleDays}` }],
  };
}

/**
 * Every work directory and its status, without changing anything.
 * @param {string} root The state root.
 * @param {{ now?: number | undefined, idleDays?: number | undefined, repo?: string | null | undefined, hostState?: ((ref: { repo: string, key: string }) => { state: string, reason?: string | null } | null) | undefined, checkRepo?: ((path: string) => { code: string, message: string }[]) | undefined }} [options] The time, the idle threshold, one repository to narrow to, and callbacks for the host and git.
 * @returns {{ idleDays: number, items: any[], bytes: { removable: number, kept: number } }} Each directory's assessment, in status order, and the bytes gc would free.
 */
export function planGc(
  root,
  {
    now = Date.now(),
    idleDays = DEFAULT_IDLE_DAYS,
    repo = null,
    hostState = () => null,
    checkRepo = () => [],
  } = {}
) {
  // eslint-disable-next-line unicorn/prefer-number-is-safe-integer -- isSafeInteger would newly refuse huge values that are accepted today
  if (!Number.isInteger(idleDays) || idleDays < 0)
    throw new StoreError(
      INVALID,
      `idleDays must be a whole number of days, 0 or more, got ${JSON.stringify(idleDays)}`
    );
  const items = [];
  for (const reference of listReviews(root)) {
    if (repo && reference.repo !== repo) continue;
    if (
      !existsSync(reviewPaths(root, reference).work) &&
      !isLink(reviewPaths(root, reference).work)
    )
      continue;
    const item = assessWorkdir(root, reference, {
      now,
      idleDays,
      host: hostState(reference),
      checkRepo,
    });
    if (item) items.push(item);
  }
  const sorted = items.toSorted(
    (a, b) =>
      WORKDIR_STATUSES.indexOf(a.status) - WORKDIR_STATUSES.indexOf(b.status) ||
      b.bytes - a.bytes ||
      a.repo.localeCompare(b.repo) ||
      a.key.localeCompare(b.key)
  );
  return {
    idleDays,
    items: sorted,
    bytes: {
      removable: sum(sorted.filter((item) => item.removable)),
      kept: sum(sorted.filter((item) => !item.removable)),
    },
  };
}

/**
 * Whether a path is a symbolic link.
 * @param {string} p The path.
 * @returns {boolean} True for a link; false for anything else or nothing.
 */
function isLink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

const sum = (items) => {
  let n = 0;
  for (const item of items) n += item.bytes;
  return n;
};

// Remove what the plan marked removable. Each removal holds the review's
// lock and assesses the directory again first, with the host state from the
// plan. One that is no longer removable, or that changed since the plan, is
// kept with the new reasons. Holding the lock means no lease can be taken
// between the check and the removal.
//
// A directory that cannot be removed is reported as failed, with the error,
// and its leases are left alone. It may be partly removed. The run goes on
// to the next directory, so one failure never hides the others' results.
/**
 * Removes what a plan marked removable.
 * @param {string} root The state root.
 * @param {any} plan A plan from planGc.
 * @param {{ now?: number | undefined, checkRepo?: ((path: string) => { code: string, message: string }[]) | undefined }} [options] The time and a git check.
 * @returns {{ idleDays: number, items: any[], bytes: { removed: number, kept: number } }} What happened to each directory, and the bytes freed and kept.
 */
export function applyGc(root, plan, { now = Date.now(), checkRepo = () => [] } = {}) {
  const realRoot = realpathSync(root);
  const items = plan.items.map((item) => {
    if (!item.removable) return { ...item, removed: false };
    const paths = reviewPaths(root, item);
    const kept = (fresh, code, message) => ({
      ...(fresh ?? item),
      status: 'protected',
      removable: false,
      removed: false,
      reasons: [{ code, message }],
    });
    try {
      return withLock(
        paths.lock,
        () => {
          // Never remove anything outside the state root, whatever a link says.
          const real = realpathSync(paths.work);
          if (!real.startsWith(realRoot + path.sep))
            return kept(null, 'outside-root', `${paths.work} resolves outside the state root`);
          const fresh = assessWorkdir(root, item, {
            now,
            idleDays: plan.idleDays,
            host: item.host,
            checkRepo,
            ownLock: true,
          });
          if (!fresh)
            return {
              ...item,
              removed: true,
              reasons: [...item.reasons, { code: 'gone', message: 'already removed' }],
            };
          if (!fresh.removable) return { ...fresh, removed: false };
          // A removable item is a real directory, so it has an activity time.
          if (
            Date.parse(/** @type {string} */ (fresh.lastActivityAt)) >
            Date.parse(item.lastActivityAt)
          )
            return kept(fresh, 'changed', 'the work directory changed after the plan was made');
          rmSync(paths.work, { recursive: true });
          pruneLeases(root, item, { now });
          return { ...fresh, removed: true };
        },
        { timeoutMs: 0 }
      );
    } catch (error) {
      if (error.code === BUSY) return kept(null, 'locked', "a writer holds the review's lock");
      if (error.code === 'ENOENT')
        return {
          ...item,
          removed: true,
          reasons: [...item.reasons, { code: 'gone', message: 'already removed' }],
        };
      const failure = {
        code: error.code ?? null,
        message: String(error.message ?? error).split('\n', 1)[0],
      };
      return {
        ...item,
        status: 'failed',
        removable: false,
        removed: false,
        reasons: [
          {
            code: 'remove-failed',
            error: failure,
            message: `removing it failed (${failure.code ?? 'error'}): ${failure.message}; it may be partly removed`,
          },
        ],
      };
    }
  });
  return {
    idleDays: plan.idleDays,
    items,
    bytes: {
      removed: sum(items.filter((item) => item.removed)),
      kept: sum(items.filter((item) => !item.removed)),
    },
  };
}
