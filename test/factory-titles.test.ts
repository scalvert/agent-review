// The title the factory opens a new pull request under: the implementer gives
// it in its final message, and the factory takes it only as a conventional
// commit.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readPullRequestTitle, titleProblem } from '../.sandcastle/titles.ts';

test('a conventional title at the end of the final message is read and accepted', () => {
  const message = [
    'The threads command lists open threads, and its tests pass.',
    '<promise>COMPLETE</promise>',
    '<pr-title>feat(cli): add the threads command</pr-title>',
  ].join('\n');

  const title = readPullRequestTitle(message);

  assert.equal(title, 'feat(cli): add the threads command');
  assert.equal(titleProblem('feat(cli): add the threads command'), undefined);
  assert.equal(titleProblem('fix(cli/parser): accept empty input'), undefined);
});

test('a missing title and titles that are not conventional commits are refused with a reason', () => {
  const missingTitle = /does not end with a <pr-title> line/;
  assert.match(
    titleProblem(readPullRequestTitle('Done.\n<promise>COMPLETE</promise>')) ?? '',
    missingTitle
  );
  assert.match(titleProblem(readPullRequestTitle('<pr-title>  </pr-title>')) ?? '', missingTitle);
  assert.match(
    titleProblem(
      readPullRequestTitle(
        'I used `<pr-title>feat: add the threads command</pr-title>` as a test fixture.\n<promise>COMPLETE</promise>'
      )
    ) ?? '',
    missingTitle
  );

  assert.match(titleProblem('feat: added the threads command') ?? '', /imperative, such as "add"/);
  assert.match(titleProblem('feat: adds the threads command') ?? '', /imperative, such as "add"/);
  assert.match(titleProblem('feat: adding a command') ?? '', /imperative, such as "add"/);
  assert.equal(titleProblem('fix: alias the old command'), undefined);
  assert.equal(titleProblem('fix: bring back the old flag'), undefined);
  assert.equal(titleProblem('fix: shred temporary credentials'), undefined);
  assert.equal(titleProblem('fix: shed the stale lock'), undefined);
  assert.match(titleProblem('feat: built the threads command') ?? '', /imperative, such as "add"/);
  assert.match(titleProblem('fix: rewrote the parser') ?? '', /imperative, such as "add"/);
  assert.equal(titleProblem('fix: embed the schema'), undefined);
  assert.equal(titleProblem('fix: unembed the schema'), undefined);
  assert.equal(titleProblem('fix: set the scope'), undefined);
  assert.equal(titleProblem('chore: proceed after a failed fetch'), undefined);
  assert.equal(titleProblem('fix: pass the scope to the reviewer'), undefined);
  assert.equal(titleProblem('fix: focus the first finding'), undefined);

  assert.match(titleProblem('Factory: something') ?? '', /not a conventional commit/);
  assert.match(titleProblem('feat: Add a thing') ?? '', /lowercase/);
  assert.match(titleProblem('feat(factory) add a thing') ?? '', /not a conventional commit/);
  assert.match(titleProblem('fix: run !`date` first') ?? '', /shell expression/);
});
