import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventWaiter, waitForChecks, type RollupEntry } from "./checks.ts";
import { cleanLog, fileFlake, FLAKE_LABEL, queueOrder } from "./flakes.ts";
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
 * the pull request), review it with a second agent (`review.ts`), let the
 * implementer fix what the review found, up to three reviews, and wait for CI.
 * When CI fails after a rerun, the implementer gets the failing jobs' logs as
 * feedback and the review starts over, up to two times. A check that fails and
 * then passes on the rerun is a flake: the factory files an issue labeled
 * `flake` for it and does not hold the pull request back. Then squash-merge. An
 * issue that cannot get there is labeled `needs-human`, with the reason in a
 * comment, and the factory moves on.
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
 * factory otherwise looks the same whether it is idle or stuck.
 */
const MAX_REVIEWS = 3;
const MAX_CI_FIXES = 2;
const CI_LOG_LINES = 150;
const WATCH_INTERVAL_MS = 5 * 60_000;
const LOCK = ".sandcastle/factory.lock";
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

/** Flake issues filed since the pass last looked, so it can put them first. */
const filedFlakes: number[] = [];

function needsHuman(issue: number, reason: string): "needs-human" {
  console.error(`#${issue}: ${reason}`);
  gh(["issue", "edit", String(issue), "--add-label", NEEDS_HUMAN]);
  gh(["issue", "comment", String(issue), "--body-file", "-"], `The factory stopped on this issue: ${reason}`);
  return "needs-human";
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

type Outcome = "merged" | "needs-human" | "waiting";

/** Issues this one waits on, from lines such as `Depends on #12, #13` or `Blocked by #12`. */
function dependencies(issue: Issue): number[] {
  const found = new Set<number>();
  for (const line of issue.body.match(/^[\s*_-]*(?:depends on|blocked by)\b.*$/gim) ?? []) {
    for (const match of line.matchAll(/#(\d+)/g)) found.add(Number(match[1]));
  }
  return [...found];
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

async function build(issue: Issue): Promise<Outcome> {
  const branch = `issue-${issue.number}`;
  console.log(`\n=== #${issue.number} ${issue.title} ===`);

  const elsewhere = checkedOutElsewhere(branch);
  if (elsewhere) {
    return needsHuman(
      issue.number,
      `the branch \`${branch}\` is checked out in another worktree, so Sandcastle cannot use it. Remove that worktree on the factory's host, then take the \`${NEEDS_HUMAN}\` label off.`,
    );
  }

  let pr = openPullRequest(branch);
  if (!pr) {
    dropEmptyBranch(branch);
    if (tsx(".sandcastle/main.ts", [String(issue.number), "--branch", branch, "--base", "main"]) !== 0) {
      return needsHuman(issue.number, "the implementation did not end in a pull request. See the run log under `.sandcastle/logs/`.");
    }
    pr = openPullRequest(branch);
    if (!pr) return needsHuman(issue.number, "no open pull request was found after the run.");
  }
  if (pr.baseRefName !== "main") {
    console.log(`#${issue.number} waits: its pull request #${pr.number} targets ${pr.baseRefName}, not main.`);
    return "waiting";
  }

  for (let ciFix = 0; ; ciFix++) {
    for (let review = 1; ; review++) {
      const verdict = tsx(".sandcastle/review.ts", [String(pr.number)]);
      if (verdict === 0) break;
      if (verdict !== 3) {
        return needsHuman(issue.number, `the review of #${pr.number} could not run. See \`.sandcastle/logs/review-pr-${pr.number}.log\`.`);
      }
      if (review === MAX_REVIEWS) {
        return needsHuman(issue.number, `the reviewer still asked for changes on #${pr.number} after ${MAX_REVIEWS} reviews.`);
      }
      const fixed = tsx(".sandcastle/main.ts", [
        String(issue.number), "--branch", branch, "--base", "main",
        "--feedback", `.sandcastle/reviews/pr-${pr.number}.md`,
      ]);
      if (fixed !== 0) return needsHuman(issue.number, `the fix for the review of #${pr.number} did not land.`);
    }

    pr = openPullRequest(branch);
    if (!pr) return needsHuman(issue.number, "the pull request closed during review.");
    if (pr.isDraft) gh(["pr", "ready", String(pr.number)]);
    if (await checksPass(pr)) break;
    if (ciFix === MAX_CI_FIXES) {
      return needsHuman(issue.number, `CI still failed on #${pr.number} after ${MAX_CI_FIXES} fixes from its CI logs.`);
    }
    console.log(`CI failed on #${pr.number}; giving the implementer the failed jobs' logs (fix ${ciFix + 1} of ${MAX_CI_FIXES}).`);
    const fixed = tsx(".sandcastle/main.ts", [
      String(issue.number), "--branch", branch, "--base", "main",
      "--feedback", writeCiFeedback(pr),
    ]);
    if (fixed !== 0) return needsHuman(issue.number, `the fix for the CI failure on #${pr.number} did not land.`);
  }

  try {
    gh(["pr", "merge", String(pr.number), "--squash"]);
  } catch (error) {
    return needsHuman(issue.number, `merging #${pr.number} failed: ${(error as Error).message}`);
  }
  console.log(`Merged #${pr.number} for #${issue.number}.`);
  restackOnto(pr);
  spawnSync("git", ["push", "--quiet", "origin", "--delete", branch], { stdio: "inherit" });
  return "merged";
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
  const waiting: string[] = [];
  const stuck: number[] = [];
  for (let issue = queue.shift(); issue; issue = queue.shift()) {
    if (issue.author.login !== owner) continue;
    if (/\*\*Owner task|do this one by hand/i.test(issue.body)) continue;
    if (issue.labels.some((l) => l.name === NEEDS_HUMAN)) {
      stuck.push(issue.number);
      continue;
    }
    const blockers = dependencies(issue).filter((n) => open.has(n));
    if (blockers.length > 0) {
      waiting.push(`#${issue.number} waits on ${blockers.map((n) => `#${n}`).join(", ")}`);
      continue;
    }
    // The Mac stays awake through an issue's work, and may sleep between issues and passes.
    const letSleep = keepAwake(spawn, process.pid);
    let outcome: Outcome;
    try {
      outcome = await build(issue);
    } finally {
      letSleep();
    }
    if (outcome === "merged") {
      merged.push(issue.number);
      open.delete(issue.number);
    } else if (outcome === "needs-human") {
      stuck.push(issue.number);
    } else {
      waiting.push(`#${issue.number} waits on its stacked pull request`);
    }
    // A flake filed during this issue's checks goes ahead of the issues still
    // queued. A run limited to named issues leaves it for the next full pass.
    const flakes = filedFlakes.splice(0);
    if (flakes.length > 0 && only.length === 0) {
      const filed = flakes.map(
        (number) => JSON.parse(gh(["issue", "view", String(number), "--json", "number,title,body,author,labels"])) as Issue,
      );
      for (const flake of filed) open.add(flake.number);
      queue = queueOrder([...queue, ...filed]);
    }
  }

  const list = (numbers: number[]) => (numbers.length ? numbers.map((n) => `#${n}`).join(", ") : "none");
  console.log(`\nPass finished at ${new Date().toLocaleString()}.`);
  console.log(`  Merged: ${list(merged)}`);
  console.log(`  Waiting: ${waiting.length ? waiting.join("; ") : "none"}`);
  console.log(`  Needs a person (labeled ${NEEDS_HUMAN}; see each issue's last comment): ${list(stuck)}`);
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
