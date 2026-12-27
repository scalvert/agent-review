import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  githubStatusBoard,
  macNotification,
  needsHumanAlert,
  NEEDS_TASTE,
  outcomeAlert,
  pendingQuestion,
  publishStatus,
  releaseAlert,
  sendAlert,
  STATUS_LABEL,
  TASTE_COMMENT,
  TASTE_EXIT_CODE,
  tasteAnswer,
  tasteQuestion,
  waitingOnOwner,
  type PassSummary,
  type ReleaseState,
  type Reply,
  type TasteAnswer,
} from "./alerts.ts";
import { eventWaiter, waitForChecks, type RollupEntry } from "./checks.ts";
import { cleanLog, fileFlake, FLAKE_LABEL, queueOrder } from "./flakes.ts";
import { blockers, buildWithRecovery, type AttemptResult, type BuildOutcome } from "./recovery.ts";
import { keepAwake } from "./service.ts";

/**
 * Turns the owner's open issues into merged pull requests, one at a time.
 *
 *   npm run factory                  every eligible open issue, oldest first
 *   npm run factory -- --watch       the same, then again every 5 minutes
 *   npm run factory -- <issue> ...   only these issues, in this order
 *
 * On the owner's Mac, `npm run factory:install` runs it as a login service
 * instead: `supervise.ts` runs one pass a minute from the factory's own clone.
 *
 * For each issue: implement it (`main.ts`, which checks the branch and opens
 * the pull request), review it with Codex, and with Claude as well when it changes a schema, the CLI's output or the factory (`review.ts`), let the
 * implementer fix what the review found, up to three reviews, and wait for CI.
 * When CI fails after a rerun, the implementer gets the failing jobs' logs as
 * feedback and the review starts over, up to two times. A check that fails and
 * then passes on the rerun is a flake: the factory files an issue labeled
 * `flake` for it and does not hold the pull request back. Then squash-merge.
 *
 * When the work does not land, the factory closes the pull request, deletes
 * the branch and tries once more from main, with the first attempt's summary
 * (`recovery.ts`). When that fails too, an agent splits the issue into two or
 * three issues that depend on each other in order (`split.ts`), the factory
 * closes the original, and the pieces join the queue. An issue that came from
 * a split, or that cannot get there for a reason a retry would not change, is
 * labeled `needs-human`, with the reason in a comment, and the factory moves
 * on.
 *
 * An issue whose body has a line such as `Depends on #12, #13` waits, without
 * a label, until those issues are closed. Issues merged earlier in the same
 * pass count as closed, so a chain of issues can land in one pass.
 *
 * Flake issues go first, including one filed during the pass, because until
 * it is fixed every pull request can hit it. The rest go oldest first.
 *
 * Only issues opened by the repository's owner are eligible, because the
 * agent acts on an issue's text and the repository is public. An issue marked
 * as an owner task, or labeled `needs-human`, is skipped. Every pass ends with
 * a summary of what merged, what waits and what needs a person, because the
 * factory otherwise looks the same whether it is idle or stuck. The pinned
 * "Factory status" issue shows the same summary, rewritten when an issue
 * starts and when the pass ends (`alerts.ts`).
 *
 * When the implementer finds that a change needs the owner's decision, its
 * pull request waits as a draft with the question at the top, the issue gets
 * the `needs-taste` label and the factory moves on. The owner answers in a
 * comment and takes the label off. The next pass gives the implementer the
 * question and the owner's replies before the review, and the implementer's
 * run takes the question off the pull request. The factory alerts the
 * owner, with a macOS notification and a comment on the status issue, only
 * for that, for an issue labeled `needs-human`, and when a release is ready.
 */
const MAX_REVIEWS = 3;
const MAX_CI_FIXES = 2;
const CI_LOG_LINES = 150;
const WATCH_INTERVAL_MS = 5 * 60_000;
const LOCK = ".sandcastle/factory.lock";
/** Holds the main commit of the last release alert, so passes on the same main send no more. */
const RELEASE_ALERTED = ".sandcastle/release-alerted";
const NEEDS_HUMAN = "needs-human";

