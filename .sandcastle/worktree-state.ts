import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The state of a worktree whose files match its commit, or that does not exist. */
export const CLEAN = "clean";

/**
 * The host path of the worktree Sandcastle checks a branch out in.
 * @param repository The repository's top-level directory.
 * @param branch The branch's name.
 * @returns The worktree's path.
 */
export function reviewWorktreePath(repository: string, branch: string): string {
  return join(repository, ".sandcastle", "worktrees", branch.replaceAll("/", "-"));
}

/**
 * The state of the files in a worktree: {@link CLEAN} when they match its
 * commit, otherwise the hash of a tree holding every file git would track,
 * untracked ones included and ignored ones left out. A missing worktree counts
 * as clean, because Sandcastle removes a worktree that a run left clean. The
 * tree is built in a temporary index, so the worktree's own index and files
 * are left as they are.
 * @param worktree The worktree's path.
 * @returns {@link CLEAN}, or the tree's hash.
 */
export function worktreeState(worktree: string): string {
  if (!existsSync(worktree)) return CLEAN;
  const scratch = mkdtempSync(join(tmpdir(), "worktree-state-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") };
  const git = (args: string[]) => execFileSync("git", args, { cwd: worktree, env, encoding: "utf8" }).trim();
  try {
    git(["read-tree", "HEAD"]);
    git(["add", "--all"]);
    const tree = git(["write-tree"]);
    return tree === git(["rev-parse", "HEAD^{tree}"]) ? CLEAN : tree;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
