// ptal migrate: renames a repository's policy file from agent-review.json to
// ptal.json with git mv, so the rename is staged for the owner to review and
// commit. It never commits, and it refuses with a reason when the rename
// cannot be done cleanly.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { processOutput } from '../adapters/git.ts';
import { LEGACY_POLICY_FILE, POLICY_FILE, REFUSED, WorkflowError } from '../index.ts';

/**
 * What ptal migrate did.
 */
export interface MigrateResult {
  renamed: true;
  from: string;
  to: string;
  repository: string;
  staged: true;
  committed: false;
}

/**
 * Refuses the migration with one reason.
 * @param code The reason's code.
 * @param message Why.
 */
function refuse(code: string, message: string): never {
  throw new WorkflowError(REFUSED, `the policy file was not renamed: ${message}`, [
    { code, message },
  ]);
}

/**
 * Stages the rename of agent-review.json to ptal.json at the top of the
 * repository that holds cwd.
 * @param cwd A directory in the repository.
 * @returns What was renamed.
 */
export function migratePolicyFile(cwd: string): MigrateResult {
  const git = (gitArguments: string[], directory = cwd): string =>
    execFileSync('git', ['-C', directory, ...gitArguments], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let top: string;
  try {
    top = git(['rev-parse', '--show-toplevel']).trim();
  } catch {
    refuse('not-a-repository', `${cwd} is not in a git working tree`);
  }
  if (!top) refuse('not-a-repository', `${cwd} is not in a git working tree`);
  const isTracked = (file: string): boolean => git(['ls-files', '--', file], top).trim() !== '';
  if (existsSync(path.join(top, POLICY_FILE)) || isTracked(POLICY_FILE))
    refuse('target-exists', `${POLICY_FILE} already exists in ${top}`);
  if (!isTracked(LEGACY_POLICY_FILE)) {
    if (existsSync(path.join(top, LEGACY_POLICY_FILE)))
      refuse(
        'not-tracked',
        `${LEGACY_POLICY_FILE} in ${top} is not tracked by git; add it, or rename it yourself`
      );
    refuse('no-policy-file', `there is no ${LEGACY_POLICY_FILE} in ${top}`);
  }
  if (!existsSync(path.join(top, LEGACY_POLICY_FILE)))
    refuse(
      'deleted',
      `${LEGACY_POLICY_FILE} is tracked but deleted in the working tree of ${top}; restore it first`
    );
  try {
    git(['mv', '--', LEGACY_POLICY_FILE, POLICY_FILE], top);
  } catch (error) {
    refuse('git-mv-failed', `git mv failed: ${String(processOutput(error)).trim()}`);
  }
  return {
    renamed: true,
    from: LEGACY_POLICY_FILE,
    to: POLICY_FILE,
    repository: top,
    staged: true,
    committed: false,
  };
}