const args = process.argv.slice(2);
const watch = args.includes("--watch");
const only = args.filter((a) => a !== "--watch").map(Number);
if (only.some((n) => !Number.isInteger(n) || n < 1)) {
  console.error("Usage: npm run factory -- [--watch] [<issue> ...]");
  process.exit(2);
}

const sh = (cmd: string, cmdArgs: string[], input?: string) =>
  execFileSync(cmd, cmdArgs, { encoding: "utf8", ...(input ? { input } : {}) }).trim();
const gh = (cmdArgs: string[], input?: string) => sh("gh", cmdArgs, input);
const git = (cmdArgs: string[]) => sh("git", cmdArgs);
const tsx = (script: string, scriptArgs: string[]) =>
  spawnSync("npx", ["tsx", script, ...scriptArgs], { stdio: "inherit" }).status;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Issue {
  number: number;
  title: string;
  body: string;
  author: { login: string };
  labels: { name: string }[];
}
interface PullRequest {
  number: number;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
}

// Two factories at once would race on the same branches and merges.
if (existsSync(LOCK)) {
  const pid = Number(readFileSync(LOCK, "utf8"));
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch {
    alive = false;
  }
  if (alive) {
    console.error(`Another factory is running (process ${pid}). Stop it first.`);
    process.exit(1);
  }
}
writeFileSync(LOCK, String(process.pid));
const unlock = () => rmSync(LOCK, { force: true });
process.on("exit", unlock);
process.on("SIGINT", () => process.exit(130));

const owner = gh(["repo", "view", "--json", "owner", "--jq", ".owner.login"]);
gh(["label", "create", NEEDS_HUMAN, "--color", "d93f0b", "--force", "--description", "The factory could not finish this; a person decides"]);
gh(["label", "create", FLAKE_LABEL, "--color", "fbca04", "--force", "--description", "A check that failed and passed on a rerun of the same commit"]);
gh(["label", "create", NEEDS_TASTE, "--color", "5319e7", "--force", "--description", "The change waits for the owner's decision on its draft pull request"]);

/** Flake issues filed since the pass last looked, so it can put them first. */
const filedFlakes: number[] = [];

const board = githubStatusBoard(gh, (message) => console.error(message));
const notify = macNotification((command, commandArguments) => spawnSync(command, commandArguments, { stdio: "ignore" }));
function alert(message: string) {
  console.error(`Alert for the owner: ${message}`);
  sendAlert(message, { owner, board, notify });
}

function needsHuman(issue: number, reason: string) {
  console.error(`#${issue}: ${reason}`);
  gh(["issue", "edit", String(issue), "--add-label", NEEDS_HUMAN]);
  gh(["issue", "comment", String(issue), "--body-file", "-"], `The factory stopped on this issue: ${reason}`);
  alert(needsHumanAlert(issue, reason));
}

function openPullRequest(branch: string): PullRequest | undefined {
  const prs = JSON.parse(
    gh(["pr", "list", "--head", branch, "--state", "open", "--json", "number,headRefName,headRefOid,baseRefName,isDraft"]),
  ) as PullRequest[];
  return prs[0];
}

/**
 * Waits for the pull request's checks, reading their state after each event
 * from `gh event listen`, or after 45 seconds without one, so a merge follows
 * the last passing check within a minute. Failed jobs get one rerun, for
 * flaky tests. When the rerun passes, the failure becomes a flake issue and
 * the pull request counts as passed.
 */
