import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, claudeCode } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { DEPENDABOT_AUTHOR, dependabotTask, parseUpdate } from "./dependabot.ts";
import { COMPLETE_SIGNAL, draftBody, handoff, parseQuestion, QUESTION_SIGNAL, TASTE_EXIT } from "./taste.ts";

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
 * already open. When the agent instead asks the owner a question, with a
 * proposal committed or a pull request already open, this script pushes the
 * proposal, opens or turns the pull request into a draft with the question at
 * its top, and exits with status 4 (`taste.ts`), so the factory labels the
 * issue `needs-taste` and moves on. The agent never pushes or opens the PR itself. Run it from a
 * shell where `gh` is logged in to the account that owns the repo: the issue is
 * read, and the PR is opened, here on the host, so the sandbox needs no token.
 *
 *   npm run sandcastle -- <issue-number> --rebase --feedback <file>
 *     [--branch <name>] [--base <branch>]
 *
 * With `--rebase`, the issue's pull request conflicts with the base, and the
 * feedback file is the conflict task from `conflicts.ts`. This script points
 * the local branch at the base on GitHub, the agent replays the pull request's
 * commits onto it, and once the checks pass this script pushes the result over
 * the old branch with `--force-with-lease`, so a push that someone else made
 * meanwhile is not overwritten.
 *
 *   npm run sandcastle -- <pr-number> --pull-request [--feedback <file>]
 *
 * With `--pull-request`, the number is a Dependabot pull request, and the agent
 * fixes the code on its branch so the update passes the checks. Its task comes
 * from `dependabot.ts`, which names the packages and versions but none of
 * Dependabot's body. The summary goes to `summary-pr-<number>.md`. An agent
 * that finds nothing to change may signal completion with no commits. This
 * script pushes to the existing pull request and never opens one.
 */
const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};
const issueNumber = Number(argv[0]);
const pullRequestMode = argv.includes("--pull-request");
const rebaseMode = argv.includes("--rebase");
const branchArg = flag("branch");
const feedbackFile = flag("feedback");
const previousAttemptFile = flag("previous-attempt");

if (
  !Number.isInteger(issueNumber) ||
  issueNumber < 1 ||
  (pullRequestMode && (branchArg || flag("base") || previousAttemptFile || rebaseMode)) ||
  (rebaseMode && (!feedbackFile || previousAttemptFile))
) {
  console.error(
    "Usage: npm run sandcastle -- <issue-number> [--branch <name>] [--base <branch>] [--feedback <file>] [--previous-attempt <file>]\n" +
      "       npm run sandcastle -- <issue-number> --rebase --feedback <file> [--branch <name>] [--base <branch>]\n" +
      "       npm run sandcastle -- <pr-number> --pull-request [--feedback <file>]",
  );
  process.exit(2);
}

const gh = (args: string[]) =>
  execFileSync("gh", args, { encoding: "utf8" }).trim();
