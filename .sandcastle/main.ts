import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, claudeCode } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { draftBody, draftsQuestion, pendingQuestion, TASTE_EXIT_CODE, TASTE_SIGNAL, tasteQuestion, withoutQuestion } from "./alerts.ts";

const COMPLETE_SIGNAL = "<promise>COMPLETE</promise>";

/**
 * Runs one agent on one GitHub issue, in a sandbox, on its own branch.
 *
 *   npm run sandcastle -- <issue-number> [--branch <name>] [--base <branch>]
 *     [--feedback <file>] [--previous-attempt <file>] [--answer <file>]
 *
 * The branch defaults to `issue-<number>`. A new branch starts from the base on
 * GitHub (`origin/main` by default), fetched first. With `--feedback`, the
 * agent fixes what a review found, on the existing branch. With
 * `--previous-attempt`, it starts over knowing why an earlier attempt at the
 * issue failed. With `--answer`, it applies the owner's answer to a question
 * it asked earlier, and may finish without a commit when the answer accepts
 * the change already on the branch. The agent's last message goes to
 * `.sandcastle/logs/summary-issue-<number>.md`, so the factory can pass it on
 * when the run does not land. When the agent
 * signals completion with at least one commit, this script checks the branch,
 * pushes it, and opens a pull request that closes the issue, or updates the one
 * already open. When the agent signals instead that the change needs the
 * owner's decision, this script opens the pull request as a draft with the
 * agent's question at the top, or turns the open one back into a draft, and
 * exits with `TASTE_EXIT_CODE` after writing the question to
 * `.sandcastle/logs/taste-issue-<number>.md`. A run that completes takes an
 * answered question off the top of the open pull request.
 * The agent never pushes or opens the PR itself. Run it from a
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
const answerFile = flag("answer");

if (!Number.isInteger(issueNumber) || issueNumber < 1) {
  console.error(
    "Usage: npm run sandcastle -- <issue-number> [--branch <name>] [--base <branch>] [--feedback <file>] [--previous-attempt <file>] [--answer <file>]",
  );
  process.exit(2);
}

const feedback = feedbackFile ? readFileSync(feedbackFile, "utf8") : "";
const previousAttempt = previousAttemptFile ? readFileSync(previousAttemptFile, "utf8") : "";
const answer = answerFile ? readFileSync(answerFile, "utf8") : "";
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
if ([issue.body, issue.title, feedback, previousAttempt, answer].some((text) => text.includes("!`"))) {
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
    OWNER_ANSWER: answer || "None. No question of yours waits for the owner.",
    SANDCASTLE_RULE: factoryIssue
      ? "This issue is labeled `factory`, so you may change `.sandcastle/`. Keep the factory working at every commit: it builds and merges every later issue."
      : "Do not edit `.sandcastle/`.",
  },
  maxIterations: 3,
  completionSignal: [COMPLETE_SIGNAL, TASTE_SIGNAL],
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

// A change that needs the owner's decision still opens a pull request, as a
// draft, so the owner decides with the proposed change in front of them.
const needsTaste = result.completionSignal === TASTE_SIGNAL;
const question = needsTaste ? tasteQuestion(messages.join("\n")) : "";
const gh = (args: string[]) =>
  execFileSync("gh", args, { encoding: "utf8" }).trim();
const git = (args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();

const open = JSON.parse(
  gh(["pr", "list", "--head", result.branch, "--state", "open", "--json", "number,url,body"]),
) as { number: number; url: string; body: string }[];

if (needsTaste) {
  writeFileSync(`.sandcastle/logs/taste-issue-${issueNumber}.md`, question);
  if (!draftsQuestion(result.commits.length, open.length > 0)) {
    console.error(`The change needs the owner's decision, and the agent committed nothing to show, so no pull request opened. The question: ${question}`);
    process.exit(TASTE_EXIT_CODE);
  }
}

// An answer that accepts the proposal needs no new commit, because the
// proposal is already on the branch.
const keepsProposal =
  answer !== "" &&
  result.completionSignal === COMPLETE_SIGNAL &&
  git(["rev-list", "--count", `origin/${baseBranch}..${result.branch}`]) !== "0";

// A run that ran out of iterations, or made no commits, is not ready for review.
if ((result.commits.length === 0 && !keepsProposal) || result.completionSignal === undefined) {
  console.error(
    `No pull request opened: ${result.commits.length} commit(s), ` +
      `${result.completionSignal === undefined ? "no completion signal" : "completion signaled"}. ` +
      `Run log: ${result.logFilePath ?? ".sandcastle/logs/"}`,
  );
  process.exit(1);
}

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

let checksFailed = false;
try {
  // A run with no new commits leaves the branch as it was checked when it was last pushed.
  if (result.commits.length > 0) checkBranch(result.branch);
} catch {
  if (!needsTaste) {
    console.error(
      `No pull request opened: the repository's checks failed on ${result.branch}. ` +
        "The branch is kept for inspection.",
    );
    process.exit(1);
  }
  // The draft shows the owner a proposal. The review and CI run on it after their decision.
  checksFailed = true;
}

// No force: a branch that diverged from its remote fails here, with git's reason.
execFileSync("git", ["push", "--set-upstream", "origin", result.branch], {
  stdio: "inherit",
});

// The note sits in the question's block, so the next question replaces it with the question.
const draftHeader = checksFailed
  ? `${question}\n\nThe repository's checks failed on this branch when the factory opened it. The factory fixes that once the owner decides.`
  : question;
if (open[0]) {
  if (needsTaste) {
    gh(["pr", "ready", String(open[0].number), "--undo"]);
    gh(["pr", "edit", String(open[0].number), "--body", draftBody(draftHeader, open[0].body)]);
    console.log(`Turned the open pull request back into a draft for the owner's decision: ${open[0].url}`);
  } else {
    console.log(`Pushed to the open pull request: ${open[0].url}`);
    if (pendingQuestion(open[0].body) !== undefined) {
      gh(["pr", "edit", String(open[0].number), "--body", withoutQuestion(open[0].body)]);
      console.log("Took the answered question off the top of the pull request.");
    }
  }
} else {
  const commits = git(["log", "--format=- %h %s", `origin/${baseBranch}..${result.branch}`]);
  const body = [
    `Closes #${issueNumber}`,
    "Opened by the factory after a Sandcastle run. A second agent reviews it, and the factory merges it once the review approves and CI passes.",
    `Commits:\n${commits}`,
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n\n");
  const url = gh([
    "pr",
    "create",
    "--base",
    baseBranch,
    "--head",
    result.branch,
    "--title",
    issue.title,
    ...(needsTaste ? ["--draft", "--body", draftBody(draftHeader, body)] : ["--body", body]),
  ]);
  console.log(`Opened ${needsTaste ? "a draft pull request for the owner's decision" : "pull request"}: ${url}`);
}

if (needsTaste) process.exit(TASTE_EXIT_CODE);
