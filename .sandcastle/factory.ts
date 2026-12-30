import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventWaiter, waitForChecks, type RollupEntry } from "./checks.ts";
import { conflictTask, landOnMain, rebaseOnto, type BranchUpdate } from "./conflicts.ts";
import {
  addedRuntimeDependencies,
  DEPENDABOT_AUTHOR,
  dependabotStep,
  newestPullRequests,
  onlyDependabotCommits,
  parseUpdate,
  runtimeDependencyReason,
  type PackageFiles,
} from "./dependabot.ts";
import { cleanLog, fileFlake, FLAKE_LABEL, queueOrder } from "./flakes.ts";
import {
  ensureStatusIssue,
  githubStatus,
  leaveForNextPass,
  macNotification,
  needsHumanAlert,
  OUTBOX_FILE,
  passSummary,
  queueEmpty,
  releaseAlert,
  releaseReadiness,
  sendAlert,
  startPass,
  statusBody,
  userFacingChanges,
  type Alert,
  type Milestone,
  type PassStatus,
} from "./alerts.ts";
import { buildWithRecovery, splitFrom, type AttemptResult, type BuildOutcome } from "./recovery.ts";
import { commandRunner, keepAwake } from "./service.ts";
import {
  ASKED_FILE,
  askedQuestion,
  askOwner,
  draftStep,
  forgetQuestion,
  markLabeled,
  NEEDS_HUMAN,
  NEEDS_TASTE,
  questionIn,
  TASTE_EXIT,
  triage,
  withoutQuestion,
} from "./taste.ts";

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
 * Main may move while a pull request is in review, so before the merge, and
 * after a merge that fails, the factory rebases the branch onto main
 * (`conflicts.ts`). A clean rebase is pushed with `--force-with-lease` and
 * merges once CI passes again. When the rebase conflicts, the implementer
 * replays the pull request onto main in the sandbox (`main.ts --rebase`), and
 * the result goes through review and CI before the merge. A conflict the
 * implementer cannot resolve gets the retry from main below, and then the
 * `needs-human` label instead of a split.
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
 * as an owner task, or labeled `needs-human` or `needs-taste`, is skipped.
 * Every pass ends with a summary of what merged, what waits and the open
 * alerts, because the factory otherwise looks the same whether it is idle or
 * stuck.
 *
 * After the issues, a full pass takes Dependabot's open pull requests, oldest
 * first, and only the newest one for each dependency (`dependabot.ts`). A patch
 * or minor update that passes CI merges with no agent run. A major update, or
 * one that fails CI, goes to an agent that fixes the code on Dependabot's
 * branch (`main.ts --pull-request`), and then through review and CI as an
 * issue's pull request does. An update that adds a runtime dependency, and one
 * the agent cannot get through, is labeled `needs-human` with the reason in a
 * comment, and the factory moves on.
 *
 * When the implementer finds that a change needs the owner's taste, it asks a
 * question, and `main.ts` opens the pull request as a draft with the question
 * at its top (`taste.ts`). The factory labels the issue `needs-taste`, alerts
 * the owner and goes on to the next issue. Once the owner answers in the
 * issue's text and takes the label off, the draft goes through review and CI.
 *
 * The factory reports to a pinned issue titled "Factory status", which it
 * rewrites when it starts an issue and after every pass (`alerts.ts`). It
 * alerts the owner, with a macOS notification and a comment on that issue that
 * mentions them, only for a change that needs taste, an issue from a split
 * that it labels `needs-human`, and a ready release: a milestone with every issue closed, or
 * an empty queue with user-facing changes on main since the last tag. The
 * release alert fires once for each main commit.
 */
