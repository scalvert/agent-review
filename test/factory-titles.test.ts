// How the factory reads a new pull request's title from the implementer's
// final message, and which titles it refuses before it pushes.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readPullRequestTitle, titleProblem } from '../.sandcastle/titles.ts';

const finalMessage = (...lines: string[]) =>
  ['I added the command.', '<promise>COMPLETE</promise>', ...lines].join('\n');

test('a conventional title in the final message is read and accepted', () => {
  for (const expected of [
    'feat: add the threads command',
    "feat(factory): open each pull request under the implementer's conventional title",
    'chore(factory): retry before alerting',
    'fix(src/core): preserve review history',
    'perf: embed the schema',
    'fix: address the reviewer finding',
    'feat: bring back the threads command',
    'fix: re-embed the schema after generation',
    'fix: replay the commits in order',
  ]) {
    const title = readPullRequestTitle(finalMessage(`<pr-title>${expected}</pr-title>`, ''));
    assert.equal(title, expected);
    assert.equal(titleProblem(title), undefined, expected);
  }
});

test('a final message with no title is refused with a reason', () => {
  const title = readPullRequestTitle(finalMessage());
  assert.equal(title, undefined);
  assert.match(titleProblem(title) ?? '', /does not end with a <pr-title> line/);
});

test('a title the final message quotes before its last line is not read', () => {
  const message = finalMessage(
    'The prompt asks for a line such as <pr-title>feat: add the threads command</pr-title>.',
    'That is all.'
  );
  assert.equal(readPullRequestTitle(message), undefined);
  assert.equal(
    readPullRequestTitle(finalMessage('Use `<pr-title>feat: add a thing</pr-title>` here.')),
    undefined
  );
});

test('a title out of the conventional commit form is refused with a reason', () => {
  const refused: [title: string, reason: RegExp][] = [
    ['Factory: something', /type "Factory", which is not a lowercase word/],
    ['feat: Add a thing', /does not start with a lowercase letter/],
    ['add the threads command', /is not "type: description"/],
    ['feat:add the threads command', /is not "type: description"/],
    ['feat(): add a thing', /scope "", which is empty or holds a space/],
    ['feat(the factory): add a thing', /scope "the factory", which is empty or holds a space/],
    ['fix: run !`date` first', /shell expression/],
  ];
  for (const [title, reason] of refused) {
    assert.match(titleProblem(title) ?? '', reason, title);
  }
});

test('a description that reads as a statement rather than an imperative is refused with a reason', () => {
  assert.equal(titleProblem('feat: add the threads command'), undefined);
  const refused: [title: string, reason: RegExp][] = [
    ['feat: we added the threads command', /subject "we"/],
    ['feat: this adds the threads command', /subject "this"/],
    ['feat: added the threads command', /"added", a past tense/],
    ['feat: adds the threads command', /"adds", a third person form/],
    ['fix: fixes the parser', /"fixes", a third person form/],
    ['fix: replays the commits in order', /"replays", a third person form/],
    ['fix: re-embedded the schema', /"embedded", a past tense/],
    ['feat: adding the threads command', /"adding", a gerund/],
  ];
  for (const [title, reason] of refused) {
    assert.match(titleProblem(title) ?? '', reason, title);
  }
});
