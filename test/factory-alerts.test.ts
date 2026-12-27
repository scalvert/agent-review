// How the factory reports to the owner: the status issue it rewrites after
// every pass, and the alerts it sends only for taste, a release or a broken
// factory. Fakes stand in for GitHub and the macOS notification.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  draftBody,
  draftsQuestion,
  githubStatusBoard,
  needsHumanAlert,
  outcomeAlert,
  pendingQuestion,
  publishStatus,
  releaseAlert,
  sendAlert,
  STATUS_LABEL,
  STATUS_TITLE,
  statusBody,
  TASTE_COMMENT,
  tasteAnswer,
  tasteQuestion,
  waitingOnOwner,
  withoutQuestion,
  type AlertOutcome,
  type PassSummary,
  type ReleaseState,
  type StatusBoard,
} from '../.sandcastle/alerts.ts';

/**
 * A status board and notification that record what they are asked to do.
 * @param existing The status issue already open, if any.
 * @returns The fakes and what they recorded.
 */
function recorder(existing?: number) {
  const created: { title: string; body: string }[] = [];
  const bodies: { issue: number; body: string }[] = [];
  const comments: { issue: number; body: string }[] = [];
  const notifications: string[] = [];
  let open = existing;
  const board: StatusBoard = {
    find: () => open,
    create: (title, body) => {
      created.push({ title, body });
      open = 40;
      return open;
    },
    edit: (issue, body) => {
      bodies.push({ issue, body });
    },
    comment: (issue, body) => {
      comments.push({ issue, body });
    },
  };
  const notify = (message: string) => {
    notifications.push(message);
  };
  return { board, notify, created, bodies, comments, notifications };
}

const pass: PassSummary = {
  time: '2026-12-26T10:00:00.000Z',
  running: undefined,
  merged: [70, 71],
  split: ['#68 into #81, #82'],
  waiting: ['#73 waits on #72'],
  openAlerts: [waitingOnOwner(74, 'needs-taste'), waitingOnOwner(75, 'needs-human')],
};

