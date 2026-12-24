import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, claudeCode } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

/**
 * Runs one agent on one GitHub issue, in a sandbox, on its own branch.
 *
 *   npm run sandcastle -- <issue-number> [branch-name] [base-branch]
 *
 * The branch defaults to `issue-<number>` and the base to `main`. The agent's
 * commits land on the branch. When the agent signals completion with at least
 * one commit, this script pushes the branch and opens a draft pull request
 * that closes the issue. The agent never pushes or opens the PR itself, and
 * nothing is merged or published. Run it from a shell where `gh` is logged in
 * to the account that owns the repo: the issue is read, and the PR is opened,
 * here on the host, so the sandbox needs no GitHub token.
 */
const [issueArg, branchArg, baseArg] = process.argv.slice(2);
const issueNumber = Number(issueArg);
const baseBranch = baseArg ?? "main";

if (!Number.isInteger(issueNumber) || issueNumber < 1) {
  console.error(
    "Usage: npm run sandcastle -- <issue-number> [branch-name] [base-branch]",
  );
  process.exit(2);
}

const issue = JSON.parse(
  execFileSync(
    "gh",
    ["issue", "view", String(issueNumber), "--json", "title,body"],
    { encoding: "utf8" },
  ),
) as { title: string; body: string };

// Prompt arguments are filled in before shell expressions run, so an issue body
// holding a shell expression would run a command in the sandbox.
if (issue.body.includes("!`") || issue.title.includes("!`")) {
  console.error(`Issue #${issueNumber} contains a shell expression. Refusing to run.`);
  process.exit(1);
}

const result = await run({
  name: `issue-${issueNumber}`,
  // The agent runs headless, so any command outside the allow list is refused
  // and cannot be approved. The deny list enforces the AGENTS.md "Never" rules.
  agent: claudeCode("opus", {
    permissionMode: "acceptEdits",
    config: {
      permissions: {
        allow: ["Bash(npm:*)", "Bash(npx:*)", "Bash(node:*)", "Bash(git:*)"],
        deny: ["Bash(git push:*)", "Bash(npm publish:*)", "Bash(gh:*)"],
      },
    },
  }),
  sandbox: seatbelt(),
  // A new branch starts from the base explicitly: left to Sandcastle, it started
  // from the main checkout's HEAD, not this worktree's.
  branchStrategy: {
    type: "branch",
    branch: branchArg ?? `issue-${issueNumber}`,
    baseBranch,
  },
  promptFile: "./.sandcastle/prompt.md",
  promptArgs: {
    ISSUE_NUMBER: issueNumber,
    ISSUE_TITLE: issue.title,
    ISSUE_BODY: issue.body,
  },
  maxIterations: 3,
  hooks: {
    sandbox: {
      onSandboxReady: [{ command: "npm install", timeoutMs: 300_000 }],
    },
  },
});

// A run that ran out of iterations, or made no commits, is not ready for review.
if (result.commits.length === 0 || result.completionSignal === undefined) {
  console.error(
    `No pull request opened: ${result.commits.length} commit(s), ` +
      `${result.completionSignal === undefined ? "no completion signal" : "completion signaled"}. ` +
      `Run log: ${result.logFilePath ?? ".sandcastle/logs/"}`,
  );
  process.exit(1);
}

const gh = (args: string[]) =>
  execFileSync("gh", args, { encoding: "utf8" }).trim();
const git = (args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();

/**
 * Runs the repository's own checks on the agent's branch, in a fresh worktree
 * on the host, so a pull request never rests on the agent's word alone. Returns
 * notes for the pull request, such as a test that passed only on a retry.
 */
function checkBranch(branch: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-check-"));
  const notes: string[] = [];
  git(["worktree", "add", "--detach", dir, branch]);
  try {
    const sh = (cmd: string, args: string[]) =>
      execFileSync(cmd, args, { cwd: dir, stdio: "inherit" });
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const install = existsSync(join(dir, "package-lock.json")) ? "ci" : "install";
    sh("npm", [install, "--no-audit", "--no-fund"]);
    for (const script of ["typecheck", "lint", "format:check"]) {
      if (pkg.scripts?.[script]) sh("npm", ["run", script]);
    }
    // One workdir test fails on main about a third of the time. A retry keeps
    // that flake from blocking every pull request, and the note keeps it visible.
    for (let attempt = 1; ; attempt++) {
      try {
        sh("npm", ["test"]);
        break;
      } catch (error) {
        if (attempt === 3) throw error;
        notes.push(`\`npm test\` failed on attempt ${attempt} and was retried.`);
      }
    }
  } finally {
    git(["worktree", "remove", "--force", dir]);
  }
  return notes;
}

let notes: string[];
try {
  notes = checkBranch(result.branch);
} catch {
  console.error(
    `No pull request opened: the repository's checks failed on ${result.branch}. ` +
      "The branch is kept for inspection.",
  );
  process.exit(1);
}

const open = JSON.parse(
  gh(["pr", "list", "--head", result.branch, "--state", "open", "--json", "url"]),
) as { url: string }[];

// No force: a branch that diverged from its remote fails here, with git's reason.
execFileSync("git", ["push", "--set-upstream", "origin", result.branch], {
  stdio: "inherit",
});

if (open[0]) {
  console.log(`Pushed to the open pull request: ${open[0].url}`);
} else {
  const commits = git(["log", "--format=- %h %s", `${baseBranch}..${result.branch}`]);
  const url = gh([
    "pr",
    "create",
    "--draft",
    "--base",
    baseBranch,
    "--head",
    result.branch,
    "--title",
    issue.title,
    "--body",
    [
      `Closes #${issueNumber}`,
      "Opened automatically after a Sandcastle run. A person reviews and merges it.",
      `Commits:\n${commits}`,
      ...(notes.length ? [`Check notes:\n${notes.map((n) => `- ${n}`).join("\n")}`] : []),
      "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
    ].join("\n\n"),
  ]);
  console.log(`Opened draft pull request: ${url}`);
}
