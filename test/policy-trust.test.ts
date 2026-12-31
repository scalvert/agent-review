// Trusted policy against real git repositories.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  LEGACY_FILE,
  LEGACY_IGNORED,
  NOT_JSON,
  POLICY_CHANGE,
  POLICY_INVALID,
  sha256,
  trustedPolicy,
} from '../src/index.ts';
import type { PolicyError } from '../src/index.ts';
import { gitAdapter } from '../src/adapters/git.ts';
import type { GitRepository } from './helpers.ts';

/**
 * An empty git repository on main, with helpers to change it.
 * @returns The repository and its helpers.
 */
function repository(): Omit<GitRepository, 'head'> {
  const directory = mkdtempSync(path.join(tmpdir(), 'trust-'));
  const git = (...gitArguments: string[]): string =>
    execFileSync(
      'git',
      [
        '-C',
        directory,
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        ...gitArguments,
      ],
      { encoding: 'utf8' }
    ).trim();
  git('init', '-q', '-b', 'main');
  const write = (file: string, text: string): void => {
    mkdirSync(path.join(directory, file, '..'), { recursive: true });
    writeFileSync(path.join(directory, file), text);
  };
  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { dir: directory, git, write, commit, adapter: gitAdapter(directory) };
}

const policy = (object: unknown): string => `${JSON.stringify(object, null, 2)}\n`;

test("a change that weakens the policy is reviewed under the target branch's policy, and goes to a person", () => {
  const r = repository();
  r.write('ptal.json', policy({ version: 1, independence: { minFamilies: 2 } }));
  r.commit('policy');
  r.git('checkout', '-q', '-b', 'weaken');
  r.write('ptal.json', policy({ version: 1, independence: { minFamilies: 1 } }));
  r.write('src/a.js', '1\n');
  const head = r.commit('weaken the policy');
  const t = trustedPolicy({ git: r.adapter, targetRef: 'main', head });
  assert.equal(t.trusted.policy.independence.minFamilies, 2);
  assert.equal(t.trusted.source.kind, 'repo');
  assert.equal(t.trusted.source.ref, 'main');
  assert.equal(t.trusted.source.commit, r.git('rev-parse', 'main'));
  assert.equal(t.proposed?.valid, true);
  assert.equal(t.proposed?.deleted, false);
  assert.deepEqual(
    t.escalations.map((escalation) => escalation.code),
    [POLICY_CHANGE]
  );
});

test('deleting the policy file does not remove it from the review', () => {
  const r = repository();
  r.write('ptal.json', policy({ version: 1, review: { minDepth: 'deep' } }));
  r.commit('policy');
  r.git('checkout', '-q', '-b', 'delete');
  rmSync(path.join(r.dir, 'ptal.json'));
  const head = r.commit('delete the policy');
  const t = trustedPolicy({ git: r.adapter, targetRef: 'main', head });
  assert.equal(t.trusted.policy.review.minDepth, 'deep');
  assert.equal(t.proposed?.deleted, true);
  assert.match(String(t.escalations[0]?.message), /deletes ptal\.json/);
});

test('a policy tightened on the target after the change branched still applies', () => {
  const r = repository();
  r.write('ptal.json', policy({ version: 1 }));
  r.commit('loose policy');
  r.git('checkout', '-q', '-b', 'feature');
  r.write('src/a.js', '1\n');
  const head = r.commit('feature work');
  r.git('checkout', '-q', 'main');
  r.write('ptal.json', policy({ version: 1, review: { minReviewers: 3 } }));
  r.commit('tighten policy');
  const t = trustedPolicy({ git: r.adapter, targetRef: 'main', head });
  assert.equal(t.trusted.policy.review.minReviewers, 3, "the tip's policy, not the merge base's");
  assert.equal(
    t.proposed?.digest,
    sha256(policy({ version: 1 })),
    'the head still has the old, looser file'
  );
  assert.equal(
    t.escalations.length,
    1,
    "the head's copy differs from the tip's, so a person looks"
  );
});

test('an unchanged policy needs no person, and no file means the safe defaults', () => {
  const r = repository();
  r.write('README.md', 'hi\n');
  r.commit('no policy');
  r.git('checkout', '-q', '-b', 'docs');
  r.write('README.md', 'hello\n');
  const head = r.commit('docs');
  const t = trustedPolicy({ git: r.adapter, targetRef: 'main', head });
  assert.equal(t.trusted.source.kind, 'default');
  assert.equal(t.trusted.policy.actions.post, false);
  assert.equal(t.proposed, null);
  assert.deepEqual(t.escalations, []);
});

test('an invalid policy on the target branch is an error, not a fallback to defaults', () => {
  const r = repository();
  r.write('ptal.json', '{ not json');
  const head = r.commit('broken policy');
  assert.throws(
    () => trustedPolicy({ git: r.adapter, targetRef: 'main', head }),
    (error: PolicyError) => error.code === NOT_JSON && /at [0-9a-f]{12}/.test(error.message)
  );
  r.write('ptal.json', policy({ version: 1, review: { minReviewers: 'two' } }));
  const head2 = r.commit('invalid policy');
  assert.throws(
    () => trustedPolicy({ git: r.adapter, targetRef: 'main', head: head2 }),
    (error: PolicyError) => error.code === POLICY_INVALID
  );
});