async function checksPass(pr: PullRequest): Promise<boolean> {
  // GitHub takes a moment to register a new push's checks; read too early, there are none and the pull request looks green.
  await sleep(20_000);
  const events = eventWaiter(() => spawn("gh", ["event", "listen"], { stdio: ["ignore", "pipe", "ignore"] }), 45_000);
  // The rerun replaces the failed attempt's log, so it is read before the rerun starts.
  let firstFailureLog = "";
  try {
    const outcome = await waitForChecks({
      read: () =>
        JSON.parse(gh(["pr", "view", String(pr.number), "--json", "statusCheckRollup", "--jq", ".statusCheckRollup"]) || "[]") as RollupEntry[],
      rerunFailed: () => {
        const runId = latestRunId(pr);
        firstFailureLog = failedLog(runId);
        console.log(`Checks failed on #${pr.number}; rerunning the failed jobs of run ${runId} once.`);
        gh(["run", "rerun", runId, "--failed"]);
      },
      nextEvent: events.next,
    });
    if (outcome.passed && outcome.flakyChecks.length > 0) {
      const flake = fileFlake(
        { checks: outcome.flakyChecks, log: firstFailureLog, commit: pr.headRefOid, pullRequest: pr.number },
        {
          openFlakes: () =>
            JSON.parse(gh(["issue", "list", "--state", "open", "--label", FLAKE_LABEL, "--limit", "200", "--json", "number,title"])) as {
              number: number;
              title: string;
            }[],
          create: (issue) =>
            Number(/(\d+)\s*$/.exec(gh(["issue", "create", "--label", FLAKE_LABEL, "--title", issue.title, "--body-file", "-"], issue.body))?.[1]),
          comment: (issue, body) => gh(["issue", "comment", String(issue), "--body-file", "-"], body),
        },
      );
      console.log(`${outcome.flakyChecks.join(", ")} failed and then passed on #${pr.number}; ${flake.filed ? "filed" : "added it to"} flake issue #${flake.number}.`);
      if (flake.filed) filedFlakes.push(flake.number);
    }
    return outcome.passed;
  } finally {
    events.stop();
  }
}

/**
 * Moves pull requests that were stacked on `merged` onto main. Their branches
 * still hold the merged branch's original commits, which a squash merge
 * replaced, so they are replayed from the merged head onward.
 */
function restackOnto(merged: PullRequest) {
  const stacked = JSON.parse(
    gh(["pr", "list", "--base", merged.headRefName, "--state", "open", "--json", "number,headRefName,headRefOid,baseRefName,isDraft"]),
  ) as PullRequest[];
  for (const pr of stacked) {
    const dir = mkdtempSync(join(tmpdir(), "factory-restack-"));
    try {
      git(["fetch", "--quiet", "origin", "main", pr.headRefName]);
      git(["worktree", "add", "--quiet", "--detach", dir, `origin/${pr.headRefName}`]);
      sh("git", ["-C", dir, "rebase", "--quiet", "--onto", "origin/main", merged.headRefOid]);
      sh("git", ["-C", dir, "push", "--quiet", `--force-with-lease=${pr.headRefName}:${pr.headRefOid}`, "origin", `HEAD:${pr.headRefName}`]);
      const head = sh("git", ["-C", dir, "rev-parse", "HEAD"]);
      // Keep the local branch in step, so the next Sandcastle run starts from it.
      spawnSync("git", ["worktree", "remove", `.sandcastle/worktrees/${pr.headRefName}`], { stdio: "ignore" });
      spawnSync("git", ["branch", "--force", pr.headRefName, head], { stdio: "ignore" });
      gh(["pr", "edit", String(pr.number), "--base", "main"]);
      console.log(`Moved #${pr.number} (${pr.headRefName}) onto main.`);
    } catch (error) {
      spawnSync("git", ["-C", dir, "rebase", "--abort"], { stdio: "ignore" });
      console.error(`Could not move #${pr.number} onto main: ${(error as Error).message}`);
    } finally {
      spawnSync("git", ["worktree", "remove", "--force", dir], { stdio: "ignore" });
    }
  }
}

/**
 * The worktree, other than the ones Sandcastle keeps for this checkout, that
 * has `branch` checked out. Git refuses to check out a branch twice, so
 * Sandcastle cannot run on it. A Sandcastle worktree left in another checkout
 * of the repository blocks it the same way.
 */
function checkedOutElsewhere(branch: string): string | undefined {
  const own = join(git(["rev-parse", "--show-toplevel"]), ".sandcastle", "worktrees") + "/";
  for (const block of git(["worktree", "list", "--porcelain"]).split("\n\n")) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (path && block.includes(`\nbranch refs/heads/${branch}`) && !path.startsWith(own)) {
      return path;
    }
  }
  return undefined;
}

/**
 * Deletes the local `branch` when it holds no commits beyond main, along with
 * the Sandcastle worktree that has it checked out. Sandcastle reuses a branch
 * that exists instead of cutting a new one, so a run the agent refused (say,
 * because a dependency had not merged yet) would otherwise leave every retry
 * on the main of that earlier run. The branch has no work of its own to lose;
 * its worktree holds at most what the sandbox's `npm install` changed.
 */
