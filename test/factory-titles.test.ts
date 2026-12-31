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
  ]) {
    const title = readPullRequestTitle(finalMessage(`<pr-title>${expected}</pr-title>`));
    assert.equal(title, expected);
    assert.equal(titleProblem(title), undefined);
  }
});

test('a final message with no title is refused with a reason', () => {
  const title = readPullRequestTitle(finalMessage());
  assert.equal(title, undefined);
  assert.match(titleProblem(title) ?? '', /no <pr-title> line/);
});

test('a title out of the conventional commit form is refused with a reason', () => {
  const refused: [title: string, reason: RegExp][] = [
    ['Factory: something', /"Factory", which is not one of the types/],
    ['feat: Add a thing', /does not start with a lowercase letter/],
    ['add the threads command', /is not "type: description"/],
    ['feat:add the threads command', /is not "type: description"/],
    ['feature: add the threads command', /"feature", which is not one of the types/],
    ['feat(Factory): add a thing', /scope "Factory", which is not a lowercase word/],
    ['fix: run !`date` first', /shell expression/],
  ];
  for (const [title, reason] of refused) {
    assert.match(titleProblem(title) ?? '', reason, title);
  }
});
