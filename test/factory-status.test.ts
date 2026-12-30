// The "Factory status" issue and the factory's alerts. A fake GitHub stands
// in for `gh`, and a fake notifier for `osascript`.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  alertComment,
  alertsToSend,
  passSummary,
  reportPass,
  sendAlerts,
  STATUS_TITLE,
  type Alert,
  type PassOutcome,
  type StatusHost,
} from '../.sandcastle/status.ts';

const OUTCOME: PassOutcome = {
  finishedAt: new Date('2026-12-29T09:30:00Z'),
  merged: [101, 102],
  split: ['#103 into #104, #105'],
  waiting: ['#106 waits on #104', "Dependabot #107 waits for its new head's checks"],
  needsHuman: [108],
  alerts: [
    { key: 'factory-failed-first-pass:abc', message: 'The factory at abc failed its first pass.' },
  ],
};

const ALERT: Alert = { key: 'release:def', message: 'A release is ready.' };

/**
 * A log that keeps its lines.
 * @param lines Where the lines go.
 * @returns The log.
 */
const recordIn = (lines: string[]) => (line: string) => {
  lines.push(line);
};

// The status issue already open, if any, its comments, and which calls GitHub refuses.
interface GitHubSetup {
  issue?: { number: number; isPinned: boolean };
  comments?: string[];
  pinFails?: boolean;
  commentFails?: boolean;
}

/**
 * A GitHub that keeps one repository's issues and comments in memory.
 * @param setup What GitHub holds and refuses at the start.
 * @returns The host and what it holds.
 */
function fakeGitHub(setup: GitHubSetup = {}) {
  const state = {
    issue: setup.issue ? { ...setup.issue, title: STATUS_TITLE, body: '' } : undefined,
    comments: [...(setup.comments ?? [])],
    calls: [] as string[],
  };
  const host: StatusHost = {
    find: (title) => {
      state.calls.push('find');
      return state.issue?.title === title
        ? { number: state.issue.number, isPinned: state.issue.isPinned }
        : undefined;
    },
    create: (title, body) => {
      state.calls.push('create');
      state.issue = { number: 1, title, body, isPinned: false };
      return 1;
    },
    edit: (_issue, body) => {
      state.calls.push('edit');
      if (state.issue) state.issue.body = body;
    },
    pin: () => {
      state.calls.push('pin');
      if (setup.pinFails) throw new Error('the repository already has three pinned issues');
      if (state.issue) state.issue.isPinned = true;
    },
    comments: () => {
      state.calls.push('comments');
      return [...state.comments];
    },
    comment: (_issue, body) => {
      state.calls.push('comment');
      if (setup.commentFails) throw new Error('GitHub is down');
      state.comments.push(body);
    },
  };
  return { host, state };
}

/**
 * A notifier that records each notification it shows.
 * @param canNotify Whether `osascript` exits with status 0.
 * @returns The notifier and the alerts it showed.
 */
function fakeNotifier(canNotify = true) {
  const shown: Alert[] = [];
  return {
    shown,
    notify: (alert: Alert) => {
      shown.push(alert);
      return canNotify;
    },
  };
}

test('the status body lists the pass time, merges, splits, waits with their reasons, needs-human items and open alerts', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: true } });
  reportPass(OUTCOME, {
    limitedToNamedIssues: false,
    needsHumanLabel: 'needs-human',
    host: github.host,
    log: () => {},
  });
  const body = github.state.issue?.body ?? '';
  assert.match(body, /The last pass finished at 2026-12-29T09:30:00\.000Z\./);
  assert.match(body, /## Merged\n\n- #101\n- #102\n/);
  assert.match(body, /## Split\n\n- #103 into #104, #105\n/);
  assert.match(
    body,
    /## Waiting\n\n- #106 waits on #104\n- Dependabot #107 waits for its new head's checks\n/
  );
  assert.match(
    body,
    /## Needs a person \(labeled `needs-human`; see each one's last comment\)\n\n- #108\n/
  );
  assert.match(body, /## Open alerts\n\n- The factory at abc failed its first pass\.\n/);
});

test('the console summary and the status body come from the same outcome', () => {
  const logged: string[] = [];
  const github = fakeGitHub({ issue: { number: 7, isPinned: true } });
  reportPass(OUTCOME, {
    limitedToNamedIssues: false,
    needsHumanLabel: 'needs-human',
    host: github.host,
    log: recordIn(logged),
  });
  assert.deepEqual(logged, passSummary(OUTCOME, 'needs-human'));
  assert.deepEqual(logged, [
    'Pass finished at 2026-12-29T09:30:00.000Z.',
    '  Merged: #101, #102',
    '  Split: #103 into #104, #105',
    "  Waiting: #106 waits on #104; Dependabot #107 waits for its new head's checks",
    "  Needs a person (labeled needs-human; see each one's last comment): #108",
    '  Open alerts: The factory at abc failed its first pass.',
  ]);
});

test('an empty pass says none in each section of the status body', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: true } });
  const empty: PassOutcome = {
    finishedAt: OUTCOME.finishedAt,
    merged: [],
    split: [],
    waiting: [],
    needsHuman: [],
    alerts: [],
  };
  reportPass(empty, {
    limitedToNamedIssues: false,
    needsHumanLabel: 'needs-human',
    host: github.host,
    log: () => {},
  });
  assert.equal(github.state.issue?.body.match(/\n\nNone\.\n/g)?.length, 5);
});

