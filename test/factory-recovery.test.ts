// What the factory does when an issue's run does not land: retry once from
// main, then split, then ask a person. Fakes stand in for the attempts, git
// and GitHub.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { queueOrder } from '../.sandcastle/flakes.ts';
import {
  blockers,
  buildWithRecovery,
  fileSplit,
  parseSplit,
  splitFrom,
  type AttemptResult,
  type RecoverySteps,
} from '../.sandcastle/recovery.ts';

const failure = (reason: string): AttemptResult => ({
  outcome: 'failed',
  reason,
  summary: `The implementer's last message:\n\nI ran out of turns while ${reason}`,
});

/**
 * Recovery steps that play back the given attempts and record every step.
 * @param attempts What each attempt returns, in order.
 * @param split What the split step returns, or the error it throws.
 * @returns The steps and what they recorded.
 */
function recorder(attempts: AttemptResult[], split: number[] | Error = [101, 102]) {
  const log: string[] = [];
  const previousAttempts: (string | undefined)[] = [];
  const labels: string[] = [];
  let splitContext = '';
  const steps: RecoverySteps = {
    attempt: async (previousAttempt) => {
      previousAttempts.push(previousAttempt);
      log.push('attempt');
      const result = attempts.shift();
      if (!result) throw new Error('no attempt left to play back');
      return result;
    },
    discard: () => {
      log.push('discard');
    },
    split: async (attempts) => {
      log.push('split');
      splitContext = attempts;
      if (split instanceof Error) throw split;
      return split;
    },
    needsHuman: (reason) => {
      log.push('needs-human');
      labels.push(reason);
    },
  };
  return { steps, log, previousAttempts, labels, splitContext: () => splitContext };
}

const issue = { number: 70, body: 'Add a retry.\n\nDone when: it retries.' };

test('a run that fails once and succeeds on the retry merges without a label', async () => {
  const fake = recorder([failure('the tests did not pass'), { outcome: 'merged' }]);

  const result = await buildWithRecovery(issue, fake.steps);

  assert.deepEqual(result, { outcome: 'merged' });
  assert.deepEqual(fake.log, ['attempt', 'discard', 'attempt']);
  assert.deepEqual(fake.labels, []);
  assert.equal(fake.previousAttempts[0], undefined);
  assert.match(
    fake.previousAttempts[1] ?? '',
    /## Attempt 1\n\nThe factory stopped it because the tests did not pass/
  );
  assert.match(fake.previousAttempts[1] ?? '', /I ran out of turns/);
});

test('a failure that a retry would not change labels the issue at once', async () => {
  const fake = recorder([{ outcome: 'stopped', reason: 'the review of #80 could not run.' }]);

  const result = await buildWithRecovery(issue, fake.steps);

  assert.deepEqual(result, { outcome: 'needs-human' });
  assert.deepEqual(fake.log, ['attempt', 'needs-human']);
  assert.deepEqual(fake.labels, ['the review of #80 could not run.']);
});

test('a change that needs taste is left as a draft, not retried, so the next issue runs', async () => {
  const taste: AttemptResult = {
    outcome: 'needs-taste',
    question: 'May the core depend on yaml?',
    pullRequest: 90,
  };
  const fake = recorder([taste]);

  const result = await buildWithRecovery(issue, fake.steps);

  assert.deepEqual(result, taste);
  assert.deepEqual(fake.log, ['attempt']);
  assert.deepEqual(fake.labels, []);
});

test('an issue whose retry fails is split with both attempts as context', async () => {
  const fake = recorder([failure('the first reason'), failure('the second reason')]);

  const result = await buildWithRecovery(issue, fake.steps);

  assert.deepEqual(result, { outcome: 'split', pieces: [101, 102] });
  assert.deepEqual(fake.log, ['attempt', 'discard', 'attempt', 'discard', 'split']);
  assert.deepEqual(fake.labels, []);
  assert.match(
    fake.splitContext(),
    /## Attempt 1[\s\S]*the first reason[\s\S]*## Attempt 2[\s\S]*the second reason/
  );
});

