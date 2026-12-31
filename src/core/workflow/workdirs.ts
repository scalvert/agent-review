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
import { listReviews, reviewPaths, type ReviewId } from '../store/paths.ts';
import { withLock } from '../store/lock.ts';
import { pruneLeases, readLeases, scanWorkdir, type LeaseStatus } from '../store/workdir.ts';
import { StoreError, BUSY, INVALID, errorCode } from '../store/errors.ts';
import { openReview } from './review.ts';
import { next, type NextStatus, type WaitingOn } from './next.ts';

export const DEFAULT_IDLE_DAYS = 30;
// A merged or closed review's work directory is kept this long after its
// last change, for an agent finishing up without a lease.
export const CLOSED_GRACE_DAYS = 1;
export const WORKDIR_STATUSES = [
  'in-use',
  'protected',
  'in-review',
  'paused',
  'done',
  'idle',
] as const;
const DAY_MS = 86_400_000;
const IN_REVIEW = new Set(['reviewing', 'verifying']);

/**
 * A work directory's status.
 */
export type WorkdirStatus = (typeof WORKDIR_STATUSES)[number];

/**
 * Whether the pull request is open, merged or closed, as the host says, and why not when unknown.
 */
export interface HostState {
  state: string;
  reason?: string | null;
}

/**
 * Why a git repository inside a work directory must be kept.
 */
export interface RepositoryProblem {
  code: string;
  message: string;
}

/**
 * Says why a git repository inside a work directory must be kept; empty when it need not be.
 */
export type RepositoryCheck = (path: string) => RepositoryProblem[];

/**
 * One reason for a work directory's status.
 */
export interface WorkdirReason {
  code: string;
  message: string;
  path?: string;
  error?: { code: unknown; message: string };
}

/**
 * The review a work directory belongs to, as next sees it.
 */
export interface WorkdirReview {
  status: NextStatus;
  round: number | null;
  waitingOn: WaitingOn;
}

/**
 * One work directory, assessed: its status, whether it can be removed, and why.
 */
export interface WorkdirAssessment {
  repo: string;
  key: string;
  path: string;
  bytes: number;
  idleDays: number | null;
  lastActivityAt: string | null;
  host: HostState | null;
  review: WorkdirReview | null;
  leases: LeaseStatus[];
  status: WorkdirStatus;
  removable: boolean;
  reasons: WorkdirReason[];
}

/**
 * Every work directory and its status, and the bytes gc would free and keep.
 */
export interface GcPlan {
  idleDays: number;
  items: WorkdirAssessment[];
  bytes: { removable: number; kept: number };
}

/**
 * What gc did with one work directory. A removal that failed has status failed.
 */
export interface GcItem extends Omit<WorkdirAssessment, 'status'> {
  status: WorkdirStatus | 'failed';
  removed: boolean;
}

/**
 * What gc did with each work directory, and the bytes freed and kept.
 */
export interface GcResult {
  idleDays: number;
  items: GcItem[];
  bytes: { removed: number; kept: number };
}

/**
 * What assessWorkdir takes, besides the review.
 */
export interface AssessOptions {
  now?: number | undefined;
  idleDays?: number | undefined;
  host?: HostState | null | undefined;
  checkRepo?: RepositoryCheck | undefined;
  ownLock?: boolean | undefined;
}

// Whole days elapsed. Activity a moment after now counts as zero days, not -1:
// now is whole milliseconds while mtimeMs is fractional, so a file written in
// the same millisecond that now was read can look newer than now.
const days = (ms: number): number => Math.max(0, Math.floor(ms / DAY_MS));
const relativePath = (base: string, p: string): string => path.relative(base, p) || '.';

/**
 * One review's work directory, assessed now.
 * ownLock: the caller holds the review's lock, so the lock file is not a
 * reason to keep it.
 * @param root The state root.
 * @param reference The review.
 * @param options The time, the idle threshold, the pull request's state, a git check, and whether the caller holds the lock.
 * @param options.now The time now.
 * @param options.idleDays How many days without a change make a directory idle.
 * @param options.host The pull request's state, if known.
 * @param options.checkRepo Says why a git repository inside the directory must be kept.
 * @param options.ownLock Whether the caller holds the review's lock.
 * @returns The directory's status, whether it can be removed, and why; null if it has none.
 */
