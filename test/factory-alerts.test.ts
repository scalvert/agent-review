// How the factory reports to the owner: the pinned status issue, the draft
// for a change that needs taste, the release alert, and the two channels every
// alert goes out on. Fake runners and trackers stand in for gh and osascript,
// and the outbox lives in a temporary directory.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CHANNELS,
  DELIVERED_ALERTS_KEPT,
  ensureStatusIssue,
  githubStatus,
  leaveForNextPass,
  macNotification,
  needsHumanAlert,
  passSummary,
  queueEmpty,
  releaseAlert,
  releaseReadiness,
  sendAlert,
  startPass,
  statusBody,
  STATUS_LABEL,
  STATUS_TITLE,
  userFacingChanges,
  type Alert,
  type Channel,
  type OutboxEntry,
  type StatusTracker,
} from '../.sandcastle/alerts.ts';
import { buildWithRecovery } from '../.sandcastle/recovery.ts';
import type { CommandResult } from '../.sandcastle/service.ts';
import {
  COMPLETE_SIGNAL,
  draftBody,
  draftStep,
  handoff,
  labeledQuestion,
  NEEDS_HUMAN,
  NEEDS_TASTE,
  parseQuestion,
  QUESTION_SIGNAL,
  questionIn,
  recordLabeled,
  triage,
  withoutQuestion,
  type RunEnd,
} from '../.sandcastle/taste.ts';

/**
 * A path for the outbox in a new temporary directory.
 * @returns The path, where no file exists yet.
 */
function outboxFile() {
  const directory = mkdtempSync(path.join(tmpdir(), 'factory-alerts-'));
  return path.join(directory, 'alerts.json');
}

/**
 * A runner that records each command and answers from a table.
 * @param answer Returns the result for a command line, or undefined for a quiet success.
 * @returns The runner and the command lines it saw.
 */
function fakeRunner(answer: (line: string[]) => Partial<CommandResult> | undefined = () => ({})) {
  const calls: string[][] = [];
  return {
    calls,
    runner: (command: string, commandArguments: string[]): CommandResult => {
      const line = [command, ...commandArguments];
      calls.push(line);
      return { status: 0, stdout: '', stderr: '', ...answer(line) };
    },
  };
}

/**
 * Channels that record what they sent and fail while told to.
 * @param failing The channels that fail.
 * @returns The channels and what each delivered.
 */
function recordingChannels(failing: Set<Channel> = new Set()) {
  const sent: Record<Channel, string[]> = { notification: [], comment: [] };
  const channels = Object.fromEntries(
    CHANNELS.map((channel) => [
      channel,
      (alert: Alert) => {
        if (failing.has(channel)) return false;
        sent[channel].push(alert.message);
        return true;
      },
    ])
  ) as Record<Channel, (alert: Alert) => boolean>;
  return { sent, channels };
}

test('after a pass, the status issue body holds every line of the pass summary', () => {
  const status = startPass(new Date('2026-12-29T10:00:00Z'));
  status.merged.push(12, 14);
  status.waiting.push('#15 waits on #16');
  status.needsTaste.push(17);
  status.needsHuman.push(18);
  status.release = 'the queue is empty, and main has 1 user-facing change since v0.4.0.';
  status.finished = '2026-12-29T10:20:00.000Z';

  const summary = passSummary(status);
  const body = statusBody(status);

  for (const line of summary) assert.ok(body.includes(`- ${line}`), `the body lacks: ${line}`);
  assert.deepEqual(summary, [
    'Pass: finished at 2026-12-29T10:20:00.000Z',
    'Running: nothing',
    'Merged: #12, #14',
    'Split: none',
    'Waiting: #15 waits on #16',
    "Open alerts: #17 needs the owner's taste (its draft pull request asks the question at its top); #18 needs a person (see its last comment); a release is ready: the queue is empty, and main has 1 user-facing change since v0.4.0.",
  ]);
});