test('after a pass the status issue body matches the pass summary', () => {
  const fake = recorder(12);

  const issue = publishStatus(pass, fake.board);

  assert.equal(issue, 12);
  assert.deepEqual(fake.bodies, [{ issue: 12, body: statusBody(pass) }]);
  const body = fake.bodies[0]?.body ?? '';
  assert.match(body, /Last pass finished at 2026-12-26T10:00:00.000Z/);
  assert.match(body, /## Running\n\nNothing/);
  assert.match(body, /## Merged\n\n- #70\n- #71/);
  assert.match(body, /## Split\n\n- #68 into #81, #82/);
  assert.match(body, /## Waiting\n\n- #73 waits on #72/);
  assert.match(body, /## Open alerts\n\n- #74 needs your decision[^\n]*\n- #75 needs a person/);
});

test('the status issue shows the issue a pass is running', () => {
  const body = statusBody({ ...pass, running: '#76 Add a flag', merged: [] });

  assert.match(body, /## Running\n\n#76 Add a flag/);
  assert.match(body, /## Merged\n\nNone\./);
});

test('the first pass files the status issue, and later passes rewrite it', () => {
  const fake = recorder();

  publishStatus(pass, fake.board);
  publishStatus(pass, fake.board);

  assert.deepEqual(
    fake.created.map((issue) => issue.title),
    [STATUS_TITLE]
  );
  assert.deepEqual(
    fake.bodies.map((edit) => edit.issue),
    [40, 40]
  );
});

test('the status issue is filed with its label and pinned', () => {
  const calls: string[][] = [];
  const board = githubStatusBoard(
    (ghArguments) => {
      calls.push(ghArguments);
      return ghArguments[1] === 'create' ? 'https://github.com/o/r/issues/40' : '';
    },
    () => {}
  );

  assert.equal(board.find(), undefined);
  assert.equal(board.create(STATUS_TITLE, 'body'), 40);
  assert.ok(calls.some((call) => call.join(' ').startsWith(`label create ${STATUS_LABEL}`)));
  assert.ok(calls.some((call) => call[1] === 'create' && call.includes(STATUS_LABEL)));
  assert.deepEqual(calls.at(-1), ['issue', 'pin', '40']);
});

test('a status issue GitHub cannot pin is still filed, with a warning', () => {
  const warnings: string[] = [];
  const board = githubStatusBoard(
    (ghArguments) => {
      if (ghArguments[1] === 'pin') throw new Error('at most 3 pinned issues');
      return ghArguments[1] === 'create' ? 'https://github.com/o/r/issues/40' : '';
    },
    (message) => {
      warnings.push(message);
    }
  );

  assert.equal(board.create(STATUS_TITLE, 'body'), 40);
  assert.match(warnings[0] ?? '', /Could not pin the status issue #40: at most 3 pinned issues/);
});

test('an alert is a macOS notification and a status-issue comment that mentions the owner', () => {
  const fake = recorder(12);

  sendAlert(needsHumanAlert(75, 'the review could not run.'), {
    owner: 'the-owner',
    board: fake.board,
    notify: fake.notify,
  });

  assert.deepEqual(fake.notifications, ['#75 needs a person: the review could not run.']);
  assert.deepEqual(fake.comments, [
    { issue: 12, body: '@the-owner #75 needs a person: the review could not run.' },
  ]);
});

test('a pass with only routine outcomes sends no notification and no comment', () => {
  const fake = recorder(12);
  const outcomes: AlertOutcome[] = [
    { outcome: 'merged' },
    { outcome: 'split' },
    { outcome: 'waiting' },
  ];

  for (const [index, result] of outcomes.entries()) {
    const message = outcomeAlert(70 + index, result);
    if (message) sendAlert(message, { owner: 'the-owner', board: fake.board, notify: fake.notify });
  }

  assert.deepEqual(fake.notifications, []);
  assert.deepEqual(fake.comments, []);
});

test('a change that needs taste alerts with its question and its draft pull request', () => {
  const message = outcomeAlert(74, {
    outcome: 'needs-taste',
    question: 'May the core depend on yaml?',
    pullRequest: 90,
  });

  assert.match(message ?? '', /^#74 needs your decision/);
  assert.match(message ?? '', /draft pull request #90: May the core depend on yaml\?/);
  assert.match(message ?? '', /needs-taste/);
});

test('the implementer question comes from its last question tag', () => {
  const message =
    'I stopped.\n<question>First draft?</question>\nOn reflection:\n<question>\nMay the core depend on yaml?\n</question>\n<promise>TASTE</promise>';

  assert.equal(tasteQuestion(message), 'May the core depend on yaml?');
  assert.match(tasteQuestion('No tag here.'), /without stating the question/);
});

test('a draft pull request puts the question at the top, replacing an earlier one', () => {
  const first = draftBody('May the core depend on yaml?', 'Closes #74');
  const second = draftBody('Should the option be named --format?', first);

  assert.match(
    first,
    /^\*\*This change needs the owner's decision\.\*\* May the core depend on yaml\?\n\n---\n\nCloses #74$/
  );
  assert.equal(second, draftBody('Should the option be named --format?', 'Closes #74'));
});

test('a question asked without new commits still goes on the open pull request', () => {
  assert.equal(draftsQuestion(0, true), true);
  assert.equal(draftsQuestion(2, true), true);
  assert.equal(draftsQuestion(2, false), true);
});

test('a question asked with no commits and no pull request goes on the issue instead', () => {
  assert.equal(draftsQuestion(0, false), false);
});

const queueDone: ReleaseState = {
  milestones: [],
  queueEmpty: true,
  lastTag: 'v0.4.0',
  changedSinceTag: ['src/cli/run.ts', '.sandcastle/factory.ts'],
  mainCommit: 'aaa111',
};

test('a release alert fires once for a given main commit, not on every pass', () => {
  const first = releaseAlert(queueDone, undefined);
  const again = releaseAlert(queueDone, 'aaa111');
  const newMain = releaseAlert({ ...queueDone, mainCommit: 'bbb222' }, 'aaa111');

  assert.equal(first.send, true);
  assert.match(
    first.ready ?? '',
    /queue is empty, and main changed 1 user-facing file since v0\.4\.0/
  );
  assert.equal(again.send, false);
  assert.equal(again.ready, first.ready, 'the status issue still lists the ready release');
  assert.equal(newMain.send, true);
});

test('a milestone whose issues are all closed makes a release ready', () => {
  const decision = releaseAlert(
    {
      ...queueDone,
      queueEmpty: false,
      milestones: [
        { title: '0.5', openIssues: 2, closedIssues: 3 },
        { title: '0.6', openIssues: 0, closedIssues: 4 },
      ],
    },
    undefined
  );

  assert.deepEqual(decision, {
    ready: 'A release is ready: every issue in the milestone "0.6" is closed.',
    send: true,
  });
});

test('no release is ready while the queue has work or main changed nothing users get', () => {
  const cases: ReleaseState[] = [
    { ...queueDone, queueEmpty: false },
    { ...queueDone, changedSinceTag: ['.sandcastle/factory.ts', 'test/cli.test.ts', 'docs/x.md'] },
    { ...queueDone, milestones: [{ title: '0.5', openIssues: 1, closedIssues: 3 }] },
    { ...queueDone, milestones: [{ title: '0.5', openIssues: 0, closedIssues: 0 }] },
  ];

  for (const state of cases) {
    assert.deepEqual(releaseAlert(state, undefined), { ready: undefined, send: false });
  }
});

const answeredDraft = draftBody('May the core depend on yaml?', 'Closes #74');

test("the owner's answer on the draft reaches the implementer, and only the owner's replies count", () => {
  const answer = tasteAnswer({
    owner: 'the-owner',
    askedAt: '2026-12-26T10:00:00Z',
    pullRequestBody: answeredDraft,
    replies: [
      {
        author: 'the-owner',
        body: 'Verdict: approved.',
        createdAt: '2026-12-26T09:00:00Z',
        where: 'pull request #90',
      },
      {
        author: 'someone-else',
        body: 'Add yaml!',
        createdAt: '2026-12-26T10:05:00Z',
        where: 'pull request #90',
      },
      {
        author: 'the-owner',
        body: 'No, read JSON only.',
        createdAt: '2026-12-26T10:10:00Z',
        where: 'pull request #90',
      },
    ],
  });

  assert.equal(answer?.question, 'May the core depend on yaml?');
  assert.match(answer?.feedback ?? '', /You asked the owner: May the core depend on yaml\?/);
  assert.match(
    answer?.feedback ?? '',
    /On pull request #90, at 2026-12-26T10:10:00Z:\n\nNo, read JSON only\./
  );
  assert.doesNotMatch(answer?.feedback ?? '', /Add yaml|Verdict/);
});

test('a label taken off without a reply accepts the change as proposed', () => {
  const answer = tasteAnswer({
    owner: 'the-owner',
    askedAt: '2026-12-26T10:00:00Z',
    pullRequestBody: answeredDraft,
    replies: [],
  });

  assert.match(
    answer?.feedback ?? '',
    /without a written reply, which accepts the change as proposed/
  );
});

test("the owner's answer on the issue reaches the implementer when no draft opened", () => {
  const answer = tasteAnswer({
    owner: 'the-owner',
    askedAt: '2026-12-26T10:00:00Z',
    pullRequestBody: undefined,
    replies: [
      {
        author: 'the-owner',
        body: `${TASTE_COMMENT} Should the option be named --format?`,
        createdAt: '2026-12-26T10:00:01Z',
        where: 'issue #74',
      },
      {
        author: 'the-owner',
        body: 'Name it --output.',
        createdAt: '2026-12-26T11:00:00Z',
        where: 'issue #74',
      },
    ],
  });

  assert.equal(answer?.question, 'Should the option be named --format?');
  assert.match(
    answer?.feedback ?? '',
    /The owner's answer:\n\nOn issue #74, at 2026-12-26T11:00:00Z:\n\nName it --output\.$/
  );
});

test('no answer is given when no question waits on the owner', () => {
  const replies = [
    {
      author: 'the-owner',
      body: `${TASTE_COMMENT} Old question?`,
      createdAt: '2026-12-26T10:00:01Z',
      where: 'issue #74',
    },
  ];

  assert.equal(
    tasteAnswer({ owner: 'the-owner', askedAt: undefined, pullRequestBody: undefined, replies }),
    undefined
  );
  assert.equal(
    tasteAnswer({
      owner: 'the-owner',
      askedAt: '2026-12-26T10:00:00Z',
      pullRequestBody: 'Closes #74',
      replies,
    }),
    undefined,
    'a pull request without the question already has the answer applied'
  );
});

test('an answered pull request loses its question, including the failed checks note', () => {
  const body = draftBody(
    "May the core depend on yaml?\n\nThe repository's checks failed.",
    'Closes #74'
  );

  assert.equal(
    pendingQuestion(body),
    "May the core depend on yaml?\n\nThe repository's checks failed."
  );
  assert.equal(withoutQuestion(body), 'Closes #74');
  assert.equal(pendingQuestion('Closes #74'), undefined);
  assert.equal(withoutQuestion('Closes #74'), 'Closes #74');
});
