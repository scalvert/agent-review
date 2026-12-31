// How the factory reads a new pull request description from the implementer's
// output, and when it edits the pull request, pushes or refuses.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  applyDescribeStep,
  applyPostPushDescription,
  describePullRequest,
  EDIT_FAILED_EXIT_CODE,
  readPullRequestDescription,
  runStep,
} from '../.sandcastle/descriptions.ts';

const PULL_REQUEST_URL = 'https://github.com/owner/repo/pull/110';

const agentOutput = (...lines: string[]) => [...lines, '<promise>COMPLETE</promise>'].join('\n');

const reviewPass = (message: string, commits = 0) => ({
  completionSignaled: true,
  commits,
  output: message,
  issue: 107,
  mayDescribe: true,
  mayCommitNothing: false,
});

/**
 * Applies a run's step the way `main.ts` does once its pull request is open.
 * @param step The step from `runStep`.
 * @returns Each edit made to the pull request's body.
 */
function applyToOpenPullRequest(step: ReturnType<typeof runStep>) {
  const edits: { url: string; body: string }[] = [];
  if (step.action !== 'refuse' && step.body !== undefined) {
    const problem = describePullRequest([{ url: PULL_REQUEST_URL }], step.body, (url, body) => {
      edits.push({ url, body });
    });
    assert.equal(problem, undefined);
  }
  return edits;
}

test('a description from a run with no commits replaces the open pull request body', () => {
  const step = runStep(
    reviewPass(
      agentOutput(
        'Both findings are about the description, so I changed no code.',
        '',
        '<pr-description>',
        'The failure ran on a branch cut before #54.',
        '',
        'Closes #107',
        '</pr-description>'
      )
    )
  );

  assert.equal(step.action, 'describe');
  assert.deepEqual(applyToOpenPullRequest(step), [
    {
      url: PULL_REQUEST_URL,
      body: 'The failure ran on a branch cut before #54.\n\nCloses #107',
    },
  ]);
});

test('a description that does not close the issue gets a closing line', () => {
  const step = runStep(
    reviewPass(
      agentOutput('<pr-description>', 'The flake came from rounding.', '</pr-description>')
    )
  );

  assert.deepEqual(applyToOpenPullRequest(step), [
    { url: PULL_REQUEST_URL, body: 'The flake came from rounding.\n\nCloses #107' },
  ]);
});

test('a description that closes another issue is refused on both describe and publish runs', () => {
  const output = agentOutput(
    '<pr-description>',
    'The flake came from rounding.',
    '',
    'Closes #107',
    'Fixes #1070',
    'Closes #200',
    '</pr-description>'
  );

  assert.deepEqual(runStep(reviewPass(output, 0)), {
    action: 'refuse',
    reason: 'description closes issue(s) other than #107: #200, #1070.',
  });
  assert.deepEqual(runStep(reviewPass(output, 1)), {
    action: 'refuse',
    reason: 'description closes issue(s) other than #107: #200, #1070.',
  });
});

test('a description-only run with uncommitted changes in the worktree is refused', () => {
  const step = runStep({
    ...reviewPass(
      agentOutput('<pr-description>', 'The flake came from rounding.', '</pr-description>')
    ),
    hasUncommittedChanges: true,
  });

  assert.deepEqual(step, {
    action: 'refuse',
    reason: '0 commit(s) with uncommitted changes left in the worktree.',
  });
});

test('a closing keyword other than the exact closing line still gets a closing line', () => {
  const inline = runStep(
    reviewPass(
      agentOutput('<pr-description>', 'The template prints `Closes #107`.', '</pr-description>')
    )
  );
  const fixes = runStep(
    reviewPass(agentOutput('<pr-description>', 'Fixes #107', '</pr-description>'))
  );

  assert.equal(
    inline.action === 'describe' && inline.body,
    'The template prints `Closes #107`.\n\nCloses #107'
  );
  assert.equal(fixes.action === 'describe' && fixes.body, 'Fixes #107\n\nCloses #107');
});

test('a description whose closing line differs only in case keeps its own line', () => {
  const step = runStep(
    reviewPass(
      agentOutput('<pr-description>', 'The cause.', '', 'closes #107', '</pr-description>')
    )
  );

  assert.equal(step.action === 'describe' && step.body, 'The cause.\n\ncloses #107');
});

test('a run with commits and a description publishes the branch and then sets the body', () => {
  const step = runStep(
    reviewPass(agentOutput('<pr-description>', 'Clamp the idle days.', '</pr-description>'), 2)
  );

  assert.equal(step.action, 'publish');
  assert.deepEqual(applyToOpenPullRequest(step), [
    { url: PULL_REQUEST_URL, body: 'Clamp the idle days.\n\nCloses #107' },
  ]);
});

test('a run with commits and no description publishes the branch and leaves the body', () => {
  const step = runStep(reviewPass(agentOutput('I fixed both findings.'), 1));

  assert.deepEqual(step, { action: 'publish', body: undefined });
  assert.deepEqual(applyToOpenPullRequest(step), []);
});