test('an invalid policy proposed by the change is reported, and the trusted one still applies', () => {
  const r = repository();
  r.write('ptal.json', policy({ version: 1 }));
  r.commit('policy');
  r.git('checkout', '-q', '-b', 'bad');
  r.write('ptal.json', policy({ version: 9 }));
  const head = r.commit('bad policy');
  const t = trustedPolicy({ git: r.adapter, targetRef: 'main', head });
  assert.equal(t.proposed?.valid, false);
  assert.match(String(t.proposed?.errors[0]?.message), /version 9 is not supported/);
  assert.equal(t.trusted.version, 1);
});

test('a repository that has not migrated: agent-review.json is read, with a warning to run ptal migrate', () => {
  const r = repository();
  r.write('agent-review.json', policy({ version: 1, review: { minReviewers: 3 } }));
  r.commit('legacy policy');
  r.git('checkout', '-q', '-b', 'feature');
  r.write('src/a.js', '1\n');
  const head = r.commit('feature');
  const warned: string[] = [];
  const t = trustedPolicy({
    git: r.adapter,
    targetRef: 'main',
    head,
    warn: (w) => {
      warned.push(w.code);
    },
  });
  assert.equal(t.trusted.policy.review.minReviewers, 3);
  assert.equal(t.trusted.source.path, 'agent-review.json');
  assert.deepEqual(warned, [LEGACY_FILE]);
  assert.match(String(t.trusted.warnings[0]?.message), /run ptal migrate/);
  assert.deepEqual(t.escalations, [], 'the head has the same legacy file');
});

test('with both policy files, ptal.json is trusted and agent-review.json is ignored, with a warning', () => {
  const r = repository();
  r.write('ptal.json', policy({ version: 1, review: { minReviewers: 2 } }));
  r.write('agent-review.json', policy({ version: 1, review: { minReviewers: 5 } }));
  const head = r.commit('both');
  const warned: string[] = [];
  const t = trustedPolicy({
    git: r.adapter,
    targetRef: 'main',
    head,
    warn: (w) => {
      warned.push(w.message);
    },
  });
  assert.equal(t.trusted.policy.review.minReviewers, 2);
  assert.equal(t.trusted.source.path, 'ptal.json');
  assert.equal(warned.length, 1);
  assert.match(String(warned[0]), /agent-review\.json at main is ignored/);
  assert.deepEqual(
    t.trusted.warnings.map((w) => w.code),
    [LEGACY_IGNORED]
  );
});

test('with only ptal.json there is no warning', () => {
  const r = repository();
  r.write('ptal.json', policy({ version: 1 }));
  const head = r.commit('policy');
  const warned: string[] = [];
  const t = trustedPolicy({
    git: r.adapter,
    targetRef: 'main',
    head,
    warn: (w) => {
      warned.push(w.code);
    },
  });
  assert.deepEqual(warned, []);
  assert.deepEqual(t.trusted.warnings, []);
});

test('a change that renames agent-review.json to ptal.json goes to a person', () => {
  const r = repository();
  r.write('agent-review.json', policy({ version: 1 }));
  r.commit('legacy policy');
  r.git('checkout', '-q', '-b', 'migrate');
  r.git('mv', 'agent-review.json', 'ptal.json');
  const head = r.commit('migrate');
  const t = trustedPolicy({ git: r.adapter, targetRef: 'main', head });
  assert.equal(t.trusted.source.path, 'agent-review.json');
  assert.equal(t.proposed?.path, 'ptal.json');
  assert.equal(t.proposed?.deleted, false);
  assert.match(
    String(t.escalations[0]?.message),
    /moves the policy from agent-review\.json to ptal\.json/
  );
});

test('a change that adds ptal.json beside agent-review.json goes to a person', () => {
  const r = repository();
  r.write('agent-review.json', policy({ version: 1, review: { minReviewers: 3 } }));
  r.commit('legacy policy');
  r.git('checkout', '-q', '-b', 'shadow');
  r.write('ptal.json', policy({ version: 1, review: { minReviewers: 1 } }));
  const head = r.commit('shadow the policy');
  const t = trustedPolicy({ git: r.adapter, targetRef: 'main', head });
  assert.equal(t.trusted.policy.review.minReviewers, 3, 'the target still has only the old file');
  assert.equal(t.escalations[0]?.code, POLICY_CHANGE);
});

test('the git adapter: unknown refs fail, absent files are null, changed paths come back unquoted', () => {
  const r = repository();
  r.write('a.txt', '1\n');
  const base = r.commit('a');
  r.write('src/auth/café.js', '1\n');
  const head = r.commit('b');
  assert.throws(() => r.adapter.resolveCommit('nope'), /not a commit/);
  assert.equal(r.adapter.readFile(head, 'missing.json'), null);
  assert.deepEqual(r.adapter.changedPaths(base, head), ['src/auth/café.js']);
  assert.equal(r.adapter.mergeBase(base, head), base);
});
