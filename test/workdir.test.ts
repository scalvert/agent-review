// Work directories, leases and gc: scratch space per review, a status that
// says whether it is in use, and removal only of what is done or idle,
// never with git work inside and never with the review's history.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CLOSED_GRACE_DAYS,
  INVALID,
  applyGc,
  openReview,
  planGc,
  readLeases,
  releaseWorkdir,
  reviewPaths,
  workdir,
} from '../src/index.ts';
import type {
  HostState,
  Lease,
  RepositoryProblem,
  ReviewId,
  ReviewPaths,
  StoreError,
  WorkdirReason,
  WorkdirStatus,
} from '../src/index.ts';
import { repositoryWorkState } from '../src/adapters/git.ts';
import { pullState } from '../src/adapters/github.ts';
import { acquire, release } from '../src/core/store/lock.ts';
import { gitRepository, runCli } from './helpers.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const AGENT = 'agent:test';
const root = (): string => mkdtempSync(path.join(tmpdir(), 'gc-'));
const code = (c: string) => (error: StoreError) => error.code === c;
const later = (days: number): number => Date.now() + days * DAY;
const REPO = gitRepository({ version: 1 });

/**
 * A review's reference, work directory, lease and paths.
 */
interface ReviewFixture {
  ref: ReviewId;
  path: string;
  lease: Lease;
  paths: ReviewPaths;
}

/**
 * A started review (reviewing), or one reported with no findings (complete),
 * with a work directory holding one file. The lease from workdir() runs out
 * after 4 hours, so a plan a day later sees none.
 * @param state The state root.
 * @param key The review's key.
 * @param options The repository, the file to write (null for none), and whether to report.
 * @param options.repo The repository.
 * @param options.file The file to write, or null for none.
 * @param options.reported Whether to report.
 * @returns The review's reference, work directory, lease and paths.
 */
function review(
  state: string,
  key: string,
  {
    repo: repository = 'acme/widgets',
    file = 'scratch.txt',
    reported = false,
  }: { repo?: string; file?: string | null; reported?: boolean } = {}
): ReviewFixture {
  const reference = { repo: repository, key };
  const r = openReview(state, reference);
  r.start({
    git: REPO.adapter,
    targetRef: 'main',
    head: 'feature',
    lenses: ['security'],
    actor: AGENT,
  });
  if (reported) {
    r.recordRun({
      slot: 'correctness',
      status: 'ok',
      model: 'anthropic/opus',
      head: REPO.head,
      actor: AGENT,
      findings: [],
    });
    r.recordRun({
      slot: 'security',
      status: 'ok',
      model: 'openai/gpt-5.5',
      head: REPO.head,
      actor: AGENT,
      findings: [],
    });
    r.advance({ actor: AGENT });
    r.report({ actor: AGENT });
  }
  const { path: workPath, lease } = workdir(state, reference, { actor: AGENT });
  if (file) writeFileSync(path.join(workPath, file), 'x'.repeat(4096));
  return { ref: reference, path: workPath, lease, paths: reviewPaths(state, reference) };
}

