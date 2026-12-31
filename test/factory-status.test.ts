// The factory's status issue and its alerts to the owner. A fake issue
// tracker stands in for GitHub, and a fake runner for gh and osascript.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import type { CommandResult } from '../.sandcastle/service.ts';
import {
  alertMarker,
  ghTracker,
  issuesToWork,
  macNotifier,
  passSummary,
  reportPass,
  sendAlerts,
  statusBody,
  STATUS_TITLE,
  type Alert,
  type PassOutcome,
  type StatusIssue,
} from '../.sandcastle/status.ts';

const OWNER = 'owner';

const OUTCOME: PassOutcome = {
  finishedAt: new Date('2026-12-30T09:15:00Z'),
  merged: [12, 40],
  split: [{ issue: 13, pieces: [20, 21] }],
  waiting: [
    { item: '#14', on: '#20' },
    { item: 'Dependabot #41', on: "its new head's checks" },
  ],
  needsHuman: [15],
  alerts: [
    { key: 'failed-version-abc1234', message: 'The factory at abc1234 failed its first pass.' },
  ],
};

const quiet: PassOutcome = { ...OUTCOME, alerts: [] };

/**
 * An issue tracker that records what the factory asked of it.
 * @param options What the tracker starts with.
 * @param options.issue The status issue it holds, if any.
 * @param options.comments The comments already on the status issue.
 * @param options.refusePin Makes every pin fail, as GitHub does when it refuses one.
 * @returns The tracker and what it recorded.
 */
function tracker(options: { issue?: StatusIssue; comments?: string[]; refusePin?: boolean } = {}) {
  let issue = options.issue;
  const comments = [...(options.comments ?? [])];
  const calls: string[] = [];
  const bodies: string[] = [];
  return {
    calls,
    bodies,
    comments,
    tracker: {
      find: () => {
        calls.push('find');
        return issue;
      },
      create: (body: string) => {
        calls.push('create');
        bodies.push(body);
        issue = { number: 7, pinned: false };
        return 7;
      },
      edit: (number: number, body: string) => {
        calls.push(`edit #${number}`);
        bodies.push(body);
      },
      pin: (number: number) => {
        calls.push(`pin #${number}`);
        if (options.refusePin) throw new Error('GitHub refused the pin.');
        if (issue) issue = { ...issue, pinned: true };
      },
      comments: (number: number) => {
        calls.push(`comments #${number}`);
        return [...comments];
      },
      comment: (number: number, body: string) => {
        calls.push(`comment #${number}`);
        comments.push(body);
      },
    },
  };
}

/**
 * A notifier that records each alert it shows, or fails while `failing` is set.
 * @returns The notifier, what it showed, and a switch for failure.
 */
function notifier() {
  const shown: Alert[] = [];
  const state = { failing: false };
  return {
    shown,
    state,
    notify: (alert: Alert) => {
      if (state.failing) throw new Error('osascript failed with status 1: not allowed');
      shown.push(alert);
    },
  };
}

