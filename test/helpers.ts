// Shared fixtures: a git repository with a policy, and a state root.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitAdapter } from "../src/adapters/git.ts";

// policy is written as the repository's policy file; null writes none.
export function gitRepo(policy: object | null = { version: 1 }) {
  const dir = mkdtempSync(join(tmpdir(), "wf-repo-"));
  const git = (...args: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const write = (path: string, text: string): void => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (msg: string): string => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  if (policy) write("agent-review.json", `${JSON.stringify(policy, null, 2)}\n`);
  write("src/a.js", "1\n");
  commit("base");
  git("checkout", "-q", "-b", "feature");
  write("src/a.js", "2\n");
  const head = commit("change");
  return { dir, git, write, commit, head, adapter: gitAdapter(dir) };
}

export const stateRoot = (): string => mkdtempSync(join(tmpdir(), "wf-state-"));

export const finding = (n: number, extra: Record<string, unknown> = {}) => ({ title: `finding ${n}`, file: `src/f${n}.js`, line: n, precondition: "p", scenario: "s", evidence: "e", ...extra });
