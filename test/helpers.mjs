// Shared fixtures: a git repository with a policy, and a state root.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitAdapter } from '../src/adapters/git.mjs';

const DEFAULT_POLICY = { version: 1 };

/**
 * A git repository with a policy on main and one commit on a feature branch.
 * @param {any} [policy] The policy to commit, or null for none.
 * @param {string} [directory] Where to create it: a new temporary directory unless given.
 * @returns {{ dir: string, git: (...gitArguments: string[]) => string, write: (file: string, text: string) => void, commit: (message: string) => string, head: string, adapter: any }} The repository, helpers to change it, and the feature head.
 */
export function gitRepo(
  policy = DEFAULT_POLICY,
  directory = mkdtempSync(path.join(tmpdir(), 'wf-repo-'))
) {
  mkdirSync(directory, { recursive: true });
  const git = (...gitArguments) =>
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
  const write = (file, text) => {
    mkdirSync(path.join(directory, file, '..'), { recursive: true });
    writeFileSync(path.join(directory, file), text);
  };
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  if (policy) write('agent-review.json', `${JSON.stringify(policy, null, 2)}\n`);
  write('src/a.js', '1\n');
  commit('base');
  git('checkout', '-q', '-b', 'feature');
  write('src/a.js', '2\n');
  const head = commit('change');
  return { dir: directory, git, write, commit, head, adapter: gitAdapter(directory) };
}

export const stateRoot = () => mkdtempSync(path.join(tmpdir(), 'wf-state-'));

export const finding = (n, extra = {}) => ({
  title: `finding ${n}`,
  file: `src/f${n}.js`,
  line: n,
  precondition: 'p',
  scenario: 's',
  evidence: 'e',
  ...extra,
});