function dropEmptyBranch(branch: string) {
  if (spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status !== 0) return;
  git(["fetch", "--quiet", "origin", "main"]);
  if (git(["rev-list", "--count", `origin/main..${branch}`]) !== "0") return;
  const worktree = join(git(["rev-parse", "--show-toplevel"]), ".sandcastle", "worktrees", branch);
  if (existsSync(worktree)) git(["worktree", "remove", "--force", worktree]);
  git(["branch", "-D", branch]);
  console.log(`Deleted ${branch}: it had no commits beyond main, so the run starts from the current main.`);
}

/** The id of the latest workflow run on the pull request's branch. */
function latestRunId(pr: PullRequest): string {
  return gh(["run", "list", "--branch", pr.headRefName, "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId"]);
}

/** The failed jobs' logs of a run's latest attempt, or why they could not be read. */
function failedLog(runId: string): string {
  const failed = spawnSync("gh", ["run", "view", runId, "--log-failed"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return failed.stdout || failed.stderr || "The failed jobs' logs could not be read.";
}

/** Writes the failed jobs' logs of the pull request's latest run as feedback for the implementer. */
function writeCiFeedback(pr: PullRequest): string {
  const log = cleanLog(failedLog(latestRunId(pr)), CI_LOG_LINES);
  const file = `.sandcastle/reviews/ci-pr-${pr.number}.md`;
  writeFileSync(
    file,
    [
      `CI failed on pull request #${pr.number}, also after a rerun of the failed jobs. The last ${CI_LOG_LINES} lines of the failed jobs' logs follow.`,
      "",
      "Find the cause and fix it on this branch. If the failure is on one platform or Node version only, say why in your summary. A test that is too slow or flaky on the CI runner is fixed at its cause, such as work the test repeats or processes it starts at once. Never make CI pass with a longer timeout, a skip, a retry, a looser assertion or a deleted test.",
      "",
      "```text",
      log,
      "```",
    ].join("\n"),
  );
  return file;
}

/**
 * The owner's answer to the question the issue last waited on, read from
 * GitHub, or undefined when no question waits for one.
 */
function ownerAnswer(issue: Issue, pr: PullRequest | undefined): TasteAnswer | undefined {
  const labeledAt = gh([
    "api", "--paginate", `repos/{owner}/{repo}/issues/${issue.number}/timeline`,
    "--jq", `.[] | select(.event == "labeled" and .label.name == "${NEEDS_TASTE}") | .created_at`,
  ]).split("\n").filter(Boolean).at(-1);
  const pullRequestBody = pr ? gh(["pr", "view", String(pr.number), "--json", "body", "--jq", ".body"]) : undefined;
  const asked = pullRequestBody === undefined ? labeledAt !== undefined : pendingQuestion(pullRequestBody) !== undefined;
  if (!asked) return undefined;
  interface Written { author: { login: string }; body: string; createdAt?: string; submittedAt?: string }
  const asReplies = (written: Written[], where: string): Reply[] =>
    written
      .filter((entry) => entry.body.trim() !== "")
      .map((entry) => ({ author: entry.author.login, body: entry.body, createdAt: entry.createdAt ?? entry.submittedAt ?? "", where }));
  const onIssue = JSON.parse(gh(["issue", "view", String(issue.number), "--json", "comments"])) as { comments: Written[] };
  const replies = asReplies(onIssue.comments, `issue #${issue.number}`);
  if (pr) {
    const onPullRequest = JSON.parse(gh(["pr", "view", String(pr.number), "--json", "comments,reviews"])) as {
      comments: Written[];
      reviews: Written[];
    };
    replies.push(...asReplies([...onPullRequest.comments, ...onPullRequest.reviews], `pull request #${pr.number}`));
  }
  return tasteAnswer({ owner, askedAt: labeledAt, pullRequestBody, replies });
}

/**
 * One attempt at an issue, from implementing it, or picking up its open pull
 * request, to the merge. The work's own failures come back as `failed`, so the
 * factory can retry or split the issue; a failure of the factory or of GitHub
 * comes back as `stopped`, because a retry would fail the same way.
 */
async function attempt(issue: Issue, branch: string, previousAttempt: string | undefined): Promise<AttemptResult> {
  const summaryFile = `.sandcastle/logs/summary-issue-${issue.number}.md`;
  const questionFile = `.sandcastle/logs/taste-issue-${issue.number}.md`;
  // A run that crashed writes no summary, and the one left by an earlier run would mislead the next agent.
  rmSync(summaryFile, { force: true });
  rmSync(questionFile, { force: true });
  const needsTaste = (): AttemptResult => ({
    outcome: "needs-taste",
    question: existsSync(questionFile) ? readFileSync(questionFile, "utf8").trim() : tasteQuestion(""),
    pullRequest: openPullRequest(branch)?.number,
  });
  const stopped = (reason: string): AttemptResult => ({ outcome: "stopped", reason });

  let pr = openPullRequest(branch);
  const answer = ownerAnswer(issue, pr);
  const answerArguments: string[] = [];
  if (answer) {
    const answerFile = `.sandcastle/logs/answer-issue-${issue.number}.md`;
    mkdirSync(".sandcastle/logs", { recursive: true });
    writeFileSync(answerFile, answer.feedback);
    answerArguments.push("--answer", answerFile);
    console.log(`#${issue.number}: the owner answered "${answer.question}", so the implementer applies the answer first.`);
  }
  const failed = (reason: string, details?: { heading: string; file: string }): AttemptResult => {
    const message = existsSync(summaryFile) ? readFileSync(summaryFile, "utf8").trim() : "";
    const extra = details && existsSync(details.file) ? readFileSync(details.file, "utf8").trim() : "";
    return {
      outcome: "failed",
      reason,
      summary: [
        message ? `The implementer's last message:\n\n${message}` : "",
        extra ? `${details?.heading}\n\n${extra}` : "",
        // A retry starts from main, without the pull request the owner answered on, so the answer travels in the summary.
        answer ? `The owner's answer to your earlier question:\n\n${answer.feedback}` : "",
      ].filter(Boolean).join("\n\n"),
    };
  };

  if (!pr) {
    dropEmptyBranch(branch);
    let previousAttemptArguments: string[] = [];
    if (previousAttempt) {
      const file = `.sandcastle/logs/previous-attempt-issue-${issue.number}.md`;
      mkdirSync(".sandcastle/logs", { recursive: true });
      writeFileSync(file, previousAttempt);
      previousAttemptArguments = ["--previous-attempt", file];
    }
    const implemented = tsx(".sandcastle/main.ts", [
      String(issue.number), "--branch", branch, "--base", "main",
      ...previousAttemptArguments, ...answerArguments,
    ]);
    if (implemented === TASTE_EXIT_CODE) return needsTaste();
    if (implemented !== 0) {
      return failed("the implementation did not end in a pull request. See the run log under `.sandcastle/logs/`.");
    }
    pr = openPullRequest(branch);
    if (!pr) return failed("no open pull request was found after the run.");
  } else if (answer) {
    // The draft still holds the proposal the owner answered, so the implementer applies the answer before the review sees it.
    const applied = tsx(".sandcastle/main.ts", [String(issue.number), "--branch", branch, "--base", "main", ...answerArguments]);
    if (applied === TASTE_EXIT_CODE) return needsTaste();
    if (applied !== 0) return failed(`the implementer could not apply the owner's answer on #${pr.number}.`);
    pr = openPullRequest(branch);
    if (!pr) return stopped("the pull request closed while the implementer applied the owner's answer.");
  }
  if (pr.baseRefName !== "main") {
    console.log(`#${issue.number} waits: its pull request #${pr.number} targets ${pr.baseRefName}, not main.`);
    return { outcome: "waiting" };
  }

  for (let ciFix = 0; ; ciFix++) {
    const findings = { heading: "The last review's findings:", file: `.sandcastle/reviews/pr-${pr.number}.md` };
    for (let review = 1; ; review++) {
      const verdict = tsx(".sandcastle/review.ts", [String(pr.number)]);
      if (verdict === 0) break;
      if (verdict !== 3) {
        return stopped(`the review of #${pr.number} could not run. See its output above and \`.sandcastle/logs/review-pr-${pr.number}-*.log\`.`);
      }
      if (review === MAX_REVIEWS) {
        return failed(`the reviewer still asked for changes on #${pr.number} after ${MAX_REVIEWS} reviews.`, findings);
      }
      const fixed = tsx(".sandcastle/main.ts", [
        String(issue.number), "--branch", branch, "--base", "main",
        "--feedback", findings.file,
      ]);
      if (fixed === TASTE_EXIT_CODE) return needsTaste();
      if (fixed !== 0) return failed(`the fix for the review of #${pr.number} did not land.`, findings);
    }

    pr = openPullRequest(branch);
    if (!pr) return stopped("the pull request closed during review.");
    if (pr.isDraft) gh(["pr", "ready", String(pr.number)]);
    if (await checksPass(pr)) break;
    const ciFeedback = { heading: "The CI failure:", file: writeCiFeedback(pr) };
    if (ciFix === MAX_CI_FIXES) {
      return failed(`CI still failed on #${pr.number} after ${MAX_CI_FIXES} fixes from its CI logs.`, ciFeedback);
    }
    console.log(`CI failed on #${pr.number}; giving the implementer the failed jobs' logs (fix ${ciFix + 1} of ${MAX_CI_FIXES}).`);
    const fixed = tsx(".sandcastle/main.ts", [
      String(issue.number), "--branch", branch, "--base", "main",
      "--feedback", ciFeedback.file,
    ]);
    if (fixed === TASTE_EXIT_CODE) return needsTaste();
    if (fixed !== 0) return failed(`the fix for the CI failure on #${pr.number} did not land.`, ciFeedback);
  }

  try {
    gh(["pr", "merge", String(pr.number), "--squash"]);
  } catch (error) {
    return stopped(`merging #${pr.number} failed: ${(error as Error).message}`);
  }
  console.log(`Merged #${pr.number} for #${issue.number}.`);
  restackOnto(pr);
  spawnSync("git", ["push", "--quiet", "origin", "--delete", branch], { stdio: "inherit" });
  return { outcome: "merged" };
}

/**
 * Closes the branch's pull request and deletes the branch on GitHub and here,
 * with the Sandcastle worktree that has it checked out, so the next attempt
 * starts from the current main and not from the work that failed.
 */
function discardBranch(branch: string) {
  const pr = openPullRequest(branch);
  if (pr) {
    gh(["pr", "close", String(pr.number), "--comment", "The factory closed this attempt because it did not land, and starts the issue again from main."]);
  }
  spawnSync("git", ["push", "--quiet", "origin", "--delete", branch], { stdio: "ignore" });
  const worktree = join(git(["rev-parse", "--show-toplevel"]), ".sandcastle", "worktrees", branch);
  if (existsSync(worktree)) git(["worktree", "remove", "--force", worktree]);
  spawnSync("git", ["branch", "-D", branch], { stdio: "ignore" });
  console.log(`Discarded ${branch}${pr ? ` and closed #${pr.number}` : ""}, so the next attempt starts from main.`);
}

/** Runs the splitting agent on the issue and returns the numbers of the issues it filed. */
function splitIssue(issue: Issue, attempts: string): number[] {
  mkdirSync(".sandcastle/logs", { recursive: true });
  const attemptsFile = `.sandcastle/logs/attempts-issue-${issue.number}.md`;
  const piecesFile = `.sandcastle/logs/split-issue-${issue.number}.json`;
  writeFileSync(attemptsFile, attempts);
  rmSync(piecesFile, { force: true });
  if (tsx(".sandcastle/split.ts", [String(issue.number), "--attempts", attemptsFile]) !== 0 || !existsSync(piecesFile)) {
    throw new Error(`the splitting agent filed no issues. See \`.sandcastle/logs/split-issue-${issue.number}.log\`.`);
  }
  const pieces = JSON.parse(readFileSync(piecesFile, "utf8")) as number[];
  console.log(`Split #${issue.number} into ${pieces.map((number) => `#${number}`).join(", ")}.`);
  return pieces;
}

async function build(issue: Issue): Promise<BuildOutcome> {
  const branch = `issue-${issue.number}`;
  console.log(`\n=== #${issue.number} ${issue.title} ===`);

  const elsewhere = checkedOutElsewhere(branch);
  if (elsewhere) {
    needsHuman(
      issue.number,
      `the branch \`${branch}\` is checked out in another worktree, so Sandcastle cannot use it. Remove that worktree on the factory's host, then take the \`${NEEDS_HUMAN}\` label off.`,
    );
    return { outcome: "needs-human" };
  }

  return buildWithRecovery(issue, {
    attempt: (previousAttempt) => {
      if (previousAttempt) console.log(`#${issue.number}: the first attempt did not land; trying once more from main.`);
      return attempt(issue, branch, previousAttempt);
    },
    discard: () => discardBranch(branch),
    split: async (attempts) => splitIssue(issue, attempts),
    needsHuman: (reason) => needsHuman(issue.number, reason),
  });
}

async function pass() {
  const issues = queueOrder(
    JSON.parse(
      gh(["issue", "list", "--state", "open", "--limit", "200", "--json", "number,title,body,author,labels"]),
    ) as Issue[],
  );
  const open = new Set(issues.map((i) => i.number));
  // A pass that threw may have left flakes here, and this pass's issue list already holds them.
  filedFlakes.length = 0;

  let queue = only.length
    ? only.map((n) => issues.find((i) => i.number === n)).filter((i): i is Issue => Boolean(i))
    : issues;

  const merged: number[] = [];
  const split: string[] = [];
  const waiting: string[] = [];
  const stuck: number[] = [];
  const taste: number[] = [];
  // Every issue that waits on the owner, from all open issues, so the status
  // issue lists it on every pass, including one limited to named issues.
  const waitsOnOwner = new Map<number, string>();
  for (const issue of issues.filter((i) => i.author.login === owner)) {
    const label = issue.labels.find((l) => l.name === NEEDS_TASTE || l.name === NEEDS_HUMAN);
    if (label) waitsOnOwner.set(issue.number, label.name);
  }
  const summary = (running: string | undefined, releaseReady?: string): PassSummary => ({
    time: new Date().toISOString(),
    running,
    merged,
    split,
    waiting,
    openAlerts: [
      ...[...waitsOnOwner].sort(([a], [b]) => a - b).map(([number, label]) => waitingOnOwner(number, label)),
      ...(releaseReady ? [releaseReady] : []),
    ],
  });
  // The issues the factory would still build or wait on, for the release check.
  let remaining = 0;

  for (let issue = queue.shift(); issue; issue = queue.shift()) {
    if (issue.author.login !== owner) continue;
    if (/\*\*Owner task|do this one by hand/i.test(issue.body)) continue;
    if (issue.labels.some((l) => l.name === STATUS_LABEL)) continue;
    if (issue.labels.some((l) => l.name === NEEDS_HUMAN)) {
      stuck.push(issue.number);
      remaining++;
      continue;
    }
    if (issue.labels.some((l) => l.name === NEEDS_TASTE)) {
      taste.push(issue.number);
      remaining++;
      continue;
    }
    const waitsOn = blockers(issue.body, open);
    if (waitsOn.length > 0) {
      waiting.push(`#${issue.number} waits on ${waitsOn.map((n) => `#${n}`).join(", ")}`);
      remaining++;
      continue;
    }
    publishStatus(summary(`#${issue.number} ${issue.title}`), board);
    // The Mac stays awake through an issue's work, and may sleep between issues and passes.
    const letSleep = keepAwake(spawn, process.pid);
    let result: BuildOutcome;
    try {
      result = await build(issue);
    } finally {
      letSleep();
    }
    const added: number[] = [];
    if (result.outcome === "merged") {
      merged.push(issue.number);
      open.delete(issue.number);
    } else if (result.outcome === "split") {
      split.push(`#${issue.number} into ${result.pieces.map((n) => `#${n}`).join(", ")}`);
      open.delete(issue.number);
      added.push(...result.pieces);
    } else if (result.outcome === "needs-human") {
      stuck.push(issue.number);
      waitsOnOwner.set(issue.number, NEEDS_HUMAN);
      remaining++;
    } else if (result.outcome === "needs-taste") {
      gh(["issue", "edit", String(issue.number), "--add-label", NEEDS_TASTE]);
      if (result.pullRequest === undefined) {
        gh(["issue", "comment", String(issue.number), "--body-file", "-"], `${TASTE_COMMENT} ${result.question}`);
      }
      taste.push(issue.number);
      waitsOnOwner.set(issue.number, NEEDS_TASTE);
      remaining++;
    } else {
      waiting.push(`#${issue.number} waits on its stacked pull request`);
      remaining++;
    }
    const message = outcomeAlert(issue.number, result);
    if (message) alert(message);
    // A flake filed during this issue's checks goes ahead of the issues still
    // queued, and the pieces of a split join them in number order, which is
    // their dependency order. A run limited to named issues leaves both for the
    // next full pass.
    added.push(...filedFlakes.splice(0));
    if (added.length > 0 && only.length === 0) {
      const filed = added.map(
        (number) => JSON.parse(gh(["issue", "view", String(number), "--json", "number,title,body,author,labels"])) as Issue,
      );
      for (const filedIssue of filed) open.add(filedIssue.number);
      queue = queueOrder([...queue, ...filed]);
    }
  }

  const list = (numbers: number[]) => (numbers.length ? numbers.map((n) => `#${n}`).join(", ") : "none");
  console.log(`\nPass finished at ${new Date().toLocaleString()}.`);
  console.log(`  Merged: ${list(merged)}`);
  console.log(`  Split: ${split.length ? split.join("; ") : "none"}`);
  console.log(`  Waiting: ${waiting.length ? waiting.join("; ") : "none"}`);
  console.log(`  Needs a person (labeled ${NEEDS_HUMAN}; see each issue's last comment): ${list(stuck)}`);
  console.log(`  Needs the owner's decision (labeled ${NEEDS_TASTE}; see each draft pull request): ${list(taste)}`);

  // A pass limited to named issues does not see the whole queue, so it cannot tell that the queue is empty.
  let releaseReady: string | undefined;
  if (only.length === 0) {
    const lastAlerted = existsSync(RELEASE_ALERTED) ? readFileSync(RELEASE_ALERTED, "utf8").trim() : undefined;
    const state = releaseState(remaining === 0);
    const release = releaseAlert(state, lastAlerted);
    releaseReady = release.ready;
    if (release.send && release.ready) {
      alert(`${release.ready} The factory does not release; you decide when.`);
      writeFileSync(RELEASE_ALERTED, `${state.mainCommit}\n`);
    }
  }
  publishStatus(summary(undefined, releaseReady), board);
}

/**
 * What the release check reads: the open milestones from GitHub, and main's
 * commit, last tag and the files changed since that tag from git.
 * @param queueEmpty True when no open issue is left for the factory to build or wait on.
 * @returns The state {@link releaseAlert} decides on.
 */
function releaseState(queueEmpty: boolean): ReleaseState {
  git(["fetch", "--quiet", "--tags", "origin", "main"]);
  const mainCommit = git(["rev-parse", "origin/main"]);
  const described = spawnSync("git", ["describe", "--tags", "--abbrev=0", "origin/main"], { encoding: "utf8" });
  const lastTag = described.status === 0 ? described.stdout.trim() : undefined;
  const changed = lastTag ? git(["diff", "--name-only", lastTag, "origin/main"]) : git(["ls-tree", "-r", "--name-only", "origin/main"]);
  const milestones = JSON.parse(
    gh(["api", "repos/{owner}/{repo}/milestones?state=open", "--jq", "[.[] | {title, openIssues: .open_issues, closedIssues: .closed_issues}]"]),
  ) as ReleaseState["milestones"];
  return { milestones, queueEmpty, lastTag, changedSinceTag: changed.split("\n").filter(Boolean), mainCommit };
}

do {
  try {
    await pass();
  } catch (error) {
    // In watch mode a failed GitHub call (a network drop, an outage) must not
    // end the factory; the next pass retries. A single run still fails loudly.
    if (!watch) throw error;
    console.error(`\nThe pass failed and will be retried: ${(error as Error).message}`);
  }
  if (watch) {
    console.log(`Next pass in ${WATCH_INTERVAL_MS / 60_000} minutes.`);
    await sleep(WATCH_INTERVAL_MS);
  }
} while (watch);