const MAX_REVIEWS = 3;
const MAX_CI_FIXES = 2;
const CI_LOG_LINES = 150;
const WATCH_INTERVAL_MS = 5 * 60_000;
const LOCK = ".sandcastle/factory.lock";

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
  body: string;
}
interface DependabotPullRequest extends PullRequest {
  title: string;
  labels: { name: string }[];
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

const repository = JSON.parse(gh(["repo", "view", "--json", "owner,name"])) as { owner: { login: string }; name: string };
const owner = repository.owner.login;
gh(["label", "create", NEEDS_HUMAN, "--color", "d93f0b", "--force", "--description", "The factory could not finish this; a person decides"]);
gh(["label", "create", NEEDS_TASTE, "--color", "5319e7", "--force", "--description", "A draft pull request waits for the owner's answer to its question"]);
gh(["label", "create", FLAKE_LABEL, "--color", "fbca04", "--force", "--description", "A check that failed and passed on a rerun of the same commit"]);

const statusIssue = githubStatus(commandRunner, owner);
const alertChannels = { notification: macNotification(commandRunner, `${repository.name} factory`), comment: statusIssue.comment };

/**
 * Raises an alert for the owner and sends it, along with any alert whose
 * delivery failed before, as a macOS notification and a status issue comment.
 */
function alert(raised: Alert) {
  if (sendAlert(OUTBOX_FILE, raised, alertChannels)) console.error(`Alert for the owner: ${raised.message}`);
}

/** Flake issues filed since the pass last looked, so it can put them first. */
const filedFlakes: number[] = [];

// GitHub numbers pull requests as issues, so `gh issue` labels and comments on either.
function needsHuman(issue: number, reason: string, kind: "issue" | "pull request" = "issue", splitFromIssue?: number) {
  console.error(`#${issue}: ${reason}`);
  gh(["issue", "edit", String(issue), "--add-label", NEEDS_HUMAN]);
  gh(["issue", "comment", String(issue), "--body-file", "-"], `The factory stopped on this ${kind}: ${reason}`);
  const raised = needsHumanAlert(issue, splitFromIssue, new Date());
  if (raised) alert(raised);
}

function openPullRequest(branch: string): PullRequest | undefined {
  const prs = JSON.parse(
    gh(["pr", "list", "--head", branch, "--state", "open", "--json", "number,headRefName,headRefOid,baseRefName,isDraft,body"]),
  ) as PullRequest[];
  return prs[0];
}

/**
 * The result of a run whose implementer asked the owner a question, which
 * `main.ts` saved beside the run's summary.
 * @param subject The run's subject, such as `issue-12`.
 */
function askedOwner(subject: string): AttemptResult {
  const file = `.sandcastle/logs/question-${subject}.md`;
  return { outcome: "needs-taste", question: existsSync(file) ? readFileSync(file, "utf8").trim() : "(the run saved no question; read the draft pull request)" };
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
  // A Dependabot pull request can fail CI before any review has made this directory.
  mkdirSync(".sandcastle/reviews", { recursive: true });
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
 * Rebases the pull request's branch onto main, as GitHub has them, and pushes
 * it when the rebase applies cleanly. The lease names the head the factory
 * reviewed, so a push someone made since is not overwritten.
 */
function updateBranch(pr: PullRequest): BranchUpdate {
  git(["fetch", "--quiet", "origin", "main", pr.headRefName]);
  const update = rebaseOnto(".", pr.headRefOid, "origin/main");
  if (update.outcome !== "rebased") return update;
  git(["push", "--quiet", `--force-with-lease=${pr.headRefName}:${pr.headRefOid}`, "origin", `${update.head}:refs/heads/${pr.headRefName}`]);
  // Keep the local branch in step, because the implementer's next fix runs on it and pushes without force.
  const worktree = join(git(["rev-parse", "--show-toplevel"]), ".sandcastle", "worktrees", pr.headRefName);
  if (existsSync(worktree)) git(["worktree", "remove", "--force", worktree]);
  git(["branch", "--force", pr.headRefName, update.head]);
  console.log(`Rebased #${pr.number} onto main and pushed it; CI checks it again before the merge.`);
  return update;
}

/** Writes the conflict task for the implementer, from `conflicts.ts`, and returns its file. */
function writeConflictTask(pr: PullRequest, files: string[]): string {
  const file = `.sandcastle/reviews/conflict-pr-${pr.number}.md`;
  mkdirSync(".sandcastle/reviews", { recursive: true });
  writeFileSync(file, conflictTask(pr.number, pr.headRefOid, files));
  return file;
}

type Failed = (reason: string, details?: { heading: string; file: string }) => Extract<AttemptResult, { outcome: "failed" }>;

/**
 * Builds an attempt's `failed` result from the implementer's last message,
 * and the review findings or CI log that stopped it. It removes the summary
 * left by an earlier run first, because a run that crashed writes none, and
 * the old one would mislead the next agent.
 */
function failure(summaryFile: string): Failed {
  rmSync(summaryFile, { force: true });
  return (reason, details) => {
    const message = existsSync(summaryFile) ? readFileSync(summaryFile, "utf8").trim() : "";
    const extra = details && existsSync(details.file) ? readFileSync(details.file, "utf8").trim() : "";
    return {
      outcome: "failed",
      reason,
      summary: [
        message ? `The implementer's last message:\n\n${message}` : "",
        extra ? `${details?.heading}\n\n${extra}` : "",
      ].filter(Boolean).join("\n\n"),
    };
  };
}

const stopped = (reason: string): AttemptResult => ({ outcome: "stopped", reason });

/**
 * Reviews the branch's pull request and lets the implementer fix what the
 * review finds, up to three reviews, then waits for CI. When CI fails after a
 * rerun, the implementer gets the failing jobs' logs and the review starts
 * over, up to two times.
 * @param fix Runs the implementer on the branch with a feedback file, and returns its exit status.
 * @param asked The result when a fix asked the owner a question instead.
 * @returns The pull request as CI last checked it, once the review approves and CI passes, or why it did not get there.
 */
async function reviewAndCheck(
  branch: string,
  pr: PullRequest,
  fix: (feedbackFile: string) => number | null,
  failed: Failed,
  asked: () => AttemptResult,
): Promise<{ outcome: "ready"; pr: PullRequest } | AttemptResult> {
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
      const fixed = fix(findings.file);
      if (fixed === TASTE_EXIT) return asked();
      if (fixed !== 0) return failed(`the fix for the review of #${pr.number} did not land.`, findings);
    }

    const reviewed = openPullRequest(branch);
    if (!reviewed) return stopped("the pull request closed during review.");
    pr = reviewed;
    if (pr.isDraft) gh(["pr", "ready", String(pr.number)]);
    if (await checksPass(pr)) return { outcome: "ready", pr };
    const ciFeedback = { heading: "The CI failure:", file: writeCiFeedback(pr) };
    if (ciFix === MAX_CI_FIXES) {
      return failed(`CI still failed on #${pr.number} after ${MAX_CI_FIXES} fixes from its CI logs.`, ciFeedback);
    }
    console.log(`CI failed on #${pr.number}; giving the implementer the failed jobs' logs (fix ${ciFix + 1} of ${MAX_CI_FIXES}).`);
    const fixed = fix(ciFeedback.file);
    if (fixed === TASTE_EXIT) return asked();
    if (fixed !== 0) return failed(`the fix for the CI failure on #${pr.number} did not land.`, ciFeedback);
  }
}