test("the status body shows the pass's time, merges, splits, waits with their reasons, needs-human items and open alerts", () => {
  const body = statusBody(OUTCOME);
  assert.match(body, /\*\*Last pass finished:\*\* 2026-12-30T09:15:00\.000Z/);
  assert.match(body, /### Merged\n\n- #12\n- #40\n/);
  assert.match(body, /### Split\n\n- #13 into #20, #21\n/);
  assert.match(
    body,
    /### Waiting\n\n- #14 waits on #20\n- Dependabot #41 waits on its new head's checks\n/
  );
  assert.match(body, /### Needs a person\n\n.*needs-human.*\n\n- #15\n/);
  assert.match(body, /### Open alerts\n\n- The factory at abc1234 failed its first pass\.\n/);
});

test('the status body says None for each part a quiet pass left empty', () => {
  const body = statusBody({
    finishedAt: OUTCOME.finishedAt,
    merged: [],
    split: [],
    waiting: [],
    needsHuman: [],
    alerts: [],
  });
  for (const heading of ['Merged', 'Split', 'Waiting', 'Needs a person', 'Open alerts']) {
    assert.match(body, new RegExp(String.raw`### ${heading}\n\n(?:.*\n\n)?None\.`));
  }
});

test('the console summary lists the same items as the status body', () => {
  assert.equal(
    passSummary(OUTCOME),
    [
      'Pass finished at 2026-12-30T09:15:00.000Z.',
      '  Merged: #12, #40',
      '  Split: #13 into #20, #21',
      "  Waiting: #14 waits on #20; Dependabot #41 waits on its new head's checks",
      "  Needs a person (labeled needs-human; see each one's last comment): #15",
      '  Alerts: The factory at abc1234 failed its first pass.',
    ].join('\n')
  );
});

test('a full pass opens the status issue when there is none, writes the body and pins it', () => {
  const github = tracker();
  const logged: string[] = [];
  reportPass(quiet, {
    namedIssues: [],
    tracker: github.tracker,
    notify: notifier().notify,
    owner: OWNER,
    log: (message) => {
      logged.push(message);
    },
  });
  assert.deepEqual(github.calls, ['find', 'create', 'pin #7']);
  assert.equal(github.bodies[0], statusBody(quiet));
});

test('a full pass rewrites the existing status issue and leaves a pinned one as it is', () => {
  const github = tracker({ issue: { number: 3, pinned: true } });
  reportPass(quiet, {
    namedIssues: [],
    tracker: github.tracker,
    notify: notifier().notify,
    owner: OWNER,
    log: () => {},
  });
  assert.deepEqual(github.calls, ['find', 'edit #3']);
  assert.equal(github.bodies[0], statusBody(quiet));
});

test('a pin that GitHub refuses is logged and tried again on the next pass', () => {
  const github = tracker({ issue: { number: 3, pinned: false }, refusePin: true });
  const logged: string[] = [];
  const options = {
    namedIssues: [],
    tracker: github.tracker,
    notify: notifier().notify,
    owner: OWNER,
    log: (message: string) => {
      logged.push(message);
    },
  };
  reportPass(quiet, options);
  reportPass(quiet, options);
  assert.equal(github.calls.filter((call) => call === 'pin #3').length, 2);
  assert.match(logged.join('\n'), /GitHub did not pin the status issue #3.*refused the pin/);
});

test('a run limited to named issues leaves the status issue alone', () => {
  const github = tracker({ issue: { number: 3, pinned: false } });
  const notification = notifier();
  reportPass(OUTCOME, {
    namedIssues: [12],
    tracker: github.tracker,
    notify: notification.notify,
    owner: OWNER,
    log: () => {},
  });
  assert.deepEqual(github.calls, []);
  assert.deepEqual(notification.shown, []);
});

test('an alert produces a notification and then a comment that mentions the owner and names its key', () => {
  const github = tracker({ issue: { number: 3, pinned: true } });
  const notification = notifier();
  reportPass(OUTCOME, {
    namedIssues: [],
    tracker: github.tracker,
    notify: notification.notify,
    owner: OWNER,
    log: () => {},
  });
  assert.deepEqual(notification.shown, OUTCOME.alerts);
  assert.equal(github.comments.length, 1);
  assert.match(github.comments[0] ?? '', /^@owner The factory at abc1234 failed its first pass\./);
  assert.ok(github.comments[0]?.endsWith(alertMarker('failed-version-abc1234')));
});

test('a pass with no alert sends neither a notification nor a comment', () => {
  const github = tracker({ issue: { number: 3, pinned: true } });
  const notification = notifier();
  reportPass(quiet, {
    namedIssues: [],
    tracker: github.tracker,
    notify: notification.notify,
    owner: OWNER,
    log: () => {},
  });
  sendAlerts([], {
    tracker: github.tracker,
    notify: notification.notify,
    owner: OWNER,
    log: () => {},
  });
  assert.deepEqual(notification.shown, []);
  assert.equal(
    github.calls.some((call) => call.startsWith('comment')),
    false
  );
});

test('an alert whose key already appears in a status comment is not sent again', () => {
  const github = tracker({
    issue: { number: 3, pinned: true },
    comments: [
      'An unrelated comment.',
      `@owner Sent before.\n\n${alertMarker('failed-version-abc1234')}`,
    ],
  });
  const notification = notifier();
  sendAlerts(OUTCOME.alerts, {
    tracker: github.tracker,
    notify: notification.notify,
    owner: OWNER,
    log: () => {},
  });
  assert.deepEqual(notification.shown, []);
  assert.equal(github.comments.length, 2);
});

test('a failed notification posts no comment and leaves the alert for the next pass', () => {
  const github = tracker({ issue: { number: 3, pinned: true } });
  const notification = notifier();
  const logged: string[] = [];
  const options = {
    tracker: github.tracker,
    notify: notification.notify,
    owner: OWNER,
    log: (message: string) => {
      logged.push(message);
    },
  };
  notification.state.failing = true;
  sendAlerts(OUTCOME.alerts, options);
  assert.deepEqual(github.comments, []);
  assert.match(
    logged.join('\n'),
    /failed-version-abc1234.*osascript failed with status 1: not allowed/
  );

  notification.state.failing = false;
  sendAlerts(OUTCOME.alerts, options);
  assert.deepEqual(notification.shown, OUTCOME.alerts);
  assert.equal(github.comments.length, 1);
});

test('an alert raised with no status issue yet opens one to comment on', () => {
  const github = tracker();
  sendAlerts(OUTCOME.alerts, {
    tracker: github.tracker,
    notify: notifier().notify,
    owner: OWNER,
    log: () => {},
  });
  assert.deepEqual(github.calls, ['find', 'create', 'comments #7', 'comment #7']);
});

test('the factory does not work on its own status issue', () => {
  const issues = [
    { number: 3, title: STATUS_TITLE },
    { number: 12, title: 'Add the threads command' },
  ];
  assert.deepEqual(
    issuesToWork(issues).map((issue) => issue.number),
    [12]
  );
});

const ok = (stdout = ''): CommandResult => ({ status: 0, stdout, stderr: '' });

test('the gh tracker finds the oldest open status issue the owner opened, on any page', () => {
  const pages = [
    { number: 2, title: STATUS_TITLE, pull_request: null, author: 'someone-else' },
    { number: 5, title: 'Factory status (old notes)', pull_request: null, author: OWNER },
    { number: 6, title: STATUS_TITLE, pull_request: {}, author: OWNER },
    { number: 9, title: STATUS_TITLE, pull_request: null, author: OWNER },
    { number: 8, title: STATUS_TITLE, pull_request: null, author: OWNER },
  ];
  const lines: string[] = [];
  const github = ghTracker((command, commandArguments) => {
    lines.push([command, ...commandArguments].join(' '));
    if (commandArguments[0] === 'api') {
      return ok(pages.map((page) => JSON.stringify(page)).join('\n'));
    }
    return ok('false');
  }, OWNER);
  assert.deepEqual(github.find(), { number: 8, pinned: false });
  assert.match(lines[0] ?? '', /^gh api --paginate repos\/\{owner\}\/\{repo\}\/issues\?state=open/);
  assert.equal(lines[1], 'gh issue view 8 --json isPinned --jq .isPinned');
});

test("the gh tracker counts only the owner's comments as sent alerts", () => {
  const comments = [
    { body: `Spoofed.\n\n${alertMarker('a')}`, author: 'someone-else' },
    { body: `@owner Real.\n\n${alertMarker('b')}`, author: OWNER },
  ];
  const github = ghTracker(
    () => ok(comments.map((comment) => JSON.stringify(comment)).join('\n')),
    OWNER
  );
  assert.deepEqual(github.comments(3), [`@owner Real.\n\n${alertMarker('b')}`]);
});

test("the macOS notifier fails with osascript's status and output", () => {
  const notify = macNotifier(
    () => ({ status: 1, stdout: '', stderr: 'Notifications are not allowed.' }),
    'widget factory'
  );
  assert.throws(
    () => notify(OUTCOME.alerts[0] as Alert),
    /osascript failed with status 1: Notifications are not allowed\./
  );
});