test('a full pass opens the status issue when none is open and pins it', () => {
  const github = fakeGitHub();
  reportPass(OUTCOME, {
    limitedToNamedIssues: false,
    needsHumanLabel: 'needs-human',
    host: github.host,
    log: () => {},
  });
  assert.equal(github.state.issue?.title, STATUS_TITLE);
  assert.equal(github.state.issue?.isPinned, true);
  assert.match(github.state.issue?.body ?? '', /## Merged/);
});

test('a pinned status issue is rewritten without pinning it again', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: true } });
  reportPass(OUTCOME, {
    limitedToNamedIssues: false,
    needsHumanLabel: 'needs-human',
    host: github.host,
    log: () => {},
  });
  assert.deepEqual(github.state.calls, ['find', 'edit']);
});

test('a pin that GitHub refuses is logged, the body is still written, and the next pass tries the pin again', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: false }, pinFails: true });
  const logged: string[] = [];
  const options = {
    limitedToNamedIssues: false,
    needsHumanLabel: 'needs-human',
    host: github.host,
    log: recordIn(logged),
  };
  reportPass(OUTCOME, options);
  assert.match(github.state.issue?.body ?? '', /## Merged/);
  assert.match(logged.join('\n'), /GitHub did not pin the status issue #7.*three pinned issues/);
  reportPass(OUTCOME, options);
  assert.equal(github.state.calls.filter((call) => call === 'pin').length, 2);
});

test('a run limited to named issues prints its summary and leaves the status issue alone', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: false } });
  const logged: string[] = [];
  reportPass(OUTCOME, {
    limitedToNamedIssues: true,
    needsHumanLabel: 'needs-human',
    host: github.host,
    log: recordIn(logged),
  });
  assert.deepEqual(github.state.calls, []);
  assert.equal(logged[0], 'Pass finished at 2026-12-29T09:30:00.000Z.');
});

test('a status issue that GitHub refuses to write is logged and does not fail the pass', () => {
  const github = fakeGitHub();
  github.host.create = () => {
    throw new Error('GitHub is down');
  };
  const logged: string[] = [];
  reportPass(OUTCOME, {
    limitedToNamedIssues: false,
    needsHumanLabel: 'needs-human',
    host: github.host,
    log: recordIn(logged),
  });
  assert.match(logged.join('\n'), /could not write the status issue.*GitHub is down/);
});

test('an alert sends a notification and then a comment that mentions the owner and names its key', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: true } });
  const notifier = fakeNotifier();
  sendAlerts([ALERT], {
    host: github.host,
    owner: 'the-owner',
    notify: notifier.notify,
    log: () => {},
  });
  assert.deepEqual(notifier.shown, [ALERT]);
  assert.deepEqual(github.state.comments, [
    '@the-owner A release is ready.\n\n<!-- factory-alert: release:def -->',
  ]);
});

test('an alert whose key already appears in a status comment is not sent again', () => {
  const github = fakeGitHub({
    issue: { number: 7, isPinned: true },
    comments: ['An unrelated comment.', alertComment(ALERT, 'the-owner')],
  });
  const notifier = fakeNotifier();
  sendAlerts([ALERT], {
    host: github.host,
    owner: 'the-owner',
    notify: notifier.notify,
    log: () => {},
  });
  assert.deepEqual(notifier.shown, []);
  assert.equal(github.state.comments.length, 2);
  assert.deepEqual(alertsToSend([ALERT, OUTCOME.alerts[0] as Alert], github.state.comments), [
    OUTCOME.alerts[0],
  ]);
});

test('a pass with no alert sends neither a notification nor a comment', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: true } });
  const notifier = fakeNotifier();
  sendAlerts([], { host: github.host, owner: 'the-owner', notify: notifier.notify, log: () => {} });
  assert.deepEqual(notifier.shown, []);
  assert.deepEqual(github.state.calls, []);
});

test('a failed notification posts no comment and leaves the alert for the next pass', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: true } });
  const logged: string[] = [];
  sendAlerts([ALERT], {
    host: github.host,
    owner: 'the-owner',
    notify: fakeNotifier(false).notify,
    log: recordIn(logged),
  });
  assert.deepEqual(github.state.comments, []);
  assert.match(logged.join('\n'), /notification for release:def failed/);

  const notifier = fakeNotifier();
  sendAlerts([ALERT], {
    host: github.host,
    owner: 'the-owner',
    notify: notifier.notify,
    log: () => {},
  });
  assert.deepEqual(notifier.shown, [ALERT]);
  assert.equal(github.state.comments.length, 1);
});

test('a failed comment is logged, and the next pass sends the alert again', () => {
  const github = fakeGitHub({ issue: { number: 7, isPinned: true }, commentFails: true });
  const logged: string[] = [];
  const notifier = fakeNotifier();
  sendAlerts([ALERT], {
    host: github.host,
    owner: 'the-owner',
    notify: notifier.notify,
    log: recordIn(logged),
  });
  assert.match(logged.join('\n'), /comment for release:def failed.*GitHub is down/);
  assert.deepEqual(alertsToSend([ALERT], github.state.comments), [ALERT]);
});

test('an alert with no status issue yet opens one to comment on', () => {
  const github = fakeGitHub();
  sendAlerts([ALERT], {
    host: github.host,
    owner: 'the-owner',
    notify: fakeNotifier().notify,
    log: () => {},
  });
  assert.equal(github.state.issue?.title, STATUS_TITLE);
  assert.equal(github.state.comments.length, 1);
});
