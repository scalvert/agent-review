// What the factory does when main moves while a pull request is in review:
// rebase it, hand a conflict to the implementer, and retry or label what the
// implementer cannot resolve. Fakes stand in for GitHub and the agents; the
// rebase runs real git in a temporary repository.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  conflictTask,
  landOnMain,
  MAX_BRANCH_UPDATES,
  rebaseOnto,
  type BranchUpdate,
  type LandingSteps,
  type Ready,
} from '../.sandcastle/conflicts.ts';
import { buildWithRecovery, type AttemptResult } from '../.sandcastle/recovery.ts';

const TABLE = [
  '| Command | What it does |',
  '| --- | --- |',
  '| `npm test` | Runs the tests. |',
  '',
].join('\n');

const FIRST_ROW = '| `npm run lint` | Lints the code. |';
const SECOND_ROW = '| `npm run typecheck` | Type-checks the code. |';

/**
 * A repository whose main and pull request branch each change the commands
 * table in `AGENTS.md` after a shared first commit.
 * @param branchRow The row the pull request adds after the last one, or undefined to change another file.
 * @returns The repository and its branches' heads.
 */
function divergedHistory(branchRow: string | undefined) {
  const directory = mkdtempSync(path.join(tmpdir(), 'factory-conflicts-'));
  const git = (...gitArguments: string[]) =>
    execFileSync('git', gitArguments, { cwd: directory, encoding: 'utf8' }).trim();
  const commit = (file: string, text: string, message: string) => {
    writeFileSync(path.join(directory, file), text);
    git('add', file);
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch', 'main');
  git('config', 'user.name', 'Factory Test');
  git('config', 'user.email', 'factory@example.com');
  git('config', 'commit.gpgsign', 'false');
  commit('AGENTS.md', TABLE, 'Add the commands table');
  git('checkout', '--quiet', '-b', 'issue-2');
  const branch =
    branchRow === undefined
      ? commit('README.md', 'Read me.\n', 'Add a readme')
      : commit('AGENTS.md', `${TABLE}${branchRow}\n`, 'Add a row from the second issue');
  git('checkout', '--quiet', 'main');
  const main = commit('AGENTS.md', `${TABLE}${FIRST_ROW}\n`, 'Add a row from the first issue');
  return { directory, git, main, branch };
}

test('a branch that is behind main but does not conflict is rebased onto main', () => {
  const repository = divergedHistory(undefined);

  const update = rebaseOnto(repository.directory, repository.branch, 'main');

  assert.equal(update.outcome, 'rebased');
  const head = (update as Extract<BranchUpdate, { outcome: 'rebased' }>).head;
  assert.equal(repository.git('merge-base', '--is-ancestor', repository.main, head), '');
  assert.match(repository.git('show', `${head}:AGENTS.md`), /npm run lint/);
  assert.equal(repository.git('show', `${head}:README.md`), 'Read me.');
});

test('a branch that already holds main needs no rebase', () => {
  const repository = divergedHistory(undefined);
  repository.git('checkout', '--quiet', 'issue-2');
  repository.git('rebase', '--quiet', 'main');

  assert.deepEqual(rebaseOnto(repository.directory, repository.git('rev-parse', 'HEAD'), 'main'), {
    outcome: 'current',
  });
});

test('a branch that edits the same table rows as main names the conflicting file and stays as it was', () => {
  const repository = divergedHistory(SECOND_ROW);

  const update = rebaseOnto(repository.directory, repository.branch, 'main');

  assert.deepEqual(update, { outcome: 'conflict', files: ['AGENTS.md'] });
  assert.equal(repository.git('rev-parse', 'issue-2'), repository.branch);
  assert.equal(
    readFileSync(path.join(repository.directory, 'AGENTS.md'), 'utf8'),
    `${TABLE}${FIRST_ROW}\n`
  );
  assert.equal(repository.git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

/**
 * Landing steps that play back the given branch updates and record every step.
 * @param updates What each rebase onto main finds, in order.
 * @param options What the other steps return.
 * @param options.checks Whether CI passes, for each wait in order.
 * @param options.merges What each merge returns, in order.
 * @param options.resolved Whether the implementer resolves a conflict.
 * @returns The steps and what they recorded.
 */
function landing(
  updates: BranchUpdate[],
  options: { checks?: boolean[]; merges?: AttemptResult[]; resolved?: boolean } = {}
) {
  const log: string[] = [];
  const checks = [...(options.checks ?? [])];
  const merges = [...(options.merges ?? [])];
  const ready: Ready = { outcome: 'ready' };
  const steps: LandingSteps = {
    update: () => {
      const update = updates.shift();
      if (!update) throw new Error('no branch update left to play back');
      log.push(`update:${update.outcome}`);
      return update;
    },
    checks: async () => {
      log.push('checks');
      return checks.shift() ?? true;
    },
    fixChecks: async () => {
      log.push('fix-checks');
      return ready;
    },
    resolve: async (files) => {
      log.push(`resolve:${files.join(',')}`);
      return options.resolved === false
        ? {
            resolved: false,
            summary: "The implementer's last message:\n\nBoth sides rename the same command.",
          }
        : { resolved: true };
    },
    review: async () => {
      log.push('review');
      return ready;
    },
    merge: () => {
      log.push('merge');
      return merges.shift() ?? { outcome: 'merged' };
    },
  };
  return { steps, log };
}

const rebased: BranchUpdate = { outcome: 'rebased', head: 'abc123' };
const current: BranchUpdate = { outcome: 'current' };
const conflict: BranchUpdate = { outcome: 'conflict', files: ['AGENTS.md'] };

test('a pull request on the current main merges without another review', async () => {
  const fake = landing([current]);

  assert.deepEqual(await landOnMain(68, fake.steps), { outcome: 'merged' });
  assert.deepEqual(fake.log, ['update:current', 'merge']);
});

test('a pull request that is behind main but does not conflict passes CI again and merges', async () => {
  const fake = landing([rebased, current]);

  assert.deepEqual(await landOnMain(68, fake.steps), { outcome: 'merged' });
  assert.deepEqual(fake.log, ['update:rebased', 'checks', 'update:current', 'merge']);
});

test('a rebased pull request that fails CI goes to the implementer before it merges', async () => {
  const fake = landing([rebased, current], { checks: [false] });

  assert.deepEqual(await landOnMain(68, fake.steps), { outcome: 'merged' });
  assert.deepEqual(fake.log, ['update:rebased', 'checks', 'fix-checks', 'update:current', 'merge']);
});

test('a conflict goes to the implementer and back through review before the merge', async () => {
  const fake = landing([conflict, current]);

  assert.deepEqual(await landOnMain(68, fake.steps), { outcome: 'merged' });
  assert.deepEqual(fake.log, [
    'update:conflict',
    'resolve:AGENTS.md',
    'review',
    'update:current',
    'merge',
  ]);
});

test('a merge that fails because main moved is retried once the branch is up to date', async () => {
  const fake = landing([current, conflict, current], {
    merges: [{ outcome: 'stopped', reason: 'merging #68 failed: not mergeable' }],
  });

  assert.deepEqual(await landOnMain(68, fake.steps), { outcome: 'merged' });
  assert.deepEqual(fake.log, [
    'update:current',
    'merge',
    'update:conflict',
    'resolve:AGENTS.md',
    'review',
    'update:current',
    'merge',
  ]);
});

test('a merge that fails on a branch already up to date stops with the merge failure', async () => {
  const failure: AttemptResult = {
    outcome: 'stopped',
    reason: 'merging #68 failed: the base branch policy forbids it',
  };
  const fake = landing([current, current], { merges: [failure] });

  assert.deepEqual(await landOnMain(68, fake.steps), failure);
  assert.deepEqual(fake.log, ['update:current', 'merge', 'update:current']);
});

test('a conflict the implementer cannot resolve comes back as conflicted, naming the files', async () => {
  const fake = landing([conflict], { resolved: false });

  const result = await landOnMain(68, fake.steps);

  assert.equal(result.outcome, 'conflicted');
  assert.deepEqual((result as Extract<AttemptResult, { outcome: 'conflicted' }>).files, [
    'AGENTS.md',
  ]);
  assert.match((result as { reason: string }).reason, /#68 conflicts with main in `AGENTS.md`/);
  assert.match((result as { summary: string }).summary, /Both sides rename the same command/);
  assert.deepEqual(fake.log, ['update:conflict', 'resolve:AGENTS.md']);
});

test('a branch that main keeps moving past stops for a person', async () => {
  const fake = landing(Array.from({ length: MAX_BRANCH_UPDATES + 1 }, () => rebased));

  const result = await landOnMain(68, fake.steps);

  assert.equal(result.outcome, 'stopped');
  assert.match((result as { reason: string }).reason, /main moved again/);
  assert.equal(fake.log.filter((step) => step === 'checks').length, MAX_BRANCH_UPDATES);
  assert.ok(!fake.log.includes('merge'));
});

test('the conflict task replays the pull request onto main and keeps both sides', () => {
  const task = conflictTask(68, 'abc123', ['AGENTS.md', 'docs/cli.md']);

  assert.match(task, /conflicts with main in `AGENTS.md` and `docs\/cli.md`/);
  assert.match(task, /git cherry-pick origin\/main\.\.abc123/);
  assert.match(task, /Keep the intent of both sides/);
  assert.doesNotMatch(task, /!`/);
});

const unresolved = (files: string[]): AttemptResult => ({
  outcome: 'conflicted',
  reason: `#68 conflicts with main in ${files.map((file) => `\`${file}\``).join(', ')}, and the implementer could not resolve the conflict.`,
  summary: "The implementer's last message:\n\nBoth sides rename the same command.",
  files,
});

/**
 * Recovery steps that play back the given attempts and record every step.
 * @param attempts What each attempt returns, in order.
 * @returns The steps and what they recorded.
 */
function recovery(attempts: AttemptResult[]) {
  const log: string[] = [];
  const labels: string[] = [];
  const previousAttempts: (string | undefined)[] = [];
  return {
    log,
    labels,
    previousAttempts,
    steps: {
      attempt: async (previousAttempt: string | undefined) => {
        log.push('attempt');
        previousAttempts.push(previousAttempt);
        const result = attempts.shift();
        if (!result) throw new Error('no attempt left to play back');
        return result;
      },
      discard: () => {
        log.push('discard');
      },
      split: async () => {
        log.push('split');
        return [101, 102];
      },
      needsHuman: (reason: string) => {
        log.push('needs-human');
        labels.push(reason);
      },
    },
  };
}

const issue = { number: 68, body: 'Add a row.\n\nDone when: the row is there.' };

test('an unresolvable conflict ends in one retry, then the label, with the conflicting files named', async () => {
  const fake = recovery([unresolved(['AGENTS.md']), unresolved(['AGENTS.md', 'docs/cli.md'])]);

  assert.deepEqual(await buildWithRecovery(issue, fake.steps), { outcome: 'needs-human' });
  assert.deepEqual(fake.log, ['attempt', 'discard', 'attempt', 'needs-human']);
  assert.match(fake.labels[0] ?? '', /conflicted with main in `AGENTS.md` and `docs\/cli.md`/);
  assert.match(fake.previousAttempts[1] ?? '', /Both sides rename the same command/);
});

test('a conflict that the retry from main gets past merges without a label', async () => {
  const fake = recovery([unresolved(['AGENTS.md']), { outcome: 'merged' }]);

  assert.deepEqual(await buildWithRecovery(issue, fake.steps), { outcome: 'merged' });
  assert.deepEqual(fake.labels, []);
});

test('an issue whose first attempt conflicted is labeled, not split, when the retry fails too', async () => {
  const fake = recovery([
    unresolved(['AGENTS.md']),
    { outcome: 'failed', reason: 'the tests did not pass.', summary: '' },
  ]);

  assert.deepEqual(await buildWithRecovery(issue, fake.steps), { outcome: 'needs-human' });
  assert.ok(!fake.log.includes('split'));
  assert.match(fake.labels[0] ?? '', /`AGENTS.md`.*the tests did not pass/);
});
