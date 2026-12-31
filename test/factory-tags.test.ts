// How the factory reads a value the agent gives inside an XML tag, by the rule
// Sandcastle's Output.string() uses.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { lastTagContent } from '../.sandcastle/tags.ts';

test('the text inside the last complete pair is read and trimmed', () => {
  const output = '<split>first</split>\nthen\n<split>\n  second\n</split>';

  assert.equal(lastTagContent(output, 'split'), 'second');
});

test('a pair on one line inside a sentence counts', () => {
  assert.equal(
    lastTagContent('The title is <pr-title>fix: keep the log</pr-title>.', 'pr-title'),
    'fix: keep the log'
  );
});

test('an opening tag with no closing tag after the last pair is ignored', () => {
  assert.equal(lastTagContent('<split>kept</split> and <split>unclosed', 'split'), 'kept');
});

test('output with no pair gives undefined', () => {
  assert.equal(lastTagContent('No tags here.', 'split'), undefined);
  assert.equal(lastTagContent('</split> before <split>', 'split'), undefined);
});