test('the status issue shows the issue a pass is working on', () => {
  const status = startPass(new Date('2026-12-29T10:00:00Z'));
  status.running = '#12 Add a flag';

  assert.match(
    statusBody(status),
    /- Pass: started at 2026-12-29T10:00:00.000Z and is still running/
  );
  assert.match(statusBody(status), /- Running: #12 Add a flag/);
});

test('the status issue shows why a pass failed, and when', () => {
  const status = startPass(new Date('2026-12-29T10:00:00Z'));
  status.finished = '2026-12-29T10:01:00.000Z';
  status.error = 'gh: could not resolve host';

  assert.match(
    statusBody(status),
    /- Pass: failed at 2026-12-29T10:01:00.000Z: gh: could not resolve host/
  );
});

/**
 * The status issue already open, as the tracker finds it.
 */
type ExistingIssue = { number: number; pinned: boolean };

/**
 * A status tracker over a list of issues, which records what it opens and pins.
 * @param existing The status issue already open, if any.
 * @param isPinRefused Whether GitHub refuses to pin.
 * @returns The tracker and what it recorded.
 */
function statusTracker(existing?: ExistingIssue, isPinRefused = false) {
  const created: string[] = [];
  const pinned: number[] = [];
  const tracker: StatusTracker = {
    find: () => existing,
    create: (body) => {
      created.push(body);
      return 40;
    },
    pin: (issue) => {
      if (isPinRefused) return false;
      pinned.push(issue);
      return true;
    },
  };
  return { tracker, created, pinned };
}

test('the factory opens and pins the status issue when there is none', () => {
  const { tracker, created, pinned } = statusTracker();

  assert.equal(
    ensureStatusIssue(tracker, 'the body', () => {}),
    40
  );
  assert.deepEqual(created, ['the body']);
  assert.deepEqual(pinned, [40]);
});

test('an unpinned status issue is pinned again on the next pass, and a pinned one is left alone', () => {
  const unpinned = statusTracker({ number: 7, pinned: false });
  assert.equal(
    ensureStatusIssue(unpinned.tracker, 'the body', () => {}),
    7
  );
  assert.deepEqual(unpinned.created, []);
  assert.deepEqual(unpinned.pinned, [7]);

  const pinned = statusTracker({ number: 7, pinned: true });
  ensureStatusIssue(pinned.tracker, 'the body', () => {});
  assert.deepEqual(pinned.pinned, []);
});

test('a pin GitHub refuses is logged, and the status issue is still used', () => {
  const { tracker } = statusTracker({ number: 7, pinned: false }, true);
  const logged: string[] = [];

  assert.equal(
    ensureStatusIssue(tracker, 'the body', (message) => {
      logged.push(message);
    }),
    7
  );
  assert.match(logged.join('\n'), /Could not pin the status issue #7/);
});

test('the status issue is found by its label and title, with its pinned state', () => {
  const { runner, calls } = fakeRunner((line) =>
    line.includes('list')
      ? {
          stdout: JSON.stringify([
            { number: 3, title: 'Something else', isPinned: true },
            { number: 7, title: STATUS_TITLE, isPinned: false },
          ]),
        }
      : undefined
  );

  assert.deepEqual(githubStatus(runner, 'owner').tracker.find(), { number: 7, pinned: false });
  assert.ok(calls[0]?.includes(STATUS_LABEL));
});

const end = (overrides: Partial<RunEnd>): RunEnd => ({
  mode: 'issue',
  signal: COMPLETE_SIGNAL,
  question: undefined,
  commits: 1,
  pullRequestOpen: false,
  ...overrides,
});

test('work signaled complete goes on to a pull request', () => {
  assert.deepEqual(handoff(end({})), { action: 'pull request' });
  assert.deepEqual(handoff(end({ mode: 'pull-request', commits: 0 })), {
    action: 'pull request',
  });
  assert.equal(handoff(end({ commits: 0 })).action, 'refuse');
  assert.equal(handoff(end({ signal: undefined })).action, 'refuse');
});

test('a question with a committed proposal opens a draft', () => {
  assert.deepEqual(
    handoff(end({ signal: QUESTION_SIGNAL, question: 'Add a runtime dependency on yaml?' })),
    { action: 'draft', question: 'Add a runtime dependency on yaml?' }
  );
});

test('a question with no new commit turns the open pull request into a draft', () => {
  assert.deepEqual(
    handoff(
      end({ signal: QUESTION_SIGNAL, question: 'Which name?', commits: 0, pullRequestOpen: true })
    ),
    { action: 'draft', question: 'Which name?' }
  );
});

test('a question with nothing committed and no pull request open is refused', () => {
  const decision = handoff(
    end({ signal: QUESTION_SIGNAL, question: 'Which name?', commits: 0, pullRequestOpen: false })
  );

  assert.equal(decision.action, 'refuse');
  assert.match(
    (decision as { reason: string }).reason,
    /without committing a proposal, so the owner would have no draft to read/
  );
});

test('a question while fixing a conflict or a Dependabot update, or with no question written, is refused', () => {
  for (const mode of ['rebase', 'pull-request'] as const) {
    assert.equal(
      handoff(end({ mode, signal: QUESTION_SIGNAL, question: 'Why?' })).action,
      'refuse'
    );
  }
  assert.equal(handoff(end({ signal: QUESTION_SIGNAL, question: undefined })).action, 'refuse');
});

test('the question is the last one the implementer wrote', () => {
  assert.equal(
    parseQuestion(
      'Thinking about <question>a draft</question>.\nDone.\n<question>\n  Add a runtime dependency on yaml?\n</question>'
    ),
    'Add a runtime dependency on yaml?'
  );
  assert.equal(parseQuestion('No question here. <question>  </question>'), undefined);
});

test('a draft puts the question at the top, and the answer removes it again', () => {
  const body = 'Closes #12\n\nCommits:\n- abc123 Add the flag';
  const draft = draftBody(12, 'Should the flag be called --strict?', body);

  assert.ok(draft.indexOf('Should the flag be called --strict?') < draft.indexOf('Closes #12'));
  assert.match(draft, /labeled #12 `needs-taste`/);
  assert.equal(questionIn(draft), 'Should the flag be called --strict?');
  assert.equal(questionIn(body), undefined);
  assert.equal(withoutQuestion(draft), body);

  const asked = draftBody(12, 'Or --exact?', draft);
  assert.ok(!asked.includes('--strict?'));
  assert.equal(withoutQuestion(asked), body);
});

/**
 * An open issue by the owner.
 * @param number Its number.
 * @param labels Its labels' names.
 * @param body Its body.
 * @returns The issue as the queue reads it.
 */
function issue(number: number, labels: string[] = [], body = '') {
  return { number, body, author: { login: 'owner' }, labels: labels.map((name) => ({ name })) };
}

/**
 * A manifest that publishes `dist`, `schema` and the README.
 * @param fields The fields to add or override.
 * @returns The manifest's text.
 */
function manifest(fields: Record<string, unknown>) {
  return JSON.stringify({ name: 'ptal', files: ['dist', 'schema', 'README.md'], ...fields });
}

test('the next issue in the queue is built while a draft waits for the owner', () => {
  const context = { owner: 'owner', open: new Set([12, 13, 14, 15, 16]) };

  const steps = [
    issue(12, [NEEDS_TASTE]),
    issue(13),
    issue(14, [NEEDS_HUMAN]),
    issue(15, [STATUS_LABEL]),
    issue(16, [], 'Depends on #12'),
  ].map((queued) => triage(queued, context));

  assert.deepEqual(steps, [
    { step: 'needs-taste' },
    { step: 'build' },
    { step: 'needs-human' },
    { step: 'skip' },
    { step: 'waits', on: [12] },
  ]);
  assert.deepEqual(triage({ ...issue(17), author: { login: 'someone' } }, context), {
    step: 'skip',
  });
});

test('a draft counts as answered only after the factory labeled its issue for that question', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'factory-taste-'));
  const file = path.join(directory, 'taste.json');
  const draft = {
    isDraft: true,
    body: draftBody(12, 'Should the flag be called --strict?', 'Closes #12'),
  };

  // A pass that stopped after main.ts opened the draft never labeled #12.
  assert.deepEqual(draftStep(draft, labeledQuestion(file, 12)), {
    step: 'ask',
    question: 'Should the flag be called --strict?',
  });

  recordLabeled(file, 12, 'Should the flag be called --strict?');
  assert.deepEqual(draftStep(draft, labeledQuestion(file, 12)), { step: 'answered' });

  const asked = { isDraft: true, body: draftBody(12, 'Or --exact?', draft.body) };
  assert.deepEqual(draftStep(asked, labeledQuestion(file, 12)), {
    step: 'ask',
    question: 'Or --exact?',
  });

  recordLabeled(file, 12, undefined);
  assert.equal(labeledQuestion(file, 12), undefined);
  assert.deepEqual(draftStep({ isDraft: false, body: 'Closes #12' }, undefined), {
    step: 'review',
  });
});

