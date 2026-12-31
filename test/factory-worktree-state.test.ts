// The worktree state the review compares before and after each reviewer's
// run, read from a real git repository in a temporary directory.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLEAN, reviewWorktreePath, worktreeState } from '../.sandcastle/worktree-state.ts';

/**
 * A repository with one commit, a tracked file and an ignored directory.
 * @returns The repository's path.
 */
function repository(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'worktree-state-'));
  const git = (...arguments_: string[]) => execFileSync('git', arguments_, { cwd: directory });
  git('init', '--quiet');
  writeFileSync(path.join(directory, 'file.txt'), 'one\n');
  writeFileSync(path.join(directory, '.gitignore'), 'node_modules/\n');
  git('add', '--all');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'first'
  );
  return directory;
}

describe('worktreeState', () => {
  it('is clean for a worktree that matches its commit, or that does not exist', () => {
    const directory = repository();
    expect(worktreeState(directory)).toBe(CLEAN);
    expect(worktreeState(path.join(directory, 'missing'))).toBe(CLEAN);
  });

  it('ignores files that git ignores', () => {
    const directory = repository();
    mkdirSync(path.join(directory, 'node_modules'));
    writeFileSync(path.join(directory, 'node_modules', 'package.json'), '{}');
    expect(worktreeState(directory)).toBe(CLEAN);
  });

  it('changes when a file is edited, added or removed', () => {
    const directory = repository();
    writeFileSync(path.join(directory, 'file.txt'), 'two\n');
    const edited = worktreeState(directory);
    writeFileSync(path.join(directory, 'new.txt'), 'new\n');
    const added = worktreeState(directory);
    rmSync(path.join(directory, 'new.txt'));
    rmSync(path.join(directory, 'file.txt'));
    const removed = worktreeState(directory);
    expect(new Set([CLEAN, edited, added, removed]).size).toBe(4);
  });

  it('leaves the worktree and its index as they were', () => {
    const directory = repository();
    writeFileSync(path.join(directory, 'new.txt'), 'new\n');
    const status = () =>
      execFileSync('git', ['status', '--porcelain'], { cwd: directory, encoding: 'utf8' });
    const before = status();
    worktreeState(directory);
    expect(status()).toBe(before);
    expect(before).toBe('?? new.txt\n');
  });
});

describe('reviewWorktreePath', () => {
  it('is where Sandcastle checks the branch out', () => {
    expect(reviewWorktreePath('/repo', 'fix/thing')).toBe('/repo/.sandcastle/worktrees/fix-thing');
  });
});
