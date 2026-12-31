// What the factory does with a check that fails and then passes on a rerun of
// the same commit. A fake issue tracker stands in for GitHub.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { waitForChecks, type RollupEntry } from '../.sandcastle/checks.ts';
import {
  failingTests,
  fileFlake,
  FLAKE_LABEL,
  flakeIssue,
  queueOrder,
  type FlakeIssue,
} from '../.sandcastle/flakes.ts';

const ESC = '\u{1B}';

// FAIL lines as Vitest 5 prints them in CI: coloured, because GitHub Actions
// sets CI, and ending with the test's file and, after a retry, the attempt.
const LOG = [
  'test (22)\tRun tests\t2026-12-26T10:00:01Z  ✓ test/policy.test.ts (12 tests) 40ms',
  `test (22)\tRun tests\t2026-12-26T10:00:02Z ${ESC}[41m${ESC}[1m FAIL ${ESC}[22m${ESC}[49m test/store.test.ts > the store keeps events in order${ESC}[2m [ test/store.test.ts ]${ESC}[22m`,
  'test (22)\tRun tests\t2026-12-26T10:00:02Z AssertionError: expected 2 to equal 1',
  `test (22)\tRun tests\t2026-12-26T10:00:03Z ${ESC}[41m${ESC}[1m FAIL ${ESC}[22m${ESC}[49m test/store.test.ts > the store keeps events in order${ESC}[2m (2 times in 1st retry)${ESC}[22m${ESC}[2m [ test/store.test.ts ]${ESC}[22m`,
  'test (22)\tRun tests\t2026-12-26T10:00:03Z Process completed with exit code 1.',
].join('\n');

const run = (conclusion: string, completedAt: string): RollupEntry => ({
  name: 'test (22)',
  status: 'COMPLETED',
  conclusion,
  completedAt,
});

/**
 * An issue tracker that keeps the issues it files and the comments it posts.
 * @param open The flake issues already open.
 * @returns The tracker and what it recorded.
 */
function tracker(open: { number: number; title: string }[] = []) {
  const filed: FlakeIssue[] = [];
  const comments: { issue: number; body: string }[] = [];
  return {
    filed,
    comments,
    tracker: {
      openFlakes: () => open,
      create: (issue: FlakeIssue) => {
        filed.push(issue);
        return 90 + filed.length;
      },
      comment: (issue: number, body: string) => {
        comments.push({ issue, body });
      },
    },
  };
}

test('a test that fails once and passes once produces one flake issue and a merge', async () => {
  const reads = [
    [run('FAILURE', '2026-12-26T10:00:03Z')],
    [{ name: 'test (22)', status: 'IN_PROGRESS' }],
    [run('SUCCESS', '2026-12-26T10:05:00Z')],
  ];
  let events = 0;
  let failedLog = '';
  const outcome = await waitForChecks({
    read: () => reads[Math.min(events, reads.length - 1)] ?? [],
    rerunFailed: () => {
      failedLog = LOG;
    },
    nextEvent: async () => {
      events++;
    },
  });
  assert.equal(outcome.passed, true, 'the pull request may merge');

  const fake = tracker();
  const result = fileFlake(
    { checks: outcome.flakyChecks, log: failedLog, commit: 'abc1234def', pullRequest: 70 },
    fake.tracker
  );
  assert.deepEqual(result, { number: 91, filed: true });
  assert.equal(fake.filed.length, 1);
  const [issue] = fake.filed;
  assert.equal(issue?.title, 'Flaky test: test/store.test.ts > the store keeps events in order');
  assert.match(issue?.body ?? '', /test \(22\) failed on commit abc1234def of #70 and passed/);
  assert.match(
    issue?.body ?? '',
    /Failing tests:\n\n- `test\/store\.test\.ts > the store keeps events in order`\n\n/
  );
  assert.match(issue?.body ?? '', /AssertionError: expected 2 to equal 1/);
});

test('checks that pass on the first run report no flake', async () => {
  const outcome = await waitForChecks({
    read: () => [run('SUCCESS', '2026-12-26T10:00:00Z')],
    rerunFailed: () => assert.fail('nothing failed'),
    nextEvent: async () => {},
  });
  assert.deepEqual(outcome.flakyChecks, []);
});

test('a flake that an open issue already names becomes a comment on that issue', () => {
  const title = flakeIssue({ checks: ['test (22)'], log: LOG, commit: 'a', pullRequest: 1 }).title;
  const fake = tracker([{ number: 80, title }]);
  const result = fileFlake(
    { checks: ['test (22)'], log: LOG, commit: 'def5678', pullRequest: 71 },
    fake.tracker
  );
  assert.deepEqual(result, { number: 80, filed: false });
  assert.deepEqual(fake.filed, []);
  assert.equal(fake.comments.length, 1);
  assert.match(fake.comments[0]?.body ?? '', /def5678 of #71/);
});

test('failing tests are read from the Vitest FAIL lines, once each', () => {
  assert.deepEqual(failingTests(LOG), ['test/store.test.ts > the store keeps events in order']);
});

test('a test whose name ends in parentheses keeps them in the flake title', () => {
  const log = ' FAIL  test/a.test.ts > reads the policy (json) [ test/a.test.ts ]';
  assert.deepEqual(failingTests(log), ['test/a.test.ts > reads the policy (json)']);
});

test('a flake issue is named for the check when the log names no test', () => {
  const issue = flakeIssue({
    checks: ['lint', 'build'],
    log: 'Error: network unreachable',
    commit: 'abc',
    pullRequest: 5,
  });
  assert.equal(issue.title, 'Flaky test: lint and 1 more');
  assert.match(issue.body, /The log names no failing test/);
});

test('a flake issue holds no shell expression for the implementer to refuse', () => {
  const issue = flakeIssue({
    checks: ['test'],
    log: `  FAIL  test/a.test.ts > prints !\`date\`\n${ESC}[31mred${ESC}[39m`,
    commit: 'abc',
    pullRequest: 5,
  });
  assert.ok(!issue.title.includes('!`'));
  assert.ok(!issue.body.includes('!`'));
  assert.ok(!issue.body.includes(`${ESC}[`));
});

test('a pass with an older feature issue and a newer flake issue implements the flake first', () => {
  const olderFeature = { number: 40, labels: [{ name: 'factory' }] };
  const newerFeature = { number: 41, labels: [] };
  const flake = { number: 95, labels: [{ name: FLAKE_LABEL }] };
  assert.deepEqual(
    queueOrder([newerFeature, flake, olderFeature]).map((issue) => issue.number),
    [95, 40, 41]
  );
});
