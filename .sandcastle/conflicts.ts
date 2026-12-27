import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptResult } from "./recovery.ts";

/**
 * What the factory does when main moves while a pull request is in review.
 * Before the merge, it rebases the branch onto main. A rebase that applies
 * cleanly goes through CI again and merges. A rebase that conflicts goes to the
 * implementer, who replays the work onto main in the sandbox, and the result
 * goes through review and CI again. The decisions take every step that touches
 * GitHub or an agent as an injected function, so the tests can check them
 * without `gh`.
 */

/**
 * How many times one attempt brings its branch up to date before it gives up.
 * Main moves only when something else merges, so a branch that is still
 * behind after this many rounds is racing a person, who should decide.
 */
export const MAX_BRANCH_UPDATES = 3;

/** How a rebase of a pull request's branch onto main went. */
export type BranchUpdate =
  /** The branch already holds main's head, so there was nothing to rebase. */
  | { outcome: "current" }
  /** The branch was behind and its commits applied cleanly on top of main. */
  | { outcome: "rebased"; head: string }
  /** Its commits conflict with main in these files, and the branch is unchanged. */
  | { outcome: "conflict"; files: string[] };

/**
 * Rebases a commit onto a base in a temporary worktree, which it always
 * removes, so the caller's checkout and any rebase it has in progress stay as
 * they were. It never pushes.
 * @param repository A directory inside the git repository.
 * @param head The commit to rebase: the pull request's head.
 * @param base The ref to rebase onto, such as `origin/main`.
 * @returns Whether the branch was current, the rebased head, or the files that conflict.
 */
