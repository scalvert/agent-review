// The git adapter: the core's git interface, backed by the git command.
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { GitAdapter } from '../core/git.ts';
import type { RepositoryProblem } from '../core/workflow/workdirs.ts';

/**
 * What a failed child process said: its stderr, else the error's message.
 * @param error What execFileSync threw.
 * @returns The stderr or the message; undefined when there is neither.
 */
export function processOutput(error: unknown): unknown {
  if (error === null || typeof error !== 'object') return undefined;
  if ('stderr' in error && error.stderr !== undefined && error.stderr !== null) return error.stderr;
  return 'message' in error ? error.message : undefined;
}

// Why a git repository inside a work directory must be kept, as reasons for
// gc: uncommitted or untracked files, commits on no remote, or stashes. An
// empty list means everything in it can be fetched again. If git cannot
// read the repository, it is kept: an unknown state is not a clean one.
// --no-optional-locks stops git status from refreshing the index on disk:
// that write would count as new activity in the directory, so checking it
// would reset its idle time and make gc see it as changed.
/**
 * Why gc must keep a git repository in a work directory.
 * @param directory The repository's directory.
 * @returns The reasons to keep it; empty when nothing would be lost.
 */
export function repositoryWorkState(directory: string): RepositoryProblem[] {
  const git = (gitArguments: string[]): string =>
    execFileSync('git', ['--no-optional-locks', '-C', directory, ...gitArguments], {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const reasons: RepositoryProblem[] = [];
  try {
    const changed = git(['status', '--porcelain', '--untracked-files=normal'])
      .split('\n')
      .filter(Boolean).length;
    if (changed)
      reasons.push({
        code: 'git-uncommitted',
        message: `${changed} uncommitted or untracked ${changed === 1 ? 'path' : 'paths'}`,
      });
    let hasHead = true;
    try {
      git(['rev-parse', '--verify', '--quiet', 'HEAD']);
    } catch {
      hasHead = false;
    }
    if (hasHead) {
      // A clone takes its branches with it, so a commit on any of them that
      // no remote has would be lost. A linked worktree (.git is a file)
      // leaves its branches in the main repository, so only commits that
      // nothing but its HEAD reaches would be lost.
      const linked = lstatSync(path.join(directory, '.git')).isFile();
      const range = linked
        ? ['HEAD', '--not', '--remotes', '--branches']
        : ['HEAD', '--branches', '--not', '--remotes'];
      const unpushed = Number(git(['rev-list', '--count', ...range]).trim());
      if (unpushed)
        reasons.push({
          code: 'git-unpushed',
          message: `${unpushed} ${unpushed === 1 ? 'commit' : 'commits'} on no remote${linked ? ' or branch' : ''}`,
        });
    }
    const stashes = git(['stash', 'list']).split('\n').filter(Boolean).length;
    if (stashes)
      reasons.push({
        code: 'git-stashed',
        message: `${stashes} ${stashes === 1 ? 'stash' : 'stashes'}`,
      });
  } catch (error) {
    return [
      {
        code: 'git-unreadable',
        message: `git cannot read it (${String(processOutput(error)).trim().split('\n', 1)[0]})`,
      },
    ];
  }
  return reasons;
}

// git peels a revision to the commit it names with this suffix.
const PEEL_TO_COMMIT = '^{commit}';

/**
 * The core's git interface, plus the remote's default branch.
 */
export interface LocalGit extends GitAdapter {
  /**
   * The remote's default branch, such as origin/main, if it is known.
   * @param remote The remote's name; origin when omitted.
   * @returns The branch, or null when it is not known.
   */
  defaultTarget(remote?: string): string | null;
  /**
   * A remote's fetch URL, if the remote exists.
   * @param remote The remote's name; origin when omitted.
   * @returns The URL, or null when there is no such remote.
   */
  remoteUrl(remote?: string): string | null;
  /**
   * The lines each file adds or changes between two commits, by their
   * number in the newer file. A deleted file has none.
   * @param base The commit before.
   * @param head The commit after.
   * @returns The changed lines, by path.
   */
  changedLines(base: string, head: string): Map<string, Set<number>>;
}

/**
 * The lines a unified diff with no context adds, by path in the newer file.
 * @param diff The output of git diff -U0.
 * @returns The added lines, by path.
 */
export function addedLines(diff: string): Map<string, Set<number>> {
  const lines = new Map<string, Set<number>>();
  let current: Set<number> | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      // git writes "+++ b/<path>", or /dev/null for a deleted file. With
      // core.quotePath off, a path is written as it is.
      const target = line.slice(4);
      current = target.startsWith('b/') ? new Set() : null;
      if (current) lines.set(target.slice(2), current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || !current) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let n = start; n < start + count; n += 1) current.add(n);
  }
  return lines;
}

/**
 * The core's git interface for the repository at cwd.
 * @param cwd The repository's directory.
 * @returns The adapter: resolveCommit, readFile, defaultTarget, mergeBase and changedPaths.
 */
export function gitAdapter(cwd: string): LocalGit {
  const git = (gitArguments: string[]): Buffer =>
    execFileSync('git', ['-C', cwd, ...gitArguments], {
      maxBuffer: 256 << 20,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const text = (gitArguments: string[]): string =>
    execFileSync('git', ['-C', cwd, ...gitArguments], {
      encoding: 'utf8',
      maxBuffer: 256 << 20,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  return {
    resolveCommit(reference) {
      try {
        return text([
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${reference}${PEEL_TO_COMMIT}`,
        ]).trim();
      } catch {
        throw new Error(`git: ${JSON.stringify(reference)} is not a commit in ${cwd}`);
      }
    },
    readFile(commit, path) {
      // Absent is not an error; anything else is.
      try {
        git(['cat-file', '-e', `${commit}:${path}`]);
      } catch {
        return null;
      }
      return git(['cat-file', 'blob', `${commit}:${path}`]);
    },
    // The remote's default branch, such as origin/main, if it is known.
    defaultTarget(remote = 'origin') {
      try {
        return text(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`]).trim() || null;
      } catch {
        return null;
      }
    },
    remoteUrl(remote = 'origin') {
      try {
        return text(['remote', 'get-url', remote]).trim() || null;
      } catch {
        return null;
      }
    },
    mergeBase(a, b) {
      return text(['merge-base', a, b]).trim();
    },
    // Paths changed between two commits, as git stores them (-z, so names
    // that git would quote come back unquoted).
    changedPaths(base, head) {
      return text(['diff', '--name-only', '--no-renames', '-z', base, head])
        .split('\0')
        .filter(Boolean);
    },
    changedLines(base, head) {
      return addedLines(
        text([
          '-c',
          'core.quotePath=false',
          'diff',
          '-U0',
          '--no-color',
          '--no-ext-diff',
          '--no-renames',
          base,
          head,
        ])
      );
    },
  };
}
