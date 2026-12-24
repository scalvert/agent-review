import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Turns the owner's open issues into merged pull requests, one at a time.
 *
 *   npm run factory                  every eligible open issue, oldest first
 *   npm run factory -- --watch       the same, then again every 5 minutes
 *   npm run factory -- <issue> ...   only these issues, in this order
 *
 * For each issue: implement it (`main.ts`, which checks the branch and opens
 * the pull request), review it with a second agent (`review.ts`), let the
 * implementer fix what the review found, up to three reviews, wait for CI, and
 * squash-merge. An issue that cannot get there is labeled `needs-human`, with
 * the reason in a comment, and the factory moves on.
 *
 * Only issues opened by the repository's owner are eligible, because the
 * agent acts on an issue's text and the repository is public. An issue marked
 * as an owner task, or labeled `needs-human`, is skipped.
 */
const MAX_REVIEWS = 3;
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

function needsHuman(issue: number, reason: string) {
  console.error(`#${issue}: ${reason}`);
  gh(["issue", "edit", String(issue), "--add-label", NEEDS_HUMAN]);
  gh(["issue", "comment", String(issue), "--body-file", "-"], `The factory stopped on this issue: ${reason}`);
}

function openPullRequest(branch: string): PullRequest | undefined {
  const prs = JSON.parse(
    gh(["pr", "list", "--head", branch, "--state", "open", "--json", "number,headRefName,headRefOid,baseRefName,isDraft"]),
  ) as PullRequest[];
  return prs[0];
}

/** Waits for the pull request's checks. Reruns failed jobs once, for flaky tests. */
async function checksPass(pr: PullRequest): Promise<boolean> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    await sleep(20_000);
    const watched = spawnSync("gh", ["pr", "checks", String(pr.number), "--watch", "--interval", "20"], {
      encoding: "utf8",
    });
    if (watched.status === 0) return true;
    if (/no checks reported/i.test(watched.stderr)) return true;
    if (attempt === 2) return false;
    const runId = gh(["run", "list", "--branch", pr.headRefName, "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId"]);
    console.log(`Checks failed on #${pr.number}; rerunning the failed jobs of run ${runId} once.`);
    gh(["run", "rerun", runId, "--failed"]);
  }
  return false;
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

async function build(issue: Issue) {
  const branch = `issue-${issue.number}`;
  console.log(`\n=== #${issue.number} ${issue.title} ===`);

  let pr = openPullRequest(branch);
  if (!pr) {
    if (tsx(".sandcastle/main.ts", [String(issue.number), "--branch", branch, "--base", "main"]) !== 0) {
      return needsHuman(issue.number, "the implementation did not end in a pull request. See the run log under `.sandcastle/logs/`.");
    }
    pr = openPullRequest(branch);
    if (!pr) return needsHuman(issue.number, "no open pull request was found after the run.");
  }
  if (pr.baseRefName !== "main") {
    console.log(`#${issue.number} waits: its pull request #${pr.number} targets ${pr.baseRefName}, not main.`);
    return;
  }

  for (let review = 1; ; review++) {
    const verdict = tsx(".sandcastle/review.ts", [String(pr.number)]);
    if (verdict === 0) break;
    if (verdict !== 3) return needsHuman(issue.number, `the review of #${pr.number} could not run.`);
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
  if (!(await checksPass(pr))) {
    return needsHuman(issue.number, `CI failed on #${pr.number}, also after a rerun of the failed jobs.`);
  }

  try {
    gh(["pr", "merge", String(pr.number), "--squash"]);
  } catch (error) {
    return needsHuman(issue.number, `merging #${pr.number} failed: ${(error as Error).message}`);
  }
  console.log(`Merged #${pr.number} for #${issue.number}.`);
  restackOnto(pr);
  spawnSync("git", ["push", "--quiet", "origin", "--delete", branch], { stdio: "inherit" });
}

async function pass() {
  const issues = (
    JSON.parse(
      gh(["issue", "list", "--state", "open", "--limit", "200", "--json", "number,title,body,author,labels"]),
    ) as Issue[]
  ).sort((a, b) => a.number - b.number);

  const queue = only.length
    ? only.map((n) => issues.find((i) => i.number === n)).filter((i): i is Issue => Boolean(i))
    : issues;

  for (const issue of queue) {
    if (issue.author.login !== owner) continue;
    if (issue.labels.some((l) => l.name === NEEDS_HUMAN)) continue;
    if (/\*\*Owner task|do this one by hand/i.test(issue.body)) continue;
    await build(issue);
  }
}

do {
  await pass();
  if (watch) {
    console.log(`\nWaiting for new issues (next check in ${WATCH_INTERVAL_MS / 60_000} minutes).`);
    await sleep(WATCH_INTERVAL_MS);
  }
} while (watch);