test('a question for the owner ends the build without a retry or a split', async () => {
  const log: string[] = [];
  const outcome = await buildWithRecovery(
    { number: 12, body: '' },
    {
      attempt: async () => {
        log.push('attempt');
        return { outcome: 'needs-taste', question: 'Which name?' };
      },
      discard: () => {
        log.push('discard');
      },
      split: async () => {
        log.push('split');
        return [];
      },
      needsHuman: () => {
        log.push('needs-human');
      },
    }
  );

  assert.deepEqual(outcome, { outcome: 'needs-taste', question: 'Which name?' });
  assert.deepEqual(log, ['attempt']);
});

test('a milestone with every issue closed makes a release ready', () => {
  assert.equal(
    releaseReadiness({
      milestones: [
        { title: 'v0.5', openIssues: 0, closedIssues: 4 },
        { title: 'v0.6', openIssues: 2, closedIssues: 0 },
      ],
      queueEmpty: false,
      userFacing: [],
    }),
    'every issue in the milestone "v0.5" is closed.'
  );
});

test('with no milestone open, an empty queue and user-facing changes make a release ready', () => {
  const ready = {
    milestones: [],
    queueEmpty: true,
    userFacing: ['src/cli/run.ts'],
    lastTag: 'v0.4.0',
  };

  assert.equal(
    releaseReadiness(ready),
    'the queue is empty, and main has 1 user-facing change since v0.4.0.'
  );
  assert.equal(releaseReadiness({ ...ready, queueEmpty: false }), undefined);
  assert.equal(releaseReadiness({ ...ready, userFacing: [] }), undefined);
  assert.equal(
    releaseReadiness({
      ...ready,
      milestones: [{ title: 'v0.5', openIssues: 1, closedIssues: 1 }],
    }),
    undefined
  );
});

