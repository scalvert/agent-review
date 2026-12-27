import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, claudeCode } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

/**
 * Runs one agent on one GitHub issue, in a sandbox, on its own branch.
 *
 *   npm run sandcastle -- <issue-number> [--branch <name>] [--base <branch>]
 *     [--feedback <file>] [--previous-attempt <file>]
 *
 * The branch defaults to `issue-<number>`. A new branch starts from the base on
 * GitHub (`origin/main` by default), fetched first. With `--feedback`, the
 * agent fixes what a review found, on the existing branch. With
 * `--previous-attempt`, it starts over knowing why an earlier attempt at the
 * issue failed. The agent's last message goes to
 * `.sandcastle/logs/summary-issue-<number>.md`, so the factory can pass it on
 * when the run does not land. When the agent
 * signals completion with at least one commit, this script checks the branch,
 * pushes it, and opens a pull request that closes the issue, or updates the one
 * already open. The agent never pushes or opens the PR itself. Run it from a
 * shell where `gh` is logged in to the account that owns the repo: the issue is
 * read, and the PR is opened, here on the host, so the sandbox needs no token.
 */
const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};
const issueNumber = Number(argv[0]);
const baseBranch = flag("base") ?? "main";
const branchArg = flag("branch");
const feedbackFile = flag("feedback");
const previousAttemptFile = flag("previous-attempt");

if (!Number.isInteger(issueNumber) || issueNumber < 1) {
  console.error(
    "Usage: npm run sandcastle -- <issue-number> [--branch <name>] [--base <branch>] [--feedback <file>] [--previous-attempt <file>]",
  );
  process.exit(2);
}

const feedback = feedbackFile ? readFileSync(feedbackFile, "utf8") : "";
const previousAttempt = previousAttemptFile ? readFileSync(previousAttemptFile, "utf8") : "";
execFileSync("git", ["fetch", "--quiet", "origin", baseBranch], { stdio: "inherit" });

const issue = JSON.parse(
  execFileSync(
    "gh",
    ["issue", "view", String(issueNumber), "--json", "title,body,labels"],
    { encoding: "utf8" },
  ),
) as { title: string; body: string; labels: { name: string }[] };

// The factory's own code changes only for issues the owner labels `factory`,
// because those changes alter how every later issue is built and merged.
const factoryIssue = issue.labels.some((label) => label.name === "factory");

// Prompt arguments are filled in before shell expressions run, so an issue body
// holding a shell expression would run a command in the sandbox.
if ([issue.body, issue.title, feedback, previousAttempt].some((text) => text.includes("!`"))) {
  console.error(`Issue #${issueNumber} or its feedback contains a shell expression. Refusing to run.`);
  process.exit(1);
}

const branch = branchArg ?? `issue-${issueNumber}`;
const messages: string[] = [];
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
  // A new branch starts from the base on GitHub explicitly: left to Sandcastle,
  // it started from the main checkout's HEAD, which may be stale.
  branchStrategy: {
    type: "branch",
    branch,
    baseBranch: `origin/${baseBranch}`,
  },
  promptFile: "./.sandcastle/prompt.md",
  promptArgs: {
    ISSUE_NUMBER: issueNumber,
    ISSUE_TITLE: issue.title,
    ISSUE_BODY: issue.body,
    REVIEW_FEEDBACK: feedback || "None. This is the first pass.",
    PREVIOUS_ATTEMPT: previousAttempt || "None. This is the first attempt.",
    SANDCASTLE_RULE: factoryIssue
      ? "This issue is labeled `factory`, so you may change `.sandcastle/`. Keep the factory working at every commit: it builds and merges every later issue."
      : "Do not edit `.sandcastle/`.",
  },
  maxIterations: 3,
  hooks: {
    sandbox: {
      onSandboxReady: [{ command: "npm install", timeoutMs: 300_000 }],
    },
  },
  // The path Sandcastle picks by default; set here only to read the agent's messages.
  logging: {
    type: "file",
    path: `.sandcastle/logs/${branch}-issue-${issueNumber}.log`,
    onAgentStreamEvent: (event) => {
      if (event.type === "text") messages.push(event.message);
    },
  },
});

mkdirSync(".sandcastle/logs", { recursive: true });
writeFileSync(`.sandcastle/logs/summary-issue-${issueNumber}.md`, messages.at(-1) ?? "");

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
 * on the host, so a pull request never rests on the agent's word alone.
 */
function checkBranch(branch: string) {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-check-"));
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
    // No retry: a test that passes only on a second try is a flake to fix at
    // its cause, and a retry here would hide it.
    sh("npm", ["test"]);
  } finally {
    git(["worktree", "remove", "--force", dir]);
  }
}

try {
  checkBranch(result.branch);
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
  const commits = git(["log", "--format=- %h %s", `origin/${baseBranch}..${result.branch}`]);
  const url = gh([
    "pr",
    "create",
    "--base",
    baseBranch,
    "--head",
    result.branch,
    "--title",
    issue.title,
    "--body",
    [
      `Closes #${issueNumber}`,
      "Opened by the factory after a Sandcastle run. A second agent reviews it, and the factory merges it once the review approves and CI passes.",
      `Commits:\n${commits}`,
      "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
    ].join("\n\n"),
  ]);
  console.log(`Opened pull request: ${url}`);
}