test('an issue that was already split gets needs-human instead of a second split', async () => {
  const fake = recorder([failure('the first reason'), failure('the second reason')]);
  const piece = {
    number: 102,
    body: 'Part two.\n\nDone when: it works.\n\nSplit from #70, which failed twice.',
  };

  const result = await buildWithRecovery(piece, fake.steps);

  assert.deepEqual(result, { outcome: 'needs-human' });
  assert.deepEqual(fake.log, ['attempt', 'discard', 'attempt', 'needs-human']);
  assert.match(fake.labels[0] ?? '', /came from splitting #70[\s\S]*the second reason/);
});

test('an issue whose split fails gets needs-human with the reason', async () => {
  const fake = recorder(
    [failure('one'), failure('two')],
    new Error('the splitting agent filed no issues.')
  );

  const result = await buildWithRecovery(issue, fake.steps);

  assert.deepEqual(result, { outcome: 'needs-human' });
  assert.match(
    fake.labels[0] ?? '',
    /splitting the issue failed too: the splitting agent filed no issues/
  );
});

test('the pieces of a split are picked up in dependency order', () => {
  const answer = JSON.stringify([
    { title: 'Read the option', body: 'Parse it.', doneWhen: 'the option loads.', dependsOn: [] },
    {
      title: 'Use the option',
      body: 'Apply it.',
      doneWhen: 'Done when: the option changes the output.',
      dependsOn: [1],
    },
    {
      title: 'Document the option',
      body: 'Write it up.',
      doneWhen: 'the docs name it.',
      dependsOn: [1, 2],
    },
  ]);
  const filed: { number: number; title: string; body: string; labels: string[] }[] = [];
  const closed: { issue: number; comment: string }[] = [];

  const numbers = fileSplit({ number: 70, labels: ['factory'] }, parseSplit(answer), {
    create: (piece) => {
      filed.push({ number: 101 + filed.length, ...piece });
      return 100 + filed.length;
    },
    close: (number, comment) => {
      closed.push({ issue: number, comment });
    },
  });

  assert.deepEqual(numbers, [101, 102, 103]);
  assert.deepEqual(closed, [
    {
      issue: 70,
      comment:
        "The factory could not land this issue in two attempts, so it split it into #101, #102 and #103. It works through them in that order. This issue's text stays the source of truth for them.",
    },
  ]);
  for (const piece of filed) {
    assert.deepEqual(piece.labels, ['factory']);
    assert.equal(splitFrom(piece.body), 70, 'each piece says it came from a split');
  }
  assert.match(filed[1]?.body ?? '', /^Done when: the option changes the output\.$/m);
  assert.match(filed[2]?.body ?? '', /^Depends on #101, #102$/m);

  // The pass works through its queue in order and skips an issue whose
  // dependencies are still open, as factory.ts does.
  const open = new Set(numbers);
  const queue = queueOrder(filed.toReversed().map((piece) => ({ ...piece, labels: [] })));
  const picked: number[] = [];
  for (const piece of queue) {
    if (blockers(piece.body, open).length > 0) continue;
    picked.push(piece.number);
    open.delete(piece.number);
  }
  assert.deepEqual(picked, [101, 102, 103]);
});

test('a piece waits while a piece it depends on is open', () => {
  assert.deepEqual(blockers('Do it.\n\nDepends on #101, #102', new Set([102, 103])), [102]);
});

const piece = (dependsOn: number[]) => ({ title: 't', body: 'b', doneWhen: 'd', dependsOn });

test('a split answer must hold two or three pieces, each depending only on earlier ones', () => {
  assert.throws(() => parseSplit('not json'), /not JSON/);
  assert.throws(() => parseSplit(JSON.stringify([piece([])])), /2 or 3 pieces/);
  assert.throws(
    () => parseSplit(JSON.stringify([piece([]), piece([]), piece([]), piece([])])),
    /2 or 3 pieces/
  );
  assert.throws(
    () => parseSplit(JSON.stringify([piece([2]), piece([])])),
    /piece 1 .* only on pieces before it/
  );
  assert.throws(
    () => parseSplit(JSON.stringify([piece([]), { title: 't', body: 'b', dependsOn: [] }])),
    /piece 2 of the split has no doneWhen/
  );
});

test('a filed piece holds no shell expression for the implementer to refuse', () => {
  const answer = JSON.stringify([
    { title: 'Run !`date`', body: 'Print !`date` here.', doneWhen: 'it prints.', dependsOn: [] },
    piece([]),
  ]);
  const filed: { title: string; body: string }[] = [];
  fileSplit({ number: 70, labels: [] }, parseSplit(answer), {
    create: (filedPiece) => {
      filed.push(filedPiece);
      return 100 + filed.length;
    },
    close: () => {},
  });
  assert.ok(filed.every((piece) => !piece.title.includes('!`') && !piece.body.includes('!`')));
});
