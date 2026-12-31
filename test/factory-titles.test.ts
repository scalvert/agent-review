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

test('the last line gives the title when the message quotes the tag first', () => {
  const message = [
    'The prompt asks for a line such as <pr-title>feat: add the threads command</pr-title>.',
    '<pr-title>fix: keep the run log</pr-title>',
    '',
  ].join('\n');

  assert.equal(readPullRequestTitle(message), 'fix: keep the run log');
});

test('a title that names an element is read whole', () => {
  const title = readPullRequestTitle('<pr-title>fix: preserve the <summary> element</pr-title>');

  assert.equal(title, 'fix: preserve the <summary> element');
  assert.equal(titleProblem(title), undefined);
});

test('an imperative opening verb is accepted', () => {
  for (const title of [
    'feat: add a thing',
    'fix: embed the log',
    'chore: bring back the check',
    'fix: alias the old command',
    'refactor: focus the parser',
    'fix: set the timeout',
    'fix: reseed the cache',
    'fix: preseed the cache',
  ]) {
    assert.equal(titleProblem(title), undefined, `title: ${title}`);
  }
});

test('a scope that names a path is accepted', () => {
  assert.equal(titleProblem('fix(src/core): preserve review history'), undefined);
});

test('a past tense or a declarative opening is refused', () => {
  for (const title of [
    'fix: wrote the run log',
    'feat: made the command',
    'fix: has a check',
    'fix: undid the migration',
    'fix: new parser handles empty input',
  ]) {
    assert.match(titleProblem(title) ?? '', /which is not an imperative verb/, `title: ${title}`);
  }
});

test('a missing or malformed title is refused with a reason', () => {
  const quotedExample = [
    'I end with a line such as <pr-title>feat: add the threads command</pr-title>.',
    '<promise>COMPLETE</promise>',
  ].join('\n');
  const refused: [string | undefined, RegExp][] = [
    [
      readPullRequestTitle('Done.\n<promise>COMPLETE</promise>'),
      /does not end with a <pr-title> line/,
    ],
    [readPullRequestTitle(quotedExample), /does not end with a <pr-title> line/],
    [readPullRequestTitle('<pr-title>  </pr-title>'), /does not end with a <pr-title> line/],
    ['feat: added a thing', /opens with "added", which is not an imperative verb/],
    ['feat: adding a thing', /opens with "adding", which is not an imperative verb/],
    ['feat: adds a thing', /opens with "adds", which is not an imperative verb/],
    ['Factory: something', /is not a conventional commit/],
    ['feat: Add a thing', /does not start with a lowercase letter/],
    ['feature: add a thing', /starts with the type "feature"/],
    ['feat:add a thing', /is not a conventional commit/],
    ['feat(): add a thing', /is not a conventional commit/],
    ['fix: run !`date`', /refuses as a shell expression/],
  ];

  for (const [title, reason] of refused) {
    assert.match(titleProblem(title) ?? '', reason, `title: ${String(title)}`);
  }
});