/**
 * Squash-merges the pull request, if its head is still the commit CI checked,
 * moves the pull requests stacked on it onto main, and deletes its branch.
 */
function merge(pr: PullRequest): AttemptResult {
  try {
    gh(["pr", "merge", String(pr.number), "--squash", "--match-head-commit", pr.headRefOid]);
  } catch (error) {
    return stopped(`merging #${pr.number} failed: ${(error as Error).message}`);
  }
  restackOnto(pr);
  spawnSync("git", ["push", "--quiet", "origin", "--delete", pr.headRefName], { stdio: "inherit" });
  return { outcome: "merged" };
}

/**
 * One attempt at an issue, from implementing it, or picking up its open pull
 * request, to the merge. The work's own failures come back as `failed`, so the
 * factory can retry or split the issue; a failure of the factory or of GitHub
 * comes back as `stopped`, because a retry would fail the same way.
 */
async function attempt(issue: Issue, branch: string, previousAttempt: string | undefined): Promise<AttemptResult> {
  const failed = failure(`.sandcastle/logs/summary-issue-${issue.number}.md`);
  // The draft's body holds the question exactly as `draftStep` reads it on a later pass.
  const asked = (): AttemptResult => {
    const question = questionIn(openPullRequest(branch)?.body ?? "");
    return question ? { outcome: "needs-taste", question } : askedOwner(`issue-${issue.number}`);
  };

  let pr = openPullRequest(branch);
  if (!pr) {
    dropEmptyBranch(branch);
    let previousAttemptArguments: string[] = [];
    if (previousAttempt) {
      const file = `.sandcastle/logs/previous-attempt-issue-${issue.number}.md`;
      mkdirSync(".sandcastle/logs", { recursive: true });
      writeFileSync(file, previousAttempt);
      previousAttemptArguments = ["--previous-attempt", file];
    }
    const implemented = tsx(".sandcastle/main.ts", [String(issue.number), "--branch", branch, "--base", "main", ...previousAttemptArguments]);
    if (implemented === TASTE_EXIT) return asked();
    if (implemented !== 0) {
      return failed("the implementation did not end in a pull request. See the run log under `.sandcastle/logs/`.");
    }
    pr = openPullRequest(branch);
    if (!pr) return failed("no open pull request was found after the run.");
  }
  if (pr.baseRefName !== "main") {
    console.log(`#${issue.number} waits: its pull request #${pr.number} targets ${pr.baseRefName}, not main.`);
    return { outcome: "waiting" };
  }
  const draft = draftStep(pr, askedQuestion(ASKED_FILE, issue.number));
  if (draft.step === "ask") {
    console.log(`#${pr.number} asks the owner a question the factory has not labeled #${issue.number} for yet; labeling it now.`);
    return { outcome: "needs-taste", question: draft.question };
  }
  // The owner answered in the issue's text, and the review checks the draft against that answer.
  if (draft.step === "answered") {
    gh(["pr", "edit", String(pr.number), "--body", withoutQuestion(pr.body)]);
    forgetQuestion(ASKED_FILE, issue.number);
    console.log(`The owner answered the question on #${pr.number}; reviewing it against #${issue.number} as it reads now.`);
  }

  const fix = (feedbackFile: string) =>
    tsx(".sandcastle/main.ts", [String(issue.number), "--branch", branch, "--base", "main", "--feedback", feedbackFile]);
  const landing = await reviewAndCheck(branch, pr, fix, failed, asked);
  if (landing.outcome !== "ready") return landing;
  let ready = landing.pr;
  const reviewed = async () => {
    const result = await reviewAndCheck(branch, ready, fix, failed, asked);
    if (result.outcome !== "ready") return result;
    ready = result.pr;
    return { outcome: "ready" as const };
  };
  const result = await landOnMain(ready.number, {
    update: () => {
      const update = updateBranch(ready);
      if (update.outcome === "rebased") ready = { ...ready, headRefOid: update.head };
      return update;
    },
    checks: () => checksPass(ready),
    fixChecks: async () => {
      const ciFeedback = { heading: "The CI failure:", file: writeCiFeedback(ready) };
      console.log(`CI failed on #${ready.number} after its rebase onto main; giving the implementer the failed jobs' logs.`);
      const fixed = fix(ciFeedback.file);
      if (fixed === TASTE_EXIT) return asked();
      if (fixed !== 0) return failed(`the fix for the CI failure on #${ready.number} after its rebase onto main did not land.`, ciFeedback);
      return reviewed();
    },
    resolve: async (files) => {
      const conflict = { heading: "The conflict:", file: writeConflictTask(ready, files) };
      console.log(`#${ready.number} conflicts with main in ${files.join(", ")}; the implementer replays it onto main.`);
      if (tsx(".sandcastle/main.ts", [String(issue.number), "--branch", branch, "--base", "main", "--rebase", "--feedback", conflict.file]) === 0) {
        return { resolved: true };
      }
      return { resolved: false, summary: failed("", conflict).summary };
    },
    review: reviewed,
    merge: () => merge(ready),
  });
  if (result.outcome === "merged") console.log(`Merged #${ready.number} for #${issue.number}.`);
  return result;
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
    needsHuman: (reason) => needsHuman(issue.number, reason, "issue", splitFrom(issue.body)),
  });
}

