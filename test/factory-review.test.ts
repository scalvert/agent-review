// Who reviews the factory's pull requests and how their verdicts decide the
// merge. A fake runner stands in for Sandcastle: it builds each reviewer's
// command, as Sandcastle would, and plays back a verdict. No model is called.
import { afterAll, beforeAll, test, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  APPROVE,
  CHANGES,
  codexReviewer,
  reviewPullRequest,
  reviewRunOptions,
  type ReviewRequest,
  type ReviewRunOptions,
  type ReviewRunResult,
} from '../.sandcastle/reviewers.ts';

// The Codex reviewer runs the model Codex's config sets, so each test reads a temporary one.
const CODEX_MODEL = 'gpt-test';
beforeAll(() => {
  const codexHome = mkdtempSync(path.join(tmpdir(), 'codex-home-'));
  writeFileSync(path.join(codexHome, 'config.toml'), `model = "${CODEX_MODEL}"\n`);
  vi.stubEnv('CODEX_HOME', codexHome);
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const request = (changedFiles: string[]): ReviewRequest => ({
  prNumber: 80,
  title: 'Add a flag',
  headRefName: 'issue-80',
  baseRefName: 'main',
  issueText: 'Issue #80: Add a flag',
  changedFiles,
});

/**
 * Review steps whose runner plays back one verdict per reviewer, in order,
 * and records the command, run name and log path of each run.
 * @param verdicts The completion signal each reviewer ends with, or undefined for none.
 * @param shouldEditWorktree Whether each run changes a file in the worktree.
 * @returns The steps and what they recorded.
 */
function reviewSteps(verdicts: (string | undefined)[], shouldEditWorktree = false) {
  let worktree = 'clean';
  const runs: { name: string; command: string; logPath: string }[] = [];
  const comments: string[] = [];
  const findings: string[] = [];
  const log: string[] = [];
  return {
    runs,
    comments,
    findings,
    log,
    steps: {
      run: async (options: ReviewRunOptions): Promise<ReviewRunResult> => {
        const { command } = options.agent.buildPrintCommand({
          prompt: 'Review it.',
          dangerouslySkipPermissions: false,
        } as Parameters<typeof options.agent.buildPrintCommand>[0]);
        assert.equal(options.logging?.type, 'file');
        const logging = options.logging as Extract<ReviewRunOptions['logging'], { type: 'file' }>;
        runs.push({ name: options.name ?? '', command, logPath: logging.path });
        if (shouldEditWorktree) worktree = `edited ${runs.length}`;
        const signal = verdicts.shift();
        if (signal) {
          logging.onAgentStreamEvent?.({
            type: 'text',
            message: `src/flag.ts:3 drops the value.\n\n${signal}`,
            iteration: 1,
            timestamp: new Date(),
          });
        }
        return { commits: [], completionSignal: signal, logFilePath: logging.path };
      },
      comment: (body: string) => {
        comments.push(body);
      },
      writeFindings: (text: string) => {
        findings.push(text);
      },
      log: (line: string) => {
        log.push(line);
      },
      worktreeState: () => worktree,
    },
  };
}

test('a pull request outside the schema, the CLI and the factory gets one review, on Codex', async () => {
  const recorded = reviewSteps([APPROVE]);
  await reviewPullRequest(request(['src/core/policy.ts']), recorded.steps);
  assert.equal(recorded.runs.length, 1);
  assert.match(recorded.runs[0]!.command, /^codex exec /);
  assert.ok(recorded.runs[0]!.command.includes(` -m '${CODEX_MODEL}'`));
});

test('the review log and the factory log name the Codex model', async () => {
  const recorded = reviewSteps([APPROVE]);
  await reviewPullRequest(request(['src/core/policy.ts']), recorded.steps);
  assert.equal(recorded.runs[0]!.name, `review-pr-80 openai/${CODEX_MODEL}`);
  assert.equal(recorded.runs[0]!.logPath, '.sandcastle/logs/review-pr-80-codex.log');
  assert.ok(recorded.log.some((line) => line.includes(`openai/${CODEX_MODEL}`)));
});

test('an approval exits 0 and posts a comment that names the model', async () => {
  const recorded = reviewSteps([APPROVE]);
  assert.equal(await reviewPullRequest(request(['src/core/policy.ts']), recorded.steps), 0);
  assert.deepEqual(recorded.findings, []);
  assert.ok(
    recorded.comments[0]!.startsWith(`**Agent review by openai/${CODEX_MODEL}: approved.**`)
  );
});

test('a request for changes exits 3 and writes the findings for the implementer', async () => {
  const recorded = reviewSteps([CHANGES]);
  assert.equal(await reviewPullRequest(request(['src/core/policy.ts']), recorded.steps), 3);
  assert.equal(recorded.findings.length, 1);
  assert.match(recorded.findings[0]!, /src\/flag\.ts:3 drops the value\./);
  assert.doesNotMatch(recorded.findings[0]!, /<verdict>/);
});

test('a reviewer that gives no verdict exits 1', async () => {
  const recorded = reviewSteps([undefined]);
  assert.equal(await reviewPullRequest(request(['src/core/policy.ts']), recorded.steps), 1);
  assert.deepEqual(recorded.comments, []);
});

test('a diff to schema/ runs two reviews, on Codex and then on Claude', async () => {
  const recorded = reviewSteps([APPROVE, APPROVE]);
  assert.equal(await reviewPullRequest(request(['schema/policy.schema.json']), recorded.steps), 0);
  assert.equal(recorded.runs.length, 2);
  assert.match(recorded.runs[0]!.command, /^codex exec /);
  assert.match(recorded.runs[1]!.command, /^claude /);
  assert.equal(recorded.runs[1]!.logPath, '.sandcastle/logs/review-pr-80-claude.log');
  assert.equal(recorded.comments.length, 2);
});

test('the CLI and the factory get the second review too', async () => {
  for (const file of [
    'src/cli/render.ts',
    'test/__snapshots__/cli-bin.test.ts.snap',
    '.sandcastle/factory.ts',
  ]) {
    const recorded = reviewSteps([APPROVE, APPROVE]);
    await reviewPullRequest(request(['README.md', file]), recorded.steps);
    assert.equal(recorded.runs.length, 2, file);
  }
});

test('one request for changes of the two blocks the merge, whichever reviewer makes it', async () => {
  for (const verdicts of [
    [CHANGES, APPROVE],
    [APPROVE, CHANGES],
  ]) {
    const recorded = reviewSteps(verdicts);
    assert.equal(
      await reviewPullRequest(request(['schema/policy.schema.json']), recorded.steps),
      3
    );
    assert.equal(recorded.runs.length, 2);
    assert.equal(recorded.findings.length, 1);
  }
});

test('the findings of both reviewers reach the implementer, each under its model', async () => {
  const recorded = reviewSteps([CHANGES, CHANGES]);
  assert.equal(await reviewPullRequest(request(['schema/policy.schema.json']), recorded.steps), 3);
  assert.ok(
    recorded.findings[0]!.includes(`## Findings from the reviewer on openai/${CODEX_MODEL}`)
  );
  assert.ok(recorded.findings[0]!.includes('## Findings from the reviewer on anthropic/opus'));
});

test('a second reviewer that cannot run fails the review even after an approval', async () => {
  const recorded = reviewSteps([APPROVE, undefined]);
  assert.equal(await reviewPullRequest(request(['.sandcastle/review.ts']), recorded.steps), 1);
});

test('a reviewer that changes the worktree fails the review, even when it approves', async () => {
  const recorded = reviewSteps([APPROVE], true);
  assert.equal(await reviewPullRequest(request(['src/core/policy.ts']), recorded.steps), 1);
  assert.ok(
    recorded.log.some((line) =>
      line.includes('changed files in the issue-80 worktree, which it must never do')
    )
  );
  assert.equal(recorded.comments.length, 0);
});

test('the sandbox installs with npm ci, which leaves the lockfile alone', () => {
  const options = reviewRunOptions(request([]), codexReviewer(CODEX_MODEL), () => {});
  assert.deepEqual(options.hooks?.sandbox?.onSandboxReady, [
    { command: 'npm ci', timeoutMs: 300_000 },
  ]);
});