const git = (args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();

const feedback = feedbackFile ? readFileSync(feedbackFile, "utf8") : "";
const previousAttempt = previousAttemptFile ? readFileSync(previousAttemptFile, "utf8") : "";

/** What the agent works on: the issue to implement, or the Dependabot pull request to fix. */
interface Task {
  /** Names the run's log and summary files. */
  subject: string;
  title: string;
  /** The first line of the prompt's task. */
  heading: string;
  body: string;
  branch: string;
  baseBranch: string;
  sandcastleRule: string;
}

function issueTask(): Task {
  const issue = JSON.parse(
    gh(["issue", "view", String(issueNumber), "--json", "title,body,labels"]),
  ) as { title: string; body: string; labels: { name: string }[] };
  // The factory's own code changes only for issues the owner labels `factory`,
  // because those changes alter how every later issue is built and merged.
  const factoryIssue = issue.labels.some((label) => label.name === "factory");
  return {
    subject: `issue-${issueNumber}`,
    title: issue.title,
    heading: `Implement GitHub issue #${issueNumber}: ${issue.title}`,
    body: issue.body,
    branch: branchArg ?? `issue-${issueNumber}`,
    baseBranch: flag("base") ?? "main",
    sandcastleRule: factoryIssue
      ? "This issue is labeled `factory`, so you may change `.sandcastle/`. Keep the factory working at every commit: it builds and merges every later issue."
      : "Do not edit `.sandcastle/`.",
  };
}

function dependabotPullRequestTask(): Task {
  const pr = JSON.parse(
    gh(["pr", "view", String(issueNumber), "--json", "title,body,headRefName,baseRefName,state,author"]),
  ) as { title: string; body: string; headRefName: string; baseRefName: string; state: string; author: { login: string } };
  // The agent acts on the pull request's branch, and the repository is public,
  // so only Dependabot's pull requests, whose task the factory writes itself, qualify.
  if (pr.author.login !== DEPENDABOT_AUTHOR) {
    console.error(`Pull request #${issueNumber} is by ${pr.author.login}, not Dependabot. Only Dependabot's pull requests run with --pull-request.`);
    process.exit(1);
  }
  if (pr.state !== "OPEN") {
    console.error(`Pull request #${issueNumber} is ${pr.state.toLowerCase()}, not open, so there is no branch to fix.`);
    process.exit(1);
  }
  return {
    subject: `pr-${issueNumber}`,
    title: pr.title,
    heading: `Fix Dependabot pull request #${issueNumber}: ${pr.title}`,
    body: dependabotTask(issueNumber, parseUpdate(pr.title, pr.body)),
    branch: pr.headRefName,
    baseBranch: pr.baseRefName,
    sandcastleRule: "Do not edit `.sandcastle/`.",
  };
}

/**
 * Points the local branch at its copy on GitHub. Sandcastle runs on the local
 * branch when one exists, and Dependabot rebases its branches on GitHub, so a
 * local branch from an earlier run would hold Dependabot's old commits. The
 * factory pushes each run's work, so the local branch has nothing to lose.
 * @param branch The local branch.
 * @param target The commit to point it at, its copy on GitHub unless given.
 */
function syncWithOrigin(branch: string, target = `origin/${branch}`) {
  git(["fetch", "--quiet", "origin", branch]);
  const local = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { encoding: "utf8" });
  if (local.status === 0 && local.stdout.trim() === git(["rev-parse", target])) return;
  const worktree = join(git(["rev-parse", "--show-toplevel"]), ".sandcastle", "worktrees", branch.replaceAll("/", "-"));
  if (existsSync(worktree)) git(["worktree", "remove", "--force", worktree]);
  git(["branch", "--force", branch, target]);
}

const task = pullRequestMode ? dependabotPullRequestTask() : issueTask();
const { branch, baseBranch } = task;
execFileSync("git", ["fetch", "--quiet", "origin", baseBranch], { stdio: "inherit" });
if (pullRequestMode) syncWithOrigin(branch);
// The pull request's head on GitHub before the agent replays it onto the base.
// The push names it, so it replaces only that commit.
let replacedHead: string | undefined;
if (rebaseMode) {
  if (spawnSync("git", ["fetch", "--quiet", "origin", branch]).status !== 0) {
    console.error(`--rebase needs the branch ${branch} on GitHub, and fetching it failed. Rebase only a branch that has an open pull request.`);
    process.exit(1);
  }
  replacedHead = git(["rev-parse", `origin/${branch}`]);
  syncWithOrigin(branch, `origin/${baseBranch}`);
}

// Prompt arguments are filled in before shell expressions run, so an issue body
// holding a shell expression would run a command in the sandbox.
if ([task.body, task.title, feedback, previousAttempt].some((text) => text.includes("!`"))) {
  console.error(`#${issueNumber} or its feedback contains a shell expression. Refusing to run.`);
  process.exit(1);
}

const messages: string[] = [];
const result = await run({
  name: task.subject,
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
    TASK: task.heading,
    ISSUE_BODY: task.body,
    REVIEW_FEEDBACK: feedback || "None. This is the first pass.",
    PREVIOUS_ATTEMPT: previousAttempt || "None. This is the first attempt.",
    SANDCASTLE_RULE: task.sandcastleRule,
  },
  maxIterations: 3,
  completionSignal: [COMPLETE_SIGNAL, QUESTION_SIGNAL],
  hooks: {
    sandbox: {
      onSandboxReady: [{ command: "npm install", timeoutMs: 300_000 }],
    },
  },
  // The path Sandcastle picks by default; set here only to read the agent's messages.
  logging: {
    type: "file",
    path: `.sandcastle/logs/${branch.replaceAll("/", "-")}-${task.subject}.log`,
    onAgentStreamEvent: (event) => {
      if (event.type === "text") messages.push(event.message);
    },
  },
});