test('a flake filed too late in a pass keeps the queue from counting as empty', () => {
  const status = startPass(new Date('2026-12-29T10:00:00Z'));
  status.needsTaste.push(12);
  status.needsHuman.push(13);
  assert.equal(queueEmpty(status), true);

  leaveForNextPass(status, [40]);

  assert.equal(queueEmpty(status), false);
  assert.deepEqual(status.waiting, ['#40 waits for the next pass']);
  assert.equal(
    releaseReadiness({
      milestones: [],
      queueEmpty: queueEmpty(status),
      userFacing: ['src/cli/run.ts'],
      lastTag: 'v0.4.0',
    }),
    undefined
  );
});

test('an issue labeled needs-human alerts the owner, and a Dependabot pull request does not', () => {
  const raised = new Date('2026-12-29T10:00:00Z');

  assert.match(needsHumanAlert(12, 'issue', raised)?.message ?? '', /#12 needs a person/);
  assert.equal(needsHumanAlert(30, 'pull request', raised), undefined);
});

test('user-facing changes are the source, the published files and the manifest fields users get', () => {
  assert.deepEqual(
    userFacingChanges(
      [
        'src/index.ts',
        'schema/policy.json',
        'README.md',
        'test/a.test.ts',
        'docs/guide.md',
        '.sandcastle/factory.ts',
      ],
      { before: manifest({}), after: manifest({}) }
    ),
    ['src/index.ts', 'schema/policy.json', 'README.md']
  );
  assert.deepEqual(
    userFacingChanges(['package.json'], {
      before: manifest({ bin: { ptal: 'dist/cli/main.js' } }),
      after: manifest({ bin: { ptal: 'dist/cli/main.js', review: 'dist/cli/main.js' } }),
    }),
    ['package.json']
  );
  assert.deepEqual(
    userFacingChanges(['package.json'], {
      before: manifest({ scripts: { test: 'vitest' }, devDependencies: { vitest: '^4.0.0' } }),
      after: manifest({ scripts: { test: 'vitest run' }, devDependencies: { vitest: '^5.0.0' } }),
    }),
    []
  );
});

test('the release alert fires once for a given main commit, not on every pass', () => {
  const file = outboxFile();
  const { sent, channels } = recordingChannels();
  const reason = 'the queue is empty, and main has 1 user-facing change since v0.4.0.';

  assert.equal(sendAlert(file, releaseAlert('aaaa1111', reason), channels), true);
  assert.equal(sendAlert(file, releaseAlert('aaaa1111', reason), channels), false);
  assert.equal(sendAlert(file, releaseAlert('aaaa1111', reason), channels), false);
  assert.equal(sent.notification.length, 1);
  assert.equal(sent.comment.length, 1);

  sendAlert(file, releaseAlert('bbbb2222', reason), channels);
  assert.equal(sent.notification.length, 2);
  assert.match(sent.notification[1] ?? '', /A release is ready at bbbb222/);
});

test('the release alert stays sent for its commit after more alerts than the outbox keeps', () => {
  const file = outboxFile();
  const { sent, channels } = recordingChannels();
  const reason = 'the queue is empty, and main has 1 user-facing change since v0.4.0.';

  sendAlert(file, releaseAlert('aaaa1111', reason), channels);
  for (let index = 0; index <= DELIVERED_ALERTS_KEPT; index++) {
    sendAlert(file, { key: `taste #${index}`, message: `#${index} needs your taste.` }, channels);
  }

  assert.equal(sendAlert(file, releaseAlert('aaaa1111', reason), channels), false);
  assert.equal(sent.notification.filter((message) => message.startsWith('A release')).length, 1);
});

test('an alert goes out as a macOS notification and a status issue comment that mentions the owner', () => {
  const { runner, calls } = fakeRunner((line) =>
    line.includes('list')
      ? { stdout: JSON.stringify([{ number: 7, title: STATUS_TITLE, isPinned: true }]) }
      : undefined
  );

  sendAlert(
    outboxFile(),
    { key: 'taste #12', message: '#12 needs your taste.' },
    {
      notification: macNotification(runner, 'ptal factory'),
      comment: githubStatus(runner, 'the-owner').comment,
    }
  );

  const notifications = calls.filter((line) => line[0] === 'osascript');
  const comments = calls.filter((line) => line[0] === 'gh' && line.includes('comment'));
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0]?.includes('#12 needs your taste.'));
  assert.ok(notifications[0]?.includes('ptal factory'));
  assert.deepEqual(comments, [
    ['gh', 'issue', 'comment', '7', '--body', '@the-owner #12 needs your taste.'],
  ]);
});

