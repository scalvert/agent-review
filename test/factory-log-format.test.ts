// The factory's log formatter, fed lines the way Sandcastle and the factory
// write them. Styles show as tags, so a test can see what is colored how.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createLogFormatter, type StyleFormat } from '../.sandcastle/log-format.ts';

const style = (format: StyleFormat, text: string): string =>
  `<${[format].flat().join('+')}>${text}</>`;

/**
 * Formats lines in one go.
 * @param lines The input, one string per line.
 * @param now The clock for the gutter, if any.
 * @returns The printed lines.
 */
function format(lines: string[], now?: () => Date | undefined): string[] {
  const formatter = createLogFormatter({ style, width: 80, now });
  return [...lines.flatMap((line) => formatter.format(line)), ...formatter.end()];
}

test('a tool call that spans lines prints as one line with the count of the rest', () => {
  const out = format(["Bash(cat > notes.txt <<'EOF'", 'first', 'second', 'EOF)', 'Done writing.']);
  assert.deepEqual(out, [
    "<yellow>Bash </><dim>cat > notes.txt <<'EOF'</><dim> (+3 lines)</>",
    '',
    'Done writing.',
  ]);
});

test('parentheses inside a tool call do not end it early', () => {
  const out = format(['Bash(node -e "f(1)', 'g(2)', '(3)")', 'After.']);
  assert.equal(out.length, 3);
  assert.match(out[0] ?? '', /\(\+2 lines\)/);
  assert.equal(out[2], 'After.');
});

test('a commit shows its subject under the tool call', () => {
  const out = format(['Bash(git add -A && git commit -q -m "feat: add the watcher', '', 'Body.")']);
  assert.equal(out[1], '  <green>commit</> feat: add the watcher');
});

test('a long command is cut to the width', () => {
  const [line] = format([`Bash(${'x'.repeat(200)})`]);
  assert.ok(line?.includes('…'));
  assert.ok((line ?? '').replaceAll(/<[^>]*>/g, '').length <= 80);
});

test("the agent's messages that ran together are split into sentences", () => {
  assert.deepEqual(format(['Tests pass.Now committing the change.']), [
    'Tests pass.',
    'Now committing the change.',
  ]);
});

test('a version or a file name is not split as a sentence', () => {
  assert.deepEqual(format(['Read README.md and v1.2.3 first.']), [
    'Read README.md and v1.2.3 first.',
  ]);
});

test('Markdown bold, code and bullets in a message are styled', () => {
  assert.deepEqual(format(['- **Checks:** `npm test` passes']), [
    '  • <bold>Checks:</> <cyan>npm test</> passes',
  ]);
});

test('the completion signal and the review verdicts stand out', () => {
  assert.deepEqual(format(['<promise>COMPLETE</promise>']), ['<green+bold>✔ Complete</>']);
  assert.deepEqual(format(['<verdict>APPROVE</verdict>']), ['<green+bold>✔ Approved</>']);
  assert.deepEqual(format(['<verdict>CHANGES</verdict>']), ['<red+bold>✘ Changes requested</>']);
});

test("Sandcastle's phases are dim, and an iteration is a header", () => {
  assert.deepEqual(format(['Iteration 2/3', 'Agent started', 'Setting up sandbox done (1.5s)']), [
    '<bold+cyan>▸ Iteration 2 of 3</>',
    '<dim>· Agent started</>',
    '<dim>· Setting up sandbox done (1.5s)</>',
  ]);
});

test("the factory's own lines show the issue, the merge and a failure", () => {
  const out = format([
    '=== #68 Factory: run as a service on the Mac ===',
    'Checks failed on #73; rerunning the failed jobs of run 5 once.',
    'Merged #73 for #68.',
  ]);
  assert.deepEqual(out, [
    '',
    '<bold+inverse> #68 Factory: run as a service on the Mac </>',
    '',
    '<red>✘ Checks failed on #73; rerunning the failed jobs of run 5 once.</>',
    '<green+bold>✔ Merged #73 for #68.</>',
  ]);
});

test('npm and git output the factory passes through is dim', () => {
  assert.deepEqual(format(['remote: Resolving deltas: 100% (2/2)']), [
    '<dim>remote: Resolving deltas: 100% (2/2)</>',
  ]);
});

test('runs of blank lines print as one', () => {
  assert.deepEqual(format(['One.', '', '', '', 'Two.']), ['One.', '', 'Two.']);
});

test('a log that ends inside a tool call still prints the call', () => {
  const out = format(['Bash(echo "(unclosed"']);
  assert.equal(out.length, 1);
  assert.match(out[0] ?? '', /^<yellow>Bash <\/>/);
});

test('with a clock, the first line of each new block shows the time', () => {
  const at = new Date(2026, 11, 26, 10, 43, 35);
  const out = format(['Checking the tests.', 'Still checking.', 'Bash(ls)'], () => at);
  assert.equal(out[0], '<dim>10:43:35</> Checking the tests.');
  assert.equal(out[1], '         Still checking.');
  assert.equal(out[2], '');
  assert.match(out[3] ?? '', /^<dim>10:43:35<\/> <yellow>Bash/);
});

test("with a clock, the run's summary lines line up with the rest", () => {
  const out = format(
    ['--- Run started: 2026-12-26T18:05:21.000Z ---', 'Sandcastle Run', '  Agent: review-pr-74'],
    () => undefined
  );
  assert.equal(out.at(-1), '         <dim>  Agent: review-pr-74</>');
});
