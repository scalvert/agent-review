// The git adapter: the core's git interface, backed by the git command.
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';

// Why a git repository inside a work directory must be kept, as reasons for
// gc: uncommitted or untracked files, commits on no remote, or stashes. An
// empty list means everything in it can be fetched again. If git cannot
// read the repository, it is kept: an unknown state is not a clean one.
// --no-optional-locks stops git status from refreshing the index on disk:
// that write would count as new activity in the directory, so checking it
// would reset its idle time and make gc see it as changed.
/**
 * Why gc must keep a git repository in a work directory.
 * @param {string} directory The repository's directory.
 * @returns {{ code: string, message: string }[]} The reasons to keep it; empty when nothing would be lost.
 */
export function repoWorkState(directory) {
  const git = (gitArguments) =>
    execFileSync('git', ['--no-optional-locks', '-C', directory, ...gitArguments], {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const reasons = [];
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
        message: `git cannot read it (${
          String(error.stderr ?? error.message)
            .trim()
            .split('\n', 1)[0]
        })`,
      },
    ];
  }
  return reasons;
}

// git peels a revision to the commit it names with this suffix.
const PEEL_TO_COMMIT = '^{commit}';

/**
 * The core's git interface for the repository at cwd.
 * @param {string} cwd The repository's directory.
 * @returns {any} The adapter: resolveCommit, readFile, defaultTarget, mergeBase and changedPaths.
 */
export function gitAdapter(cwd) {
  const git = (gitArguments) =>
    execFileSync('git', ['-C', cwd, ...gitArguments], {
      maxBuffer: 256 << 20,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const text = (gitArguments) =>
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
  };
}