const git = (directory: string, ...gitArguments: string[]): string =>
  execFileSync(
    'git',
    [
      '-C',
      directory,
      '-c',
      'user.email=t@example.com',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      ...gitArguments,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();

/**
 * The tests change only the local clone, so they can share one bare remote
 * and copy the clone instead of pushing the same commit for every case.
 * @returns A clean clone with one commit on the remote.
 */
function cleanClone(): string {
  const into = mkdtempSync(path.join(tmpdir(), 'gc-template-'));
  const remote = mkdtempSync(path.join(tmpdir(), 'gc-remote-'));
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(into, 'clone', '-q', remote, 'repo');
  const directory = path.join(into, 'repo');
  writeFileSync(path.join(directory, 'a.txt'), '1\n');
  git(directory, 'add', '-A');
  git(directory, 'commit', '-q', '-m', 'one');
  git(directory, 'push', '-q', 'origin', 'HEAD:main');
  return directory;
}

const cleanCloneCache = new Map<string, string>();

/**
 * Each case needs its own index, working tree and refs.
 * @param into The parent directory.
 * @returns The copy's directory.
 */
function clone(into: string): string {
  let templateDirectory = cleanCloneCache.get('default');
  if (!templateDirectory) {
    templateDirectory = cleanClone();
    cleanCloneCache.set('default', templateDirectory);
  }
  const directory = path.join(into, 'repo');
  cpSync(templateDirectory, directory, { recursive: true });
  return directory;
}

// The host's answer for a pull request that has merged.
const mergedHost = (): HostState => ({ state: 'merged', reason: null });

const byKey = <T extends { key: string }>(plan: { items: T[] }): Record<string, T> =>
  Object.fromEntries(plan.items.map((item) => [item.key, item]));
const status = (
  item:
    { status: WorkdirStatus | 'failed'; removable: boolean; reasons: WorkdirReason[] } | undefined
) => [item?.status, item?.removable, item?.reasons[0]?.code];

test('workdir: needs a review and an actor, lives under it, and hands out a lease', () => {
  const state = root();
  assert.throws(
    () => workdir(state, { repo: 'acme/widgets', key: '7' }, { actor: AGENT }),
    code(INVALID)
  );
  const { ref, paths, lease } = review(state, '7', { file: null });
  assert.equal(paths.work, path.join(paths.dir, 'work'));
  assert.throws(() => workdir(state, ref, {}), code(INVALID), 'a lease names who holds it');
  assert.throws(() => workdir(state, ref, { actor: AGENT, leaseMs: 0 }), code(INVALID));
  assert.match(lease.id, /^[0-9a-f]{12}$/);
  assert.equal(lease.renewed, false);
  assert.equal(Date.parse(lease.expiresAt) - Date.parse(lease.renewedAt), 4 * HOUR);
  assert.ok(
    existsSync(path.join(paths.dir, 'leases', `${lease.id}.json`)),
    'leases live outside work/'
  );

  const again = workdir(state, ref, { actor: AGENT, lease: lease.id, leaseMs: 8 * HOUR });
  assert.deepEqual(
    [again.created, again.lease.id, again.lease.renewed, again.lease.acquiredAt],
    [false, lease.id, true, lease.acquiredAt]
  );
  assert.throws(
    () => workdir(state, ref, { actor: 'agent:other', lease: lease.id }),
    code(INVALID),
    'only its holder renews a lease'
  );
  assert.throws(() => workdir(state, ref, { actor: AGENT, lease: '../../x' }), code(INVALID));

  for (const actor of [undefined, null, '', 'nobody']) {
    assert.throws(
      () => releaseWorkdir(state, ref, { lease: lease.id, actor }),
      code(INVALID),
      'a release names who holds the lease'
    );
  }
  assert.throws(() => releaseWorkdir(state, ref, { lease: lease.id }), code(INVALID));
  assert.throws(
    () => releaseWorkdir(state, ref, { lease: lease.id, actor: 'agent:other' }),
    code(INVALID),
    'only its holder releases a lease'
  );
  assert.equal(
    readLeases(state, ref).find((l) => l.id === lease.id)?.live,
    true,
    'a refused release leaves the lease'
  );

  assert.deepEqual(releaseWorkdir(state, ref, { lease: lease.id, actor: AGENT }), {
    released: true,
    lease: lease.id,
  });
  assert.deepEqual(
    releaseWorkdir(state, ref, { lease: lease.id, actor: AGENT }),
    { released: false, lease: lease.id },
    'a retry is safe'
  );
});

test('status: a live lease is in use, whatever else is true', () => {
  const state = root();
  const { ref } = review(state, '1');
  workdir(state, ref, { actor: 'agent:long-eval', leaseMs: 7 * DAY });
  const [item] = planGc(state, { idleDays: 0, now: later(2), hostState: mergedHost }).items;
  assert.deepEqual(status(item), ['in-use', false, 'leased']);
  assert.match(String(item?.reasons[0]?.message), /leased by agent:long-eval until /);
  assert.equal(item?.leases.filter((l) => l.live).length, 1);
  assert.equal(item?.leases.find((l) => !l.live)?.why, 'expired');
});

test('status: a lease whose process has exited no longer counts', async () => {
  const state = root();
  const { ref } = review(state, '1');
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => child.on('exit', r));
  workdir(state, ref, { actor: AGENT, leaseMs: 7 * DAY, pid: child.pid });
  const exited = readLeases(state, ref, { now: later(1) }).find((l) => l.pid === child.pid);
  assert.deepEqual([exited?.live, exited?.why], [false, `process ${child.pid} has exited`]);

  workdir(state, ref, { actor: AGENT, leaseMs: 7 * DAY, pid: process.pid });
  assert.equal(
    planGc(state, { idleDays: 0, now: later(1) }).items[0]?.status,
    'in-use',
    'a live process keeps it'
  );
});

test('status: renewing a lease without a pid keeps the process it was bound to', async () => {
  const state = root();
  const { ref } = review(state, '1');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  const exit = new Promise((r) => child.on('exit', r));
  try {
    const { lease } = workdir(state, ref, { actor: AGENT, leaseMs: 7 * DAY, pid: child.pid });
    const renewed = workdir(state, ref, { actor: AGENT, lease: lease.id, leaseMs: 7 * DAY });
    assert.equal(renewed.lease.pid, child.pid);
    assert.equal(readLeases(state, ref).find((l) => l.id === lease.id)?.live, true);
    const other = workdir(state, ref, {
      actor: AGENT,
      lease: lease.id,
      leaseMs: 7 * DAY,
      pid: process.pid,
    });
    assert.equal(other.lease.pid, process.pid, 'a pid given on renewal replaces it');
    workdir(state, ref, { actor: AGENT, lease: lease.id, leaseMs: 7 * DAY, pid: child.pid });
  } finally {
    child.kill();
  }
  await exit;
  const l = readLeases(state, ref).find((x) => x.pid === child.pid);
  assert.deepEqual([l?.live, l?.why], [false, `process ${child.pid} has exited`]);
});

test('status: in review, paused, done and idle, from the workflow and the host', () => {
  const state = root();
  review(state, 'reviewing');
  review(state, 'complete', { reported: true });
  review(state, 'merged', { reported: true });
  review(state, 'closed');
  review(state, 'fresh-merge');
  const host = new Map([
    ['merged', 'merged'],
    ['closed', 'closed'],
    ['fresh-merge', 'merged'],
    ['complete', 'open'],
  ]);
  const hostState = (reference: ReviewId): HostState | null => {
    const pullRequest = host.get(reference.key);
    return pullRequest ? { state: pullRequest, reason: null } : null;
  };

  const p = byKey(planGc(state, { idleDays: 30, now: later(CLOSED_GRACE_DAYS + 1), hostState }));
  assert.deepEqual(status(p.reviewing), ['in-review', false, 'in-review']);
  assert.match(String(p.reviewing?.reasons[0]?.message), /the review is reviewing \(round 1\)/);
  assert.deepEqual(p.reviewing?.review, { status: 'reviewing', round: 1, waitingOn: 'agent' });
  assert.deepEqual(status(p.complete), ['paused', false, 'paused']);
  assert.match(
    String(p.complete?.reasons[0]?.message),
    /complete \(round 1\), the pull request is open/
  );
  assert.deepEqual(status(p.merged), ['done', true, 'host-merged']);
  assert.deepEqual(
    status(p.closed),
    ['done', true, 'host-closed'],
    'a merged or closed pull request ends the review, whatever its state'
  );

  const soon = byKey(planGc(state, { idleDays: 30, now: later(0.5), hostState }));
  assert.deepEqual(status(soon['fresh-merge']), ['paused', false, 'grace']);

  const old = byKey(planGc(state, { idleDays: 30, now: later(31), hostState }));
  assert.deepEqual(status(old.reviewing), ['idle', true, 'idle']);
  assert.deepEqual(status(old.complete), ['idle', true, 'idle']);
});

test('status: the list is ordered by status, and a dry run changes nothing', () => {
  const state = root();
  review(state, 'idle');
  const busy = review(state, 'busy');
  workdir(state, busy.ref, { actor: AGENT, leaseMs: 7 * DAY });
  const plan = planGc(state, { idleDays: 0, now: later(1) });
  assert.deepEqual(
    plan.items.map((item) => [item.key, item.status]),
    [
      ['busy', 'in-use'],
      ['idle', 'idle'],
    ]
  );
  assert.ok(plan.bytes.removable >= 4096);
  assert.ok(plan.items.every((item) => existsSync(item.path)));
});

test("apply: removes the work directory and its spent leases, never the review's history", () => {
  const state = root();
  const { paths, ref } = review(state, '1');
  const log = readFileSync(paths.log, 'utf8');
  const done = applyGc(state, planGc(state, { idleDays: 0, now: later(1) }), { now: later(1) });
  assert.equal(done.items[0]?.removed, true);
  assert.ok(done.bytes.removed >= 4096);
  assert.ok(!existsSync(paths.work));
  assert.equal(readFileSync(paths.log, 'utf8'), log);
  assert.ok(existsSync(paths.snapshot));
  assert.deepEqual(readdirSync(path.join(paths.dir, 'leases')), [], 'the spent lease is pruned');
  assert.equal(openReview(state, ref).read().round, 1, 'the review reads as before');
  assert.equal(planGc(state, { idleDays: 0 }).items.length, 0);
});

test('git work protects a directory: uncommitted, untracked, unpushed or stashed', () => {
  const state = root();
  const cases: Record<string, (d: string) => void> = {
    clean: () => {},
    dirty: (d) => writeFileSync(path.join(d, 'a.txt'), '2\n'),
    untracked: (d) => writeFileSync(path.join(d, 'new.txt'), 'n\n'),
    unpushed: (d) => {
      writeFileSync(path.join(d, 'b.txt'), 'b\n');
      git(d, 'add', '-A');
      git(d, 'commit', '-q', '-m', 'local only');
    },
    stashed: (d) => {
      writeFileSync(path.join(d, 'a.txt'), '3\n');
      git(d, 'stash', '-q');
    },
  };
  for (const [key, change] of Object.entries(cases))
    change(clone(review(state, key, { file: null }).path));

  const plan = byKey(planGc(state, { idleDays: 0, now: later(1), checkRepo: repositoryWorkState }));
  assert.deepEqual(
    status(plan.clean),
    ['idle', true, 'idle'],
    'everything in it can be fetched again'
  );
  assert.deepEqual(
    Object.fromEntries(
      Object.keys(cases)
        .filter((k) => k !== 'clean')
        .map((k) => [k, status(plan[k])])
    ),
    {
      dirty: ['protected', false, 'git-uncommitted'],
      untracked: ['protected', false, 'git-uncommitted'],
      unpushed: ['protected', false, 'git-unpushed'],
      stashed: ['protected', false, 'git-stashed'],
    }
  );
  assert.equal(plan.unpushed?.reasons[0]?.path, 'repo');
});

test('checking a clone does not rewrite its index, so planning neither moves its idle time nor stops gc', () => {
  const state = root();
  const { ref, path: workPath, lease } = review(state, '1', { file: null });
  releaseWorkdir(state, ref, { lease: lease.id, actor: AGENT });
  const directory = clone(workPath);
  // Touch a tracked file without changing it, so the index's cached stat
  // data is stale and a plain git status would refresh and write the index.
  const index = path.join(directory, '.git', 'index');
  const old = new Date(Date.now() - HOUR);
  utimesSync(index, old, old);
  const touched = new Date(Date.now() - HOUR / 2);
  utimesSync(path.join(directory, 'a.txt'), touched, touched);
  const before = statSync(index).mtimeMs;

  const plan = planGc(state, { idleDays: 0, checkRepo: repositoryWorkState });
  assert.deepEqual(status(plan.items[0]), ['idle', true, 'idle']);
  assert.equal(statSync(index).mtimeMs, before, 'planning leaves the index alone');

  const done = applyGc(state, plan, { checkRepo: repositoryWorkState });
  assert.equal(done.items[0]?.removed, true, JSON.stringify(done.items[0]?.reasons));
  assert.ok(!existsSync(workPath));
});

test('activity a moment after now counts as zero idle days, not as under the threshold', () => {
  // Date.now() is whole milliseconds and mtimeMs is fractional, so a file
  // written in the same millisecond that now is read can look newer than now.
  const state = root();
  const { ref, lease } = review(state, '1');
  releaseWorkdir(state, ref, { lease: lease.id, actor: AGENT });
  const [first] = planGc(state, { idleDays: 0 }).items;
  assert.ok(first?.lastActivityAt);
  const now = Date.parse(first.lastActivityAt) - 1;

  const [item] = planGc(state, { idleDays: 0, now }).items;
  assert.deepEqual(status(item), ['idle', true, 'idle']);
  assert.equal(item?.idleDays, 0);
});

test('a linked worktree on a branch can go; one with commits only its HEAD has is protected', () => {
  const state = root();
  const mainParent = mkdtempSync(path.join(tmpdir(), 'gc-main-'));
  const main = clone(mainParent);
  const onBranch = review(state, 'branch', { file: null }).path;
  git(main, 'worktree', 'add', '-q', '-b', 'feature', path.join(onBranch, 'wt'));
  writeFileSync(path.join(onBranch, 'wt', 'c.txt'), 'c\n');
  git(path.join(onBranch, 'wt'), 'add', '-A');
  git(path.join(onBranch, 'wt'), 'commit', '-q', '-m', 'on the branch');

  const detached = review(state, 'detached', { file: null }).path;
  git(main, 'worktree', 'add', '-q', '--detach', path.join(detached, 'wt'));
  writeFileSync(path.join(detached, 'wt', 'd.txt'), 'd\n');
  git(path.join(detached, 'wt'), 'add', '-A');
  git(path.join(detached, 'wt'), 'commit', '-q', '-m', 'only HEAD has this');

  const plan = byKey(planGc(state, { idleDays: 0, now: later(1), checkRepo: repositoryWorkState }));
  assert.equal(plan.branch?.removable, true, 'the branch keeps the commit in the main repository');
  assert.deepEqual(status(plan.detached), ['protected', false, 'git-unpushed']);
  assert.match(String(plan.detached?.reasons[0]?.message), /on no remote or branch/);
});

test('protected: a repository git cannot read, or a review the harness cannot read', () => {
  const state = root();
  const { path: workPath } = review(state, '1', { file: null });
  mkdirSync(path.join(workPath, 'broken'));
  writeFileSync(path.join(workPath, 'broken', '.git'), 'gitdir: /nonexistent/worktree\n');
  const [item] = planGc(state, {
    idleDays: 0,
    now: later(1),
    checkRepo: repositoryWorkState,
  }).items;
  assert.deepEqual(status(item), ['protected', false, 'git-unreadable']);

  const other = review(state, '2');
  writeFileSync(other.paths.log, `${readFileSync(other.paths.log, 'utf8')}{"not":"an event"}\n`);
  const p = byKey(planGc(state, { idleDays: 0, now: later(1) }));
  assert.deepEqual(status(p[2]), ['protected', false, 'review-unreadable']);
});

test('apply assesses again under the lock: a new lease, a held lock, a change, or new git work keeps it', () => {
  const state = root();
  const leased = review(state, 'leased');
  const locked = review(state, 'locked');
  const changed = review(state, 'changed');
  const gitWork = review(state, 'git');
  mkdirSync(path.join(gitWork.path, 'repo'));
  writeFileSync(path.join(gitWork.path, 'repo', '.git'), '');
  // Clean when planned, with uncommitted work by the time gc removes it.
  const plan = planGc(state, { idleDays: 0, now: later(1), checkRepo: () => [] });
  assert.ok(plan.items.every((item) => item.removable));

  workdir(state, leased.ref, { actor: 'agent:late', leaseMs: 7 * DAY });
  const token = acquire(locked.paths.lock);
  const late = path.join(changed.path, 'late.txt');
  writeFileSync(late, 'x');
  const future = new Date(Date.now() + 5000);
  utimesSync(late, future, future);
  const checkRepository = (r: string): RepositoryProblem[] =>
    r === path.join(gitWork.path, 'repo')
      ? [{ code: 'git-uncommitted', message: '1 uncommitted path' }]
      : [];
  try {
    const done = byKey(applyGc(state, plan, { now: later(1), checkRepo: checkRepository }));
    assert.deepEqual(status(done.leased), ['in-use', false, 'leased']);
    assert.deepEqual(status(done.locked), ['protected', false, 'locked']);
    assert.deepEqual(status(done.changed), ['protected', false, 'changed']);
    assert.deepEqual(status(done.git), ['protected', false, 'git-uncommitted']);
    assert.match(String(done.git?.reasons[0]?.message), /^repo: /);
    assert.ok(Object.values(done).every((item) => item.removed === false));
  } finally {
    release(locked.paths.lock, token);
  }
  for (const r of [leased, locked, changed, gitWork]) assert.ok(existsSync(r.path));
});

test('a work directory that is a link is never walked or removed', () => {
  const state = root();
  const outside = mkdtempSync(path.join(tmpdir(), 'gc-outside-'));
  writeFileSync(path.join(outside, 'keep.txt'), 'mine');
  const { paths } = review(state, '1', { file: null });
  execFileSync('rm', ['-r', paths.work]);
  symlinkSync(outside, paths.work);
  const plan = planGc(state, { idleDays: 0, now: later(1) });
  assert.deepEqual(
    [...status(plan.items[0]), plan.items[0]?.bytes],
    ['protected', false, 'not-a-directory', 0]
  );

  // Even a plan that says removable is checked again before anything goes.
  const planned = plan.items[0];
  assert.ok(planned);
  const forged = {
    ...plan,
    items: [{ ...planned, removable: true, lastActivityAt: new Date(later(1)).toISOString() }],
  };
  const [item] = applyGc(state, forged, { now: later(1) }).items;
  assert.deepEqual([item?.removed, item?.reasons[0]?.code], [false, 'outside-root']);
  assert.ok(existsSync(path.join(outside, 'keep.txt')));
});

/**
 * Three removable directories, in plan order 1, 2, 3 (largest first). The
 * second holds a read-only directory with a file in it, so removing it fails
 * part way. undo() restores the mode so the temporary directory can go.
 * @param state The state root.
 * @returns The three reviews, the read-only directory, and undo.
 */
function threeWithOneStuck(state: string): {
  one: ReviewFixture;
  two: ReviewFixture;
  three: ReviewFixture;
  stuck: string;
  undo: () => void;
} {
  const one = review(state, '1');
  writeFileSync(path.join(one.path, 'big.bin'), 'x'.repeat(65_536));
  const two = review(state, '2');
  const stuck = path.join(two.path, 'ro');
  mkdirSync(stuck);
  writeFileSync(path.join(stuck, 'held.txt'), 'x'.repeat(4096));
  chmodSync(stuck, 0o555);
  const three = review(state, '3', { file: null });
  return { one, two, three, stuck, undo: () => chmodSync(stuck, 0o755) };
}
const isRootUser = process.getuid?.() === 0;

// Root can remove a read-only directory, so these two cannot fail as root.
test.skipIf(isRootUser)(
  'apply: a directory that cannot be removed is reported as failed, and the others still go',
  ({ onTestFinished }) => {
    const state = root();
    const { one, two, three, stuck, undo } = threeWithOneStuck(state);
    onTestFinished(undo);
    const plan = planGc(state, { idleDays: 0, now: later(1) });
    assert.deepEqual(
      plan.items.map((item) => [item.key, item.removable]),
      [
        ['1', true],
        ['2', true],
        ['3', true],
      ]
    );

    const done = applyGc(state, plan, { now: later(1) });
    const k = byKey(done);
    const [k1, k2, k3] = [k['1'], k['2'], k['3']];
    assert.ok(k1 && k2 && k3);
    assert.deepEqual(
      done.items.map((item) => [item.key, item.status, item.removed]),
      [
        ['1', 'idle', true],
        ['2', 'failed', false],
        ['3', 'idle', true],
      ]
    );
    assert.equal(k2.removable, false);
    assert.equal(k2.reasons.length, 1);
    assert.equal(k2.reasons[0]?.code, 'remove-failed');
    assert.match(String(k2.reasons[0]?.error?.code), /^(EACCES|EPERM|ENOTEMPTY)$/);
    assert.match(String(k2.reasons[0]?.message), /may be partly removed/);
    assert.equal(
      done.bytes.removed,
      k1.bytes + k3.bytes,
      'the removed total covers only the removed ones'
    );
    assert.ok(!existsSync(one.path));
    assert.ok(!existsSync(three.path));
    assert.ok(existsSync(path.join(stuck, 'held.txt')));
    assert.deepEqual(
      readdirSync(path.join(two.paths.dir, 'leases')),
      [`${two.lease.id}.json`],
      "the failed directory's leases are left alone"
    );
    assert.deepEqual(readdirSync(path.join(one.paths.dir, 'leases')), []);
    assert.deepEqual(readdirSync(path.join(three.paths.dir, 'leases')), []);
  }
);

test('plan: --repo narrows it, and idleDays must be a whole number', () => {
  const state = root();
  review(state, '1');
  review(state, '1', { repo: 'acme/other' });
  assert.deepEqual(
    planGc(state, { idleDays: 0, now: later(1), repo: 'acme/other' }).items.map(
      (item) => item.repo
    ),
    ['acme/other']
  );
  assert.throws(() => planGc(state, { idleDays: -1 }), code(INVALID));
  assert.throws(() => planGc(state, { idleDays: 1.5 }), code(INVALID));
});

// A host API that answers every request with a pull request in this state.
const api =
  (state: string, merged_at: string | null = null) =>
  () => ({ state, merged_at });

test('pullState: merged, closed, open, a branch key, and a failed lookup', () => {
  assert.equal(
    pullState({ repo: 'a/b', key: '1', api: api('closed', '2026-01-01T00:00:00Z') }).state,
    'merged'
  );
  assert.equal(pullState({ repo: 'a/b', key: '1', api: api('closed') }).state, 'closed');
  assert.equal(pullState({ repo: 'a/b', key: '1', api: api('open') }).state, 'open');
  assert.equal(pullState({ repo: 'a/b', key: 'feat/x', api: api('open') }).state, 'unknown');
  const failed = pullState({
    repo: 'a/b',
    key: '1',
    api: () => {
      throw new Error('gh api: HTTP 404');
    },
  });
  assert.deepEqual(failed, { state: 'unknown', reason: 'gh api: HTTP 404' });
});

/**
 * Runs the command line against a state root, without the developer's own actor.
 * @param state The state root.
 * @param cliArguments The command and its options.
 * @param options The actor, and whether to ask for text output.
 * @param options.actor The actor.
 * @param options.text Whether to ask for text output.
 * @returns The exit status, the parsed JSON output if any, and the raw output.
 */
function cli(
  state: string,
  cliArguments: string[],
  { actor, text = false }: { actor?: string; text?: boolean } = {}
) {
  const r = runCli([
    ...cliArguments,
    '--state',
    state,
    text ? '--text' : '--json',
    ...(actor ? ['--actor', actor] : []),
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON the CLI printed
  let json: any = null;
  try {
    json = JSON.parse(r.status === 0 ? r.stdout : r.stderr);
  } catch {
    // Text output, or no output: json stays null.
  }
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

test('the command line: a lease, workdirs, release, a dry run, and --apply with an actor', () => {
  const state = root();
  const K = ['--repo', 'acme/widgets', '--key', '7'];
  assert.equal(
    cli(state, ['review', 'workdir', ...K], { actor: AGENT }).json.error.code,
    INVALID,
    'the review must exist'
  );
  openReview(state, { repo: 'acme/widgets', key: '7' }).start({
    git: REPO.adapter,
    targetRef: 'main',
    head: 'feature',
    actor: AGENT,
  });

  assert.equal(cli(state, ['review', 'workdir', ...K]).status, 2, 'a lease needs an actor');
  const wd = cli(state, ['review', 'workdir', ...K, '--lease-hours', '2'], { actor: AGENT });
  assert.equal(wd.status, 0, wd.stderr);
  assert.equal(wd.json.created, true);
  writeFileSync(path.join(wd.json.path, 'out.json'), '{}');

  const list = cli(state, ['workdirs', '--offline', '--idle-days', '0']);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(
    list.json.items.map((item: { key: string; status: string; removable: boolean }) => [
      item.key,
      item.status,
      item.removable,
    ]),
    [['7', 'in-use', false]]
  );
  const text = cli(state, ['workdirs', '--offline', '--idle-days', '0'], { text: true });
  assert.match(
    text.stdout,
    /^1 work directory; gc may remove 0, 0 B\n {2}in-use +acme\/widgets 7 .* leased by agent:test until /
  );
  assert.equal(cli(state, ['gc', '--offline', '--idle-days', '0']).json.items[0].removable, false);

  assert.equal(
    cli(state, ['review', 'workdir', ...K, '--release'], { actor: AGENT }).status,
    2,
    '--release needs the lease'
  );
  const released = cli(
    state,
    ['review', 'workdir', ...K, '--release', '--lease', wd.json.lease.id],
    { actor: AGENT }
  );
  assert.deepEqual(released.json, { released: true, lease: wd.json.lease.id });

  const dry = cli(state, ['gc', '--offline', '--idle-days', '0']);
  assert.deepEqual(
    [dry.json.applied, dry.json.items[0].status, dry.json.items[0].removable],
    [false, 'idle', true]
  );
  assert.ok(existsSync(wd.json.path));

  assert.equal(cli(state, ['gc', '--offline', '--idle-days', '-1']).status, 2);
  const noActor = cli(state, ['gc', '--offline', '--idle-days', '0', '--apply']);
  assert.equal(noActor.status, 2);
  assert.match(noActor.stderr, /--actor is required/);

  const applied = cli(state, ['gc', '--offline', '--idle-days', '0', '--apply'], {
    actor: 'human:steve',
  });
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(
    [applied.json.applied, applied.json.actor, applied.json.items[0].removed],
    [true, 'human:steve', true]
  );
  assert.ok(!existsSync(wd.json.path));
  assert.ok(existsSync(reviewPaths(state, { repo: 'acme/widgets', key: '7' }).log));
});

test.skipIf(isRootUser)(
  'the command line: gc --apply prints every directory and exits 1 when one could not be removed',
  ({ onTestFinished }) => {
    const state = root();
    const directories = threeWithOneStuck(state);
    onTestFinished(directories.undo);
    for (const d of [directories.one, directories.two, directories.three])
      releaseWorkdir(state, d.ref, { lease: d.lease.id, actor: AGENT });

    const r = cli(state, ['gc', '--offline', '--idle-days', '0', '--apply'], {
      actor: 'human:steve',
    });
    assert.equal(r.status, 1, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(
      out.items.map((item: { key: string; status: string; removed: boolean }) => [
        item.key,
        item.status,
        item.removed,
      ]),
      [
        ['1', 'idle', true],
        ['2', 'failed', false],
        ['3', 'idle', true],
      ]
    );
    const error = JSON.parse(r.stderr).error;
    assert.equal(error.code, 'store/remove-failed');
    assert.deepEqual(
      error.reasons.map((x: { code: string; path: string }) => [x.code, x.path]),
      [['remove-failed', directories.two.path]]
    );
    assert.ok(!existsSync(directories.one.path));
    assert.ok(!existsSync(directories.three.path));

    // Text output lists the failure with the others.
    const again = cli(state, ['gc', '--offline', '--idle-days', '0', '--apply'], {
      actor: 'human:steve',
      text: true,
    });
    assert.equal(again.status, 1);
    assert.match(
      again.stdout,
      /^removed 0 work directories, 0 B; 1 failed\n {2}failed +acme\/widgets 2 .*may be partly removed/
    );
    assert.match(again.stderr, /could not be removed/);
  }
);
