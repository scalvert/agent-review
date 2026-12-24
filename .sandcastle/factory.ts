import { execFileSync, spawnSync } from "node:child_process";

/**
 * Works through GitHub issues in order, one agent run each, and stacks the
 * results: each issue's branch starts from the one before it, and its draft
 * pull request targets that branch. A person merges the stack from the bottom.
 *
 *   npm run factory -- <issue> [<issue> ...] [--base <branch>]
 *
 * `--base` is the branch the first issue builds on, and defaults to `main`. It
 * must already be on GitHub, so the first pull request has a base to target.
 * Each issue goes through `.sandcastle/main.ts`, which runs the agent, checks
 * the branch on the host and opens the pull request. The factory stops at the
 * first issue that does not end in a pull request, because every later issue
 * would build on it.
 */
const args = process.argv.slice(2);
const baseFlag = args.indexOf("--base");
let base = baseFlag === -1 ? "main" : args[baseFlag + 1];
const issues = args
  .filter((_, i) => baseFlag === -1 || (i !== baseFlag && i !== baseFlag + 1))
  .map(Number);

if (!base || issues.length === 0 || issues.some((n) => !Number.isInteger(n) || n < 1)) {
  console.error("Usage: npm run factory -- <issue> [<issue> ...] [--base <branch>]");
  process.exit(2);
}

const sh = (cmd: string, cmdArgs: string[]) =>
  execFileSync(cmd, cmdArgs, { encoding: "utf8" }).trim();

try {
  sh("git", ["ls-remote", "--exit-code", "--heads", "origin", base]);
} catch {
  console.error(`The base branch ${base} is not on GitHub. Push it first.`);
  process.exit(1);
}

const done: string[] = [];
for (const number of issues) {
  const issue = JSON.parse(
    sh("gh", ["issue", "view", String(number), "--json", "title,body,state"]),
  ) as { title: string; body: string; state: string };

  if (issue.state !== "OPEN") {
    console.log(`Skipping #${number}: it is ${issue.state.toLowerCase()}.`);
    continue;
  }
  // An owner task is a person's job by design, such as a policy change.
  if (/\*\*Owner task/i.test(issue.body) || /do this one by hand/i.test(issue.body)) {
    console.log(`Skipping #${number}: it is marked as an owner task.`);
    continue;
  }

  const branch = `issue-${number}`;
  console.log(`\n=== #${number} ${issue.title} (on ${base}) ===`);
  const run = spawnSync(
    "npx",
    ["tsx", ".sandcastle/main.ts", String(number), branch, base],
    { stdio: "inherit" },
  );
  if (run.status !== 0) {
    console.error(
      `\nStopped at #${number}: it did not end in a pull request. ` +
        `Done before it: ${done.length ? done.join(", ") : "nothing"}.`,
    );
    process.exit(1);
  }
  done.push(`#${number} (${branch})`);
  base = branch;
}

console.log(`\nFactory finished: ${done.length ? done.join(", ") : "nothing to do"}.`);
