// From agent-review to ptal on the command line: the older environment
// variables and policy file still work, each with one warning; the state
// directory is copied once; and ptal migrate stages the policy file's
// rename. Every test runs in process with its own environment, a temporary
// home directory and temporary repositories.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../src/cli/run.ts';
import { gitRepository, stateRoot } from './helpers.ts';

const K = ['--repo', 'acme/widgets', '--key', '7'];

/**
 * Runs the command line in process.
 * @param argv The arguments.
 * @param environment The whole environment the command sees.
 * @returns The exit code, stdout and the stderr lines.
 */
function ptal(argv: string[], environment: Record<string, string | undefined>) {
  let stdout = '';
  let stderr = '';
  const code = main(argv, {
    env: environment,
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
  });
  return {
    code,
    stdout,
    stderr,
    warnings: stderr.split('\n').filter((l) => l.includes('warning')),
  };
}

const home = () => mkdtempSync(path.join(tmpdir(), 'home-'));

test('PTAL_ACTOR is read, and AGENT_REVIEW_ACTOR is read in its place with one warning', () => {
  const repository = gitRepository();
  const start = (environment: Record<string, string>) =>
    ptal(
      [
        'review',
        'start',
        ...K,
        '--head',
        'feature',
        '--state',
        stateRoot(),
        '--cwd',
        repository.dir,
        '--json',
      ],
      environment
    );

  const current = start({ PTAL_ACTOR: 'agent:new' });
  assert.equal(current.code, 0, current.stderr);
  assert.deepEqual(current.warnings, []);

  const old = start({ AGENT_REVIEW_ACTOR: 'agent:old' });
  assert.equal(old.code, 0, old.stderr);
  assert.equal(old.warnings.length, 1);
  assert.match(String(old.warnings[0]), /AGENT_REVIEW_ACTOR is an old name: set PTAL_ACTOR/);

  const both = start({ PTAL_ACTOR: 'agent:new', AGENT_REVIEW_ACTOR: 'agent:old' });
  assert.deepEqual(both.warnings, [], 'the new name wins, and the old one is not mentioned');

  const none = start({});
  assert.equal(none.code, 2);
  assert.match(none.stderr, /--actor is required.*PTAL_ACTOR/);
});

test('a repository that has not migrated: agent-review.json is trusted, with one warning to run ptal migrate', () => {
  const repository = gitRepository(
    { version: 1, review: { minReviewers: 3 } },
    undefined,
    'agent-review.json'
  );
  const state = stateRoot();
  const r = ptal(
    [
      'review',
      'start',
      ...K,
      '--head',
      'feature',
      '--state',
      state,
      '--cwd',
      repository.dir,
      '--json',
    ],
    { PTAL_ACTOR: 'agent:test' }
  );
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.warnings.length, 1);
  assert.match(String(r.warnings[0]), /read agent-review\.json at main.*run ptal migrate/);
  const status = ptal(['review', 'status', ...K, '--state', state, '--json'], {});
  const round = JSON.parse(status.stdout).rounds[1];
  assert.equal(round.policy.source.path, 'agent-review.json');
  assert.equal(round.plan.requirements.minReviewers, 3);

  const check = ptal(
    ['policy', 'check', '--target', 'main', '--head', 'feature', '--cwd', repository.dir, '--json'],
    {}
  );
  assert.equal(check.code, 0, check.stderr);
  assert.equal(check.warnings.length, 1, 'one warning, even though the policy is read twice');
});

test('with both policy files, ptal.json is trusted, and a warning says agent-review.json is ignored', () => {
  const repository = gitRepository({ version: 1, review: { minReviewers: 2 } });
  repository.git('checkout', '-q', 'main');
  repository.write(
    'agent-review.json',
    JSON.stringify({ version: 1, review: { minReviewers: 5 } })
  );
  repository.commit('the old file too');
  const r = ptal(
    ['policy', 'check', '--target', 'main', '--head', 'main', '--cwd', repository.dir, '--json'],
    {}
  );
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.source.path, 'ptal.json');
  assert.equal(out.policy.review.minReviewers, 2);
  assert.equal(r.warnings.length, 1);
  assert.match(
    String(r.warnings[0]),
    /agent-review\.json at main is ignored, as ptal\.json is there too/
  );
});