test('a run with no commits and no description is refused', () => {
  const step = runStep(reviewPass(agentOutput('The description needs a new cause line.')));

  assert.deepEqual(step, {
    action: 'refuse',
    reason: '0 commit(s) and no <pr-description> tag, completion signaled.',
  });
});

test('a run with no completion signal is refused even with a description', () => {
  const step = runStep({
    ...reviewPass('<pr-description>\nThe cause.\n</pr-description>'),
    completionSignaled: false,
  });

  assert.deepEqual(step, { action: 'refuse', reason: '0 commit(s), no completion signal.' });
});

test('a description on a run that may not describe, such as a rebase, is ignored', () => {
  const message = agentOutput('<pr-description>', 'Replayed onto main.', '</pr-description>');

  assert.deepEqual(runStep({ ...reviewPass(message), mayDescribe: false }), {
    action: 'refuse',
    reason: '0 commit(s), completion signaled.',
  });
  assert.deepEqual(runStep({ ...reviewPass(message, 1), mayDescribe: false }), {
    action: 'publish',
    body: undefined,
  });
});

test('a Dependabot run with no commits still publishes and keeps the body', () => {
  const step = runStep({
    ...reviewPass(agentOutput('<pr-description>', 'Bump eslint.', '</pr-description>')),
    mayDescribe: false,
    mayCommitNothing: true,
  });

  assert.deepEqual(step, { action: 'publish', body: undefined });
});

test('a description with no open pull request is not set, with a reason', () => {
  const edits: string[] = [];

  const problem = describePullRequest([], 'The cause.', (url) => {
    edits.push(url);
  });

  assert.match(problem ?? '', /no open pull request/);
  assert.deepEqual(edits, []);
});

test('the last tag in the output is the description, as Sandcastle reads a tag', () => {
  const output = [
    'Iteration 1: <pr-description>A draft.</pr-description>',
    'Iteration 3:',
    '<pr-description>',
    '  - Keeps its list.',
    '</pr-description>',
    '<promise>COMPLETE</promise>',
  ].join('\n');

  assert.equal(readPullRequestDescription(output), '- Keeps its list.');
});

test('an empty or unclosed tag gives no description', () => {
  assert.equal(readPullRequestDescription('<pr-description>\n  \n</pr-description>'), undefined);
  assert.equal(readPullRequestDescription('<pr-description>\nThe cause.'), undefined);
});

test('applyDescribeStep edits the open pull request and returns 0, or EDIT_FAILED_EXIT_CODE when edit throws', () => {
  const edits: { url: string; body: string }[] = [];
  const logs: string[] = [];
  const errors: string[] = [];

  const okCode = applyDescribeStep({
    body: 'New body.\n\nCloses #107',
    openPullRequests: () => [{ url: PULL_REQUEST_URL }],
    editBody: (url, body) => {
      edits.push({ url, body });
    },
    log: (message) => {
      logs.push(message);
    },
    error: (message) => {
      errors.push(message);
    },
  });

  assert.equal(okCode, 0);
  assert.deepEqual(edits, [{ url: PULL_REQUEST_URL, body: 'New body.\n\nCloses #107' }]);
  assert.equal(errors.length, 0);
  assert.match(logs[0] ?? '', /Replaced the description/);

  const failCode = applyDescribeStep({
    body: 'New body.\n\nCloses #107',
    openPullRequests: () => [{ url: PULL_REQUEST_URL }],
    editBody: () => {
      throw new Error('502 Bad Gateway');
    },
    log: () => {},
    error: (message) => {
      errors.push(message);
    },
  });

  assert.equal(failCode, EDIT_FAILED_EXIT_CODE);
  assert.match(errors[0] ?? '', /502 Bad Gateway/);
});

test('applyPostPushDescription edits the body after push and only warns when edit throws', () => {
  const edits: { url: string; body: string }[] = [];
  const logs: string[] = [];
  const errors: string[] = [];

  applyPostPushDescription({
    open: [{ url: PULL_REQUEST_URL }],
    body: 'Updated body.\n\nCloses #107',
    editBody: (url, body) => {
      edits.push({ url, body });
    },
    log: (message) => {
      logs.push(message);
    },
    error: (message) => {
      errors.push(message);
    },
  });

  assert.deepEqual(edits, [{ url: PULL_REQUEST_URL, body: 'Updated body.\n\nCloses #107' }]);
  assert.match(logs[0] ?? '', /Replaced the description/);
  assert.equal(errors.length, 0);

  applyPostPushDescription({
    open: [{ url: PULL_REQUEST_URL }],
    body: 'Updated body.\n\nCloses #107',
    editBody: () => {
      throw new Error('rate limited');
    },
    log: () => {},
    error: (message) => {
      errors.push(message);
    },
  });

  assert.match(errors[0] ?? '', /Warning: pushed to .*rate limited/);
});