export function assessWorkdir(
  root: string,
  reference: ReviewId,
  {
    now = Date.now(),
    idleDays = DEFAULT_IDLE_DAYS,
    host = null,
    checkRepo: checkRepository = () => [],
    ownLock = false,
  }: AssessOptions = {}
): WorkdirAssessment | null {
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
    review: null as WorkdirReview | null,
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

  let reviewError: unknown = null;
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

  const keep: WorkdirReason[] = [];
  if (!ownLock && existsSync(paths.lock))
    keep.push({ code: 'locked', message: "a writer holds the review's lock" });
  if (reviewError)
    keep.push({
      code: 'review-unreadable',
      message: `the review cannot be read (${errorCode(reviewError) ?? 'error'}): ${(reviewError as Error).message.split('\n', 1)[0]}`,
    });
  for (const d of scan.unreadable)
    keep.push({ code: 'unreadable', message: `${relativePath(paths.work, d)} cannot be read` });
  for (const r of scan.repos)
    for (const why of checkRepository(r))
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
 * @param root The state root.
 * @param options The time, the idle threshold, one repository to narrow to, and callbacks for the host and git.
 * @param options.now The time now.
 * @param options.idleDays How many days without a change make a directory idle.
 * @param options.repo One repository, as owner/name, to narrow to.
 * @param options.hostState Says whether a review's pull request is open, merged or closed.
 * @param options.checkRepo Says why a git repository inside a work directory must be kept.
 * @returns Each directory's assessment, in status order, and the bytes gc would free.
 */
export function planGc(
  root: string,
  {
    now = Date.now(),
    idleDays = DEFAULT_IDLE_DAYS,
    repo: repository = null,
    hostState = () => null,
    checkRepo: checkRepository = () => [],
  }: {
    now?: number | undefined;
    idleDays?: number | undefined;
    repo?: string | null | undefined;
    hostState?: ((reference: ReviewId) => HostState | null) | undefined;
    checkRepo?: RepositoryCheck | undefined;
  } = {}
): GcPlan {
  // eslint-disable-next-line unicorn/prefer-number-is-safe-integer -- isSafeInteger would newly refuse huge values that are accepted today
  if (!Number.isInteger(idleDays) || idleDays < 0)
    throw new StoreError(
      INVALID,
      `idleDays must be a whole number of days, 0 or more, got ${JSON.stringify(idleDays)}`
    );
  const items: WorkdirAssessment[] = [];
  for (const reference of listReviews(root)) {
    if (repository && reference.repo !== repository) continue;
    if (
      !existsSync(reviewPaths(root, reference).work) &&
      !isLink(reviewPaths(root, reference).work)
    )
      continue;
    const item = assessWorkdir(root, reference, {
      now,
      idleDays,
      host: hostState(reference),
      checkRepo: checkRepository,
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
 * @param p The path.
 * @returns True for a link; false for anything else or nothing.
 */
function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

const sum = (items: readonly { bytes: number }[]): number => {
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
 * @param root The state root.
 * @param plan A plan from planGc.
 * @param options The time and a git check.
 * @param options.now The time now.
 * @param options.checkRepo Says why a git repository inside a work directory must be kept.
 * @returns What happened to each directory, and the bytes freed and kept.
 */
export function applyGc(
  root: string,
  plan: Pick<GcPlan, 'idleDays' | 'items'>,
  {
    now = Date.now(),
    checkRepo: checkRepository = () => [],
  }: { now?: number | undefined; checkRepo?: RepositoryCheck | undefined } = {}
): GcResult {
  const realRoot = realpathSync(root);
  const items = plan.items.map((item): GcItem => {
    if (!item.removable) return { ...item, removed: false };
    const paths = reviewPaths(root, item);
    const kept = (fresh: WorkdirAssessment | null, code: string, message: string): GcItem => ({
      ...(fresh ?? item),
      status: 'protected',
      removable: false,
      removed: false,
      reasons: [{ code, message }],
    });
    try {
      return withLock(
        paths.lock,
        (): GcItem => {
          // Never remove anything outside the state root, whatever a link says.
          const real = realpathSync(paths.work);
          if (!real.startsWith(realRoot + path.sep))
            return kept(null, 'outside-root', `${paths.work} resolves outside the state root`);
          const fresh = assessWorkdir(root, item, {
            now,
            idleDays: plan.idleDays,
            host: item.host,
            checkRepo: checkRepository,
            ownLock: true,
          });
          if (!fresh)
            return {
              ...item,
              removed: true,
              reasons: [...item.reasons, { code: 'gone', message: 'already removed' }],
            };
          if (!fresh.removable) return { ...fresh, removed: false };
          // A removable item is a real directory, so it has an activity time,
          // and so did the planned one.
          if (
            Date.parse(fresh.lastActivityAt as string) > Date.parse(item.lastActivityAt as string)
          )
            return kept(fresh, 'changed', 'the work directory changed after the plan was made');
          rmSync(paths.work, { recursive: true });
          pruneLeases(root, item, { now });
          return { ...fresh, removed: true };
        },
        { timeoutMs: 0 }
      );
    } catch (error) {
      const code = errorCode(error);
      if (code === BUSY) return kept(null, 'locked', "a writer holds the review's lock");
      if (code === 'ENOENT')
        return {
          ...item,
          removed: true,
          reasons: [...item.reasons, { code: 'gone', message: 'already removed' }],
        };
      const failure = {
        code: code ?? null,
        // split always gives at least one part.
        message: String((error as { message?: unknown }).message ?? error).split(
          '\n',
          1
        )[0] as string,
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
