// How the factory reads the implementer's pull request title and decides
// whether to open a pull request under it.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readPullRequestTitle, titleProblem } from '../.sandcastle/titles.ts';

test('a conventional title on the final line is read and accepted', () => {
  const message = [
    'I added the command and its tests.',
    '',
    '<promise>COMPLETE</promise>',
    '<pr-title>feat(cli): add the threads command</pr-title>',
  ].join('\n');

  const title = readPullRequestTitle(message);

  assert.equal(title, 'feat(cli): add the threads command');
  assert.equal(titleProblem(title), undefined);
});

test('the last title wins when the message quotes the tag first', () => {
  const message = [
    'The prompt asks for a line such as <pr-title>feat: add the threads command</pr-title>.',
    '<pr-title>fix: keep the run log</pr-title>',
  ].join('\n');

  assert.equal(readPullRequestTitle(message), 'fix: keep the run log');
});

test('a missing or malformed title is refused with a reason', () => {
  const refused: [string | undefined, RegExp][] = [
    [readPullRequestTitle('Done.\n<promise>COMPLETE</promise>'), /has no <pr-title> line/],
    [readPullRequestTitle('<pr-title>  </pr-title>'), /has no <pr-title> line/],
    ['Factory: something', /is not a conventional commit/],
    ['feat: Add a thing', /does not start with a lowercase letter/],
    ['feature: add a thing', /starts with the type "feature"/],
    ['feat:add a thing', /is not a conventional commit/],
    ['feat(Factory): add a thing', /is not a conventional commit/],
    ['fix: run !`date`', /refuses as a shell expression/],
  ];

  for (const [title, reason] of refused) {
    assert.match(titleProblem(title) ?? '', reason, `title: ${String(title)}`);
  }
});