test('the state directory is copied on the first run, and the command runs against the copy', () => {
  const h = home();
  const repository = gitRepository();
  const old = path.join(h, '.local/state/agent-reviews');
  // A review recorded under the old name.
  const first = ptal(
    ['review', 'start', ...K, '--head', 'feature', '--cwd', repository.dir, '--json'],
    {
      AGENT_REVIEWS_STATE_DIR: old,
      PTAL_ACTOR: 'agent:test',
    }
  );
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.warnings.length, 1);
  assert.match(String(first.warnings[0]), /AGENT_REVIEWS_STATE_DIR is an old name/);
  const events = readFileSync(path.join(old, 'v2/acme/widgets/7/events.jsonl'));

  const status = ptal(['review', 'status', ...K, '--json'], { HOME: h });
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).round, 1, 'the copied review is read');
  assert.match(status.stderr, /copied the reviews in .*agent-reviews/);
  const ptalRoot = path.join(h, '.local/state/ptal');
  assert.ok(existsSync(path.join(ptalRoot, 'migrated-from.json')));
  assert.deepEqual(readFileSync(path.join(old, 'v2/acme/widgets/7/events.jsonl')), events);

  const again = ptal(['review', 'status', ...K, '--json'], { HOME: h });
  assert.equal(again.stderr, '', 'the second run copies nothing and says nothing');
});

test('a failed copy exits non-zero with the reason, and leaves no new directory', () => {
  const h = home();
  const old = path.join(h, '.local/state/agent-reviews');
  mkdirSync(path.join(old, 'v2'), { recursive: true });
  // A stray file in the new directory stops the copy.
  const ptalRoot = path.join(h, '.local/state/ptal');
  mkdirSync(ptalRoot, { recursive: true });
  writeFileSync(path.join(ptalRoot, 'stray'), 'x');
  const r = ptal(['review', 'status', ...K, '--json'], { HOME: h });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /already holds other files/);
  assert.equal(existsSync(path.join(ptalRoot, 'migrated-from.json')), false);
});

/**
 * Runs ptal migrate in a directory.
 * @param cwd The directory.
 * @returns The exit code, the parsed output or error, and stderr.
 */
function migrate(cwd: string) {
  const r = ptal(['migrate', '--cwd', cwd, '--json'], {});
  return { ...r, json: JSON.parse(r.code === 0 ? r.stdout : r.stderr) };
}

test('ptal migrate stages the rename with git mv, and commits nothing', () => {
  const repository = gitRepository({ version: 1 }, undefined, 'agent-review.json');
  const head = repository.git('rev-parse', 'HEAD');
  mkdirSync(path.join(repository.dir, 'src/deep'), { recursive: true });
  const r = migrate(path.join(repository.dir, 'src/deep'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.from, 'agent-review.json');
  assert.equal(r.json.to, 'ptal.json');
  assert.equal(r.json.committed, false);
  assert.equal(repository.git('status', '--porcelain'), 'R  agent-review.json -> ptal.json');
  assert.equal(repository.git('rev-parse', 'HEAD'), head, 'nothing is committed');
});

test('ptal migrate refuses, with a reason, when ptal.json exists', () => {
  const repository = gitRepository({ version: 1 }, undefined, 'agent-review.json');
  repository.write('ptal.json', '{"version":1}\n');
  const r = migrate(repository.dir);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.reasons[0].code, 'target-exists');
  assert.match(r.json.error.message, /ptal\.json already exists/);
  assert.match(repository.git('status', '--porcelain'), /^\?\? ptal\.json$/m);
});

test('ptal migrate refuses, with a reason, when there is no agent-review.json', () => {
  const r = migrate(gitRepository(null).dir);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.reasons[0].code, 'no-policy-file');
});

test('ptal migrate refuses, with a reason, when agent-review.json is not tracked', () => {
  const repository = gitRepository(null);
  repository.write('agent-review.json', '{"version":1}\n');
  const r = migrate(repository.dir);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.reasons[0].code, 'not-tracked');
  assert.ok(
    existsSync(path.join(repository.dir, 'agent-review.json')),
    'the file is left where it was'
  );
});

test('ptal migrate refuses, with a reason, outside a git repository', () => {
  const outside = mkdtempSync(path.join(tmpdir(), 'not-git-'));
  const r = migrate(outside);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.reasons[0].code, 'not-a-repository');
});

test('ptal migrate refuses, with a reason, when git mv fails', () => {
  const repository = gitRepository({ version: 1 }, undefined, 'agent-review.json');
  // An index lock makes every git write fail.
  writeFileSync(path.join(repository.dir, '.git/index.lock'), '');
  const r = migrate(repository.dir);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.reasons[0].code, 'git-mv-failed');
  assert.match(r.json.error.reasons[0].message, /index\.lock/);
  rmSync(path.join(repository.dir, '.git/index.lock'));
  assert.ok(existsSync(path.join(repository.dir, 'agent-review.json')));
  assert.equal(repository.git('status', '--porcelain'), '');
});

test('ptal migrate refuses, with a reason, when agent-review.json is deleted in the working tree', () => {
  const repository = gitRepository({ version: 1 }, undefined, 'agent-review.json');
  rmSync(path.join(repository.dir, 'agent-review.json'));
  const r = migrate(repository.dir);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.reasons[0].code, 'deleted');
  assert.equal(
    execFileSync('git', ['-C', repository.dir, 'diff', '--cached', '--name-only'], {
      encoding: 'utf8',
    }),
    ''
  );
});