test('a pass with no alert sends no notification and no comment', () => {
  const file = outboxFile();
  const { sent, channels } = recordingChannels();

  assert.equal(sendAlert(file, undefined, channels), false);
  assert.deepEqual(sent, { notification: [], comment: [] });
  assert.ok(!existsSync(file));

  sendAlert(file, { key: 'release aaaa1111', message: 'A release is ready.' }, channels);
  sendAlert(file, undefined, channels);
  assert.deepEqual(sent, {
    notification: ['A release is ready.'],
    comment: ['A release is ready.'],
  });
});

test('a channel that fails is retried on the next pass without repeating the one that delivered', () => {
  const file = outboxFile();
  const failing = recordingChannels(new Set(['notification']));
  const { runner } = fakeRunner(() => ({ status: 1, stderr: 'osascript: not allowed' }));

  sendAlert(
    file,
    { key: 'release aaaa1111', message: 'A release is ready.' },
    { ...failing.channels, notification: macNotification(runner, 'ptal factory') }
  );
  assert.deepEqual(failing.sent.comment, ['A release is ready.']);
  const saved = JSON.parse(readFileSync(file, 'utf8')) as OutboxEntry[];
  assert.deepEqual(saved[0]?.delivered, ['comment']);

  const working = recordingChannels();
  sendAlert(file, undefined, working.channels);
  assert.deepEqual(working.sent, { notification: ['A release is ready.'], comment: [] });
});

test('a channel that throws counts as failed and does not stop the other', () => {
  const file = outboxFile();
  const { sent, channels } = recordingChannels();

  sendAlert(
    file,
    { key: 'needs-human #12', message: '#12 needs a person.' },
    {
      ...channels,
      notification: () => {
        throw new Error('no osascript');
      },
    }
  );
  assert.deepEqual(sent.comment, ['#12 needs a person.']);
  sendAlert(file, undefined, channels);
  assert.deepEqual(sent, {
    notification: ['#12 needs a person.'],
    comment: ['#12 needs a person.'],
  });
});