export function rebaseOnto(repository: string, head: string, base: string): BranchUpdate {
  const git = (cwd: string, gitArguments: string[]) => execFileSync("git", ["-C", cwd, ...gitArguments], { encoding: "utf8", stdio: "pipe" }).trim();
  if (spawnSync("git", ["-C", repository, "merge-base", "--is-ancestor", base, head]).status === 0) return { outcome: "current" };
  const worktree = mkdtempSync(join(tmpdir(), "factory-rebase-"));
  try {
    git(repository, ["worktree", "add", "--quiet", "--detach", worktree, head]);
    const rebase = spawnSync("git", ["-C", worktree, "rebase", "--quiet", base], { encoding: "utf8" });
    if (rebase.status === 0) return { outcome: "rebased", head: git(worktree, ["rev-parse", "HEAD"]) };
    const files = git(worktree, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
    spawnSync("git", ["-C", worktree, "rebase", "--abort"], { stdio: "ignore" });
    if (files.length === 0) throw new Error(`rebasing ${head} onto ${base} failed without a conflict: ${rebase.stderr.trim()}`);
    return { outcome: "conflict", files };
  } finally {
    spawnSync("git", ["-C", repository, "worktree", "remove", "--force", worktree], { stdio: "ignore" });
    rmSync(worktree, { recursive: true, force: true });
  }
}

/**
 * The files of a conflict as a list for a sentence.
 * @param files The conflicting files' paths.
 * @returns The paths in backticks, such as `` `a`, `b` and `c` ``.
 */
export function fileList(files: string[]): string {
  const quoted = files.map((file) => `\`${file}\``);
  return quoted.length > 1 ? `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}` : quoted.join("");
}

/**
 * The task the implementer gets when its pull request conflicts with main. The
 * factory has already pointed the branch at main, so the implementer replays
 * the pull request's commits onto it. It holds no `` !` ``, because the prompt
 * would run that as a shell expression.
 * @param pullRequest The pull request's number.
 * @param head The pull request's head before the rebase, whose commits the implementer replays.
 * @param files The files that conflict.
 * @returns The task as Markdown.
 */
export function conflictTask(pullRequest: number, head: string, files: string[]): string {
  return [
    `Main moved while pull request #${pullRequest} was in review, and the pull request now conflicts with main in ${fileList(files)}.`,
    "",
    `The factory has reset this branch to the current \`origin/main\`. Replay the pull request's commits onto it with \`git cherry-pick origin/main..${head}\`, and resolve each conflict as it comes.`,
    "",
    "- Keep the intent of both sides. Main's change has merged and stays, so read it with `git log -p` on the conflicting files and keep what it added, such as rows in a table, next to what this pull request adds.",
    "- Do not undo or rewrite main's change to make this one fit, and do not drop part of this pull request's change.",
    "- Run the repository's checks after the last commit, and fix what fails because of how the two changes meet.",
    "- When the two changes cannot both hold, stop, name the files and say why, and do not signal completion.",
  ]
    .join("\n")
    .replaceAll("!`", "! `");
}

/**
 * Why an attempt stopped when the implementer could not resolve a conflict.
 * @param pullRequest The pull request's number.
 * @param files The files that conflict.
 * @returns The reason, as a clause that follows "because".
 */
export function conflictReason(pullRequest: number, files: string[]): string {
  return `#${pullRequest} conflicts with main in ${fileList(files)}, and the implementer could not resolve the conflict.`;
}

/** A pull request that passed review and CI and may merge. */
export interface Ready {
  outcome: "ready";
}

/** The steps {@link landOnMain} takes, each injected so tests can fake it. */
export interface LandingSteps {
  /**
   * Rebases the pull request's branch onto main and, when that applies
   * cleanly, pushes it with `--force-with-lease`.
   */
  update: () => BranchUpdate;
  /** Waits for CI on the pull request's head and returns whether it passed. */
  checks: () => Promise<boolean>;
  /** Gives the implementer the failed CI logs, then reviews and checks its fix. */
  fixChecks: () => Promise<Ready | AttemptResult>;
  /**
   * Has the implementer replay the pull request onto main in the sandbox, and
   * the host push the result once the repository's checks pass.
   * @param files The files that conflict.
   * @returns Whether it resolved the conflict, and when it did not, what it left behind for the next attempt.
   */
  resolve: (files: string[]) => Promise<{ resolved: true } | { resolved: false; summary: string }>;
  /** Reviews the pull request, lets the implementer fix the findings, and waits for CI. */
  review: () => Promise<Ready | AttemptResult>;
  /** Squash-merges the pull request, if its head is still the commit CI checked. */
  merge: () => AttemptResult;
}

/**
 * Lands a reviewed pull request whose CI passed on main. A branch that is
 * behind main is rebased first, because main may have changed what the pull
 * request's checks depend on. A clean rebase only goes through CI again, since
 * none of its lines changed. A conflict goes to the implementer and then back
 * through review, because resolving it is new work. A merge that fails is
 * retried once the branch is brought up to date, because main may have moved
 * between the rebase and the merge; when the branch was already current, the
 * failure stands.
 * @param pullRequest The pull request's number.
 * @param steps Rebases, checks, resolves, reviews and merges.
 * @returns Merged, or why the pull request did not merge. An unresolved conflict comes back as `conflicted`, naming the files.
 */
export async function landOnMain(pullRequest: number, steps: LandingSteps): Promise<AttemptResult> {
  let updates = 0;
  let mergeFailure: AttemptResult | undefined;
  for (;;) {
    const update = steps.update();
    if (update.outcome === "current") {
      if (mergeFailure) return mergeFailure;
      const merged = steps.merge();
      if (merged.outcome === "merged") return merged;
      mergeFailure = merged;
      continue;
    }
    mergeFailure = undefined;
    if (updates === MAX_BRANCH_UPDATES) {
      return {
        outcome: "stopped",
        reason: `main moved again after the factory brought #${pullRequest} up to date ${MAX_BRANCH_UPDATES} times, so a person decides when to merge it.`,
      };
    }
    updates++;
    if (update.outcome === "rebased") {
      if (!(await steps.checks())) {
        const fixed = await steps.fixChecks();
        if (fixed.outcome !== "ready") return fixed;
      }
      continue;
    }
    const resolution = await steps.resolve(update.files);
    if (!resolution.resolved) {
      return { outcome: "conflicted", reason: conflictReason(pullRequest, update.files), summary: resolution.summary, files: update.files };
    }
    const reviewed = await steps.review();
    if (reviewed.outcome !== "ready") return reviewed;
  }
}