mkdirSync(".sandcastle/logs", { recursive: true });
writeFileSync(`.sandcastle/logs/summary-${task.subject}.md`, messages.at(-1) ?? "");

const openPullRequests = () =>
  JSON.parse(gh(["pr", "list", "--head", result.branch, "--state", "open", "--json", "number,url,body,isDraft"])) as {
    number: number;
    url: string;
    body: string;
    isDraft: boolean;
  }[];

// A run that ran out of iterations, or made no commits, is not ready for
// review. On a Dependabot branch the update itself is the change, so an agent
// that checked a major update and found nothing to fix may commit nothing.
const question = parseQuestion(messages.join("\n"));
const decision = handoff({
  mode: pullRequestMode ? "pull-request" : rebaseMode ? "rebase" : "issue",
  signal: result.completionSignal,
  question,
  commits: result.commits.length,
  pullRequestOpen: result.completionSignal === QUESTION_SIGNAL && openPullRequests().length > 0,
});
if (decision.action === "refuse") {
  console.error(`No pull request opened: ${decision.reason} Run log: ${result.logFilePath ?? ".sandcastle/logs/"}`);
  process.exit(1);
}

// The owner reads a draft before anything merges, and the factory reviews and
// checks it once they answer, so the host's checks wait until then.
if (decision.action === "draft") {
  if (result.commits.length > 0) {
    execFileSync("git", ["push", "--set-upstream", "origin", result.branch], { stdio: "inherit" });
  }
  const existing = openPullRequests()[0];
  if (existing) {
    if (!existing.isDraft) gh(["pr", "ready", String(existing.number), "--undo"]);
    gh(["pr", "edit", String(existing.number), "--body", draftBody(issueNumber, decision.question, existing.body)]);
    console.log(`Turned the pull request into a draft that asks the owner a question: ${existing.url}`);
  } else {
    const commits = git(["log", "--format=- %h %s", `origin/${baseBranch}..${result.branch}`]);
    const url = gh([
      "pr", "create", "--draft",
      "--base", baseBranch,
      "--head", result.branch,
      "--title", task.title,
      "--body", draftBody(issueNumber, decision.question, pullRequestBody(commits)),
    ]);
    console.log(`Opened a draft pull request that asks the owner a question: ${url}`);
  }
  writeFileSync(`.sandcastle/logs/question-${task.subject}.md`, decision.question);
  process.exit(TASTE_EXIT);
}

/**
 * The body of a pull request the factory opens for an issue.
 * @param commits The branch's commits, one per line.
 * @returns The body's Markdown.
 */
function pullRequestBody(commits: string): string {
  return [
    `Closes #${issueNumber}`,
    "Opened by the factory after a Sandcastle run. A second agent reviews it, and the factory merges it once the review approves and CI passes.",
    `Commits:\n${commits}`,
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n\n");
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

try {
  checkBranch(result.branch);
} catch {
  console.error(
    `No pull request opened: the repository's checks failed on ${result.branch}. ` +
      "The branch is kept for inspection.",
  );
  process.exit(1);
}

const open = openPullRequests();

if (pullRequestMode && !open[0]) {
  console.error(`Nothing pushed: pull request #${issueNumber} closed during the run.`);
  process.exit(1);
}

if (rebaseMode) {
  if (!open[0]) {
    console.error(`Nothing pushed: the pull request for ${result.branch} closed during the run, so there is no conflict left to resolve.`);
    process.exit(1);
  }
  // The agent may have reset or rebased the branch itself; a result without
  // the base's head would still conflict, or would undo what merged on it.
  if (spawnSync("git", ["merge-base", "--is-ancestor", `origin/${baseBranch}`, result.branch]).status !== 0) {
    console.error(`Nothing pushed: ${result.branch} does not hold origin/${baseBranch}, so the agent did not replay the pull request onto it. The branch is kept for inspection.`);
    process.exit(1);
  }
}

// No force, except over the head a rebase replaced: a branch that diverged
// from its remote otherwise fails here, with git's reason.
const lease = replacedHead ? [`--force-with-lease=${result.branch}:${replacedHead}`] : [];
execFileSync("git", ["push", ...lease, "--set-upstream", "origin", result.branch], {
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
    task.title,
    "--body",
    pullRequestBody(commits),
  ]);
  console.log(`Opened pull request: ${url}`);
}
