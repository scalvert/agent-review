// The git adapter: the core's git interface, backed by the git command.
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { ReviewGit } from "../core/workflow/review.ts";
import type { WorkdirReason } from "../core/workflow/workdirs.ts";

// The core's git interface, and the remote's default branch for the CLI.
export interface GitAdapter extends ReviewGit {
  defaultTarget(remote?: string): string | null;
}

// What execFileSync throws when the command fails.
type ExecError = Error & { stderr?: string | Buffer };

// Why a git repository inside a work directory must be kept, as reasons for
// gc: uncommitted or untracked files, commits on no remote, or stashes. An
// empty list means everything in it can be fetched again. If git cannot
// read the repository, it is kept: an unknown state is not a clean one.
// --no-optional-locks stops git status from refreshing the index on disk:
// that write would count as new activity in the directory, so checking it
// would reset its idle time and make gc see it as changed.
export function repoWorkState(dir: string): WorkdirReason[] {
  const git = (args: string[]) => execFileSync("git", ["--no-optional-locks", "-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
  const reasons: WorkdirReason[] = [];
  try {
    const changed = git(["status", "--porcelain", "--untracked-files=normal"]).split("\n").filter(Boolean).length;
    if (changed) reasons.push({ code: "git-uncommitted", message: `${changed} uncommitted or untracked ${changed === 1 ? "path" : "paths"}` });
    let hasHead = true;
    try {
      git(["rev-parse", "--verify", "--quiet", "HEAD"]);
    } catch {
      hasHead = false;
    }
    if (hasHead) {
      // A clone takes its branches with it, so a commit on any of them that
      // no remote has would be lost. A linked worktree (.git is a file)
      // leaves its branches in the main repository, so only commits that
      // nothing but its HEAD reaches would be lost.
      const linked = lstatSync(join(dir, ".git")).isFile();
      const range = linked ? ["HEAD", "--not", "--remotes", "--branches"] : ["HEAD", "--branches", "--not", "--remotes"];
      const unpushed = Number(git(["rev-list", "--count", ...range]).trim());
      if (unpushed) reasons.push({ code: "git-unpushed", message: `${unpushed} ${unpushed === 1 ? "commit" : "commits"} on no remote${linked ? " or branch" : ""}` });
    }
    const stashes = git(["stash", "list"]).split("\n").filter(Boolean).length;
    if (stashes) reasons.push({ code: "git-stashed", message: `${stashes} ${stashes === 1 ? "stash" : "stashes"}` });
  } catch (thrown) {
    const e = thrown as ExecError;
    return [{ code: "git-unreadable", message: `git cannot read it (${String(e.stderr ?? e.message).trim().split("\n")[0]})` }];
  }
  return reasons;
}

export function gitAdapter(cwd: string): GitAdapter {
  const git = (args: string[]) => execFileSync("git", ["-C", cwd, ...args], { maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "pipe"] });
  const text = (args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "pipe"] });
  return {
    resolveCommit(ref: string) {
      try {
        return text(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
      } catch {
        throw new Error(`git: ${JSON.stringify(ref)} is not a commit in ${cwd}`);
      }
    },
    readFile(commit: string, path: string) {
      // Absent is not an error; anything else is.
      try {
        git(["cat-file", "-e", `${commit}:${path}`]);
      } catch {
        return null;
      }
      return git(["cat-file", "blob", `${commit}:${path}`]);
    },
    // The remote's default branch, such as origin/main, if it is known.
    defaultTarget(remote = "origin") {
      try {
        return text(["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]).trim() || null;
      } catch {
        return null;
      }
    },
    mergeBase(a: string, b: string) {
      return text(["merge-base", a, b]).trim();
    },
    // Paths changed between two commits, as git stores them (-z, so names
    // that git would quote come back unquoted).
    changedPaths(base: string, head: string) {
      return text(["diff", "--name-only", "--no-renames", "-z", base, head]).split("\0").filter(Boolean);
    },
  };
}