/** The package files at a git ref, either of which may be missing. */
function packageFiles(ref: string): PackageFiles {
  const show = (file: string) => {
    const shown = spawnSync("git", ["show", `${ref}:${file}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return shown.status === 0 ? shown.stdout : undefined;
  };
  return { manifest: show("package.json"), lockfile: show("package-lock.json") };
}

/** The runtime packages the branch on GitHub adds over main, fetching both first. */
function runtimeAdditions(branch: string): string[] {
  git(["fetch", "--quiet", "origin", "main", branch]);
  return addedRuntimeDependencies(packageFiles("origin/main"), packageFiles(`origin/${branch}`));
}

/**
 * Merges a Dependabot pull request. When Dependabot rebased the branch after
 * its checks ran, the merge refuses the new head, and the factory leaves the
 * pull request for the next pass, which checks the new head.
 */
function mergeDependabot(pr: PullRequest): AttemptResult {
  const result = merge(pr);
  if (result.outcome === "stopped" && openPullRequest(pr.headRefName)?.headRefOid !== pr.headRefOid) {
    console.log(`The branch of #${pr.number} moved after its checks ran; the next pass takes its new head.`);
    return { outcome: "waiting" };
  }
  return result;
}

/**
 * Takes one Dependabot pull request as far as it goes: a merge with no agent
 * run, or an agent's fix through review and CI to a merge. When it does not
 * get there, it is labeled `needs-human` with the reason, and what the agent
 * found, in a comment. It is not retried or split as an issue is, because the
 * update is the whole change.
 */
async function updateDependency(pr: DependabotPullRequest): Promise<BuildOutcome["outcome"]> {
  const branch = pr.headRefName;
  console.log(`\n=== Dependabot #${pr.number} ${pr.title} ===`);
  const leave = (result: AttemptResult): BuildOutcome["outcome"] => {
    if (result.outcome === "merged") console.log(`Merged Dependabot #${pr.number}.`);
    if (result.outcome === "merged" || result.outcome === "waiting") return result.outcome;
    const found = result.outcome === "failed" && result.summary ? `\n\n${result.summary}` : "";
    const reason = result.outcome === "needs-taste" ? `the agent asked the owner: ${result.question}` : result.reason;
    needsHuman(pr.number, `${reason}${found}`, "pull request");
    return "needs-human";
  };

  const elsewhere = checkedOutElsewhere(branch);
  if (elsewhere) {
    return leave(stopped(`the branch \`${branch}\` is checked out in ${elsewhere}, so Sandcastle cannot use it. Remove that worktree on the factory's host, then take the \`${NEEDS_HUMAN}\` label off.`));
  }

  const update = parseUpdate(pr.title, pr.body);
  const added = runtimeAdditions(branch);
  const checksPassed = await checksPass(pr);
  const authors = git(["log", "--format=%ae", `origin/main..origin/${branch}`]).split("\n").filter(Boolean);
  const step = dependabotStep({ update, addedRuntimeDependencies: added, checksPassed, onlyDependabotCommits: onlyDependabotCommits(authors) });
  if (step.action === "needs-human") return leave(stopped(step.reason));
  if (step.action === "merge") return leave(mergeDependabot(pr));

  console.log(`#${pr.number} goes to an agent because ${step.reason}`);
  const failed = failure(`.sandcastle/logs/summary-pr-${pr.number}.md`);
  const fix = (feedbackFile?: string) =>
    tsx(".sandcastle/main.ts", [String(pr.number), "--pull-request", ...(feedbackFile ? ["--feedback", feedbackFile] : [])]);
  const ciFailure = checksPassed ? undefined : { heading: "The CI failure:", file: writeCiFeedback(pr) };
  if (fix(ciFailure?.file) !== 0) {
    return leave(failed(`the agent's fix for #${pr.number} did not pass the repository's checks or did not finish. See the run log under \`.sandcastle/logs/\`.`, ciFailure));
  }
  const fixed = openPullRequest(branch);
  if (!fixed) return leave(stopped("the pull request closed during the fix."));
  const landing = await reviewAndCheck(branch, fixed, fix, failed, () => askedOwner(`pr-${pr.number}`));
  if (landing.outcome !== "ready") return leave(landing);
  // The agent's fix may have added a runtime dependency that Dependabot's update did not.
  const addedByFix = runtimeAdditions(branch);
  if (addedByFix.length > 0) return leave(stopped(runtimeDependencyReason(addedByFix)));
  return leave(mergeDependabot(landing.pr));
}

/** The pass in progress, and the status issue it reports to, so a pass that throws can still report. */
let current: { status: PassStatus; issue: number } | undefined;

/** Rewrites the status issue with the pass in progress. */
function report() {
  if (current) statusIssue.rewrite(current.issue, current.status);
}

/**
 * Whether a release is ready, from main and its tags on GitHub and the open
 * milestones, fetching them first.
 * @param queueEmpty Whether the pass left nothing in the queue.
 * @returns Main's commit, and why a release is ready, if it is.
 */
function releaseState(queueEmpty: boolean): { commit: string; reason: string | undefined } {
  git(["fetch", "--quiet", "--tags", "origin", "main"]);
  const commit = git(["rev-parse", "origin/main"]);
  const milestones = gh([
    "api", "--paginate", "repos/{owner}/{repo}/milestones?state=open&per_page=100",
    "--jq", ".[] | {title, openIssues: .open_issues, closedIssues: .closed_issues}",
  ])
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Milestone);
  const described = spawnSync("git", ["describe", "--tags", "--abbrev=0", "origin/main"], { encoding: "utf8" });
  const lastTag = described.status === 0 ? described.stdout.trim() : undefined;
  const changed = (lastTag ? git(["diff", "--name-only", lastTag, "origin/main"]) : git(["ls-tree", "-r", "--name-only", "origin/main"]))
    .split("\n")
    .filter(Boolean);
  const userFacing = userFacingChanges(changed, {
    before: lastTag ? packageFiles(lastTag).manifest : undefined,
    after: packageFiles("origin/main").manifest,
  });
  return { commit, reason: releaseReadiness({ milestones, queueEmpty, userFacing, lastTag }) };
}

async function pass() {
  current = undefined;
  const status = startPass(new Date());
  current = { status, issue: ensureStatusIssue(statusIssue.tracker, statusBody(status), (message) => console.error(message)) };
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

  const { merged, split, waiting } = status;
  const stuck = status.needsHuman;
  for (let issue = queue.shift(); issue; issue = queue.shift()) {
    const step = triage(issue, { owner, open });
    if (step.step === "skip") continue;
    if (step.step === "needs-human") {
      stuck.push(issue.number);
      continue;
    }
    // The draft waits for the owner, and the queue goes on to the next issue.
    if (step.step === "needs-taste") {
      // A factory that stopped right after labeling the issue learns of the label here.
      markLabeled(ASKED_FILE, issue.number);
      status.needsTaste.push(issue.number);
      continue;
    }
    if (step.step === "waits") {
      waiting.push(`#${issue.number} waits on ${step.on.map((n) => `#${n}`).join(", ")}`);
      continue;
    }
    status.running = `#${issue.number} ${issue.title}`;
    report();
    // The Mac stays awake through an issue's work, and may sleep between issues and passes.
    const letSleep = keepAwake(spawn, process.pid);
    let result: BuildOutcome;
    try {
      result = await build(issue);
    } finally {
      letSleep();
      status.running = undefined;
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
    } else if (result.outcome === "needs-taste") {
      const number = issue.number;
      askOwner(ASKED_FILE, number, result.question, new Date(), {
        alert,
        label: () => gh(["issue", "edit", String(number), "--add-label", NEEDS_TASTE]),
      });
      status.needsTaste.push(number);
    } else {
      waiting.push(`#${issue.number} waits on its stacked pull request`);
    }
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

  // Dependency updates go after the owner's issues, which they never block. A
  // run limited to named issues leaves them for the next full pass.
  if (only.length === 0) {
    const { current, superseded } = newestPullRequests(
      JSON.parse(
        gh(["pr", "list", "--author", DEPENDABOT_AUTHOR, "--state", "open", "--limit", "100", "--json", "number,title,body,headRefName,headRefOid,baseRefName,isDraft,labels"]),
      ) as DependabotPullRequest[],
    );
    for (const old of superseded) console.log(`Leaving Dependabot #${old.number} alone: a newer pull request updates the same dependency.`);
    for (const pr of current) {
      if (pr.labels.some((l) => l.name === NEEDS_HUMAN)) {
        stuck.push(pr.number);
        continue;
      }
      if (pr.baseRefName !== "main") {
        waiting.push(`Dependabot #${pr.number} targets ${pr.baseRefName}, not main`);
        continue;
      }
      status.running = `Dependabot #${pr.number} ${pr.title}`;
      report();
      const letSleep = keepAwake(spawn, process.pid);
      let outcome: BuildOutcome["outcome"];
      try {
        outcome = await updateDependency(pr);
      } catch (error) {
        // One pull request the factory cannot handle must not hold back the rest on every pass.
        needsHuman(pr.number, `the factory failed on it: ${(error as Error).message}`, "pull request");
        outcome = "needs-human";
      } finally {
        letSleep();
        status.running = undefined;
      }
      if (outcome === "merged") merged.push(pr.number);
      else if (outcome === "needs-human") stuck.push(pr.number);
      else waiting.push(`Dependabot #${pr.number} waits for its new head's checks`);
    }
    // A flake filed during a Dependabot pull request's checks waits for the next
    // pass, which puts it first.
    leaveForNextPass(status, filedFlakes.splice(0));
  }

  // A release is ready only once the queue is empty, and a run limited to
  // named issues does not know whether it is.
  if (only.length === 0) {
    const release = releaseState(queueEmpty(status));
    status.release = release.reason;
    if (release.reason) alert(releaseAlert(release.commit, release.reason));
  }

  status.finished = new Date().toISOString();
  console.log("");
  for (const line of passSummary(status)) console.log(`  ${line}`);
  report();
  // A notification or comment that failed earlier is tried again on every pass.
  sendAlert(OUTBOX_FILE, undefined, alertChannels);
}

do {
  try {
    await pass();
  } catch (error) {
    if (current) {
      current.status.error = (error as Error).message;
      current.status.finished = new Date().toISOString();
      current.status.running = undefined;
      try {
        report();
      } catch {
        // GitHub is likely what failed; the log still has the error.
      }
    }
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
