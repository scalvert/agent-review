import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { run, claudeCode, Output } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { fileSplit, parseSplit, splitFrom } from "./recovery.ts";

/**
 * Splits one GitHub issue that failed twice into two or three smaller ones.
 *
 *   npx tsx .sandcastle/split.ts <issue-number> --attempts <file>
 *
 * An agent that can read the repository but not change it proposes the
 * pieces, with the attempts' summaries in `<file>` as context. This script,
 * on the host, files them as the owner with `Depends on` links between them,
 * closes the original with links to them, and writes their numbers as JSON to
 * `.sandcastle/logs/split-issue-<number>.json` for the factory to queue. Exits
 * 1 with the reason when the issue came from a split, or the agent gave no
 * usable answer, and files nothing then.
 */
const issueNumber = Number(process.argv[2]);
const attemptsIndex = process.argv.indexOf("--attempts");
const attemptsFile = attemptsIndex === -1 ? undefined : process.argv[attemptsIndex + 1];
if (!Number.isInteger(issueNumber) || issueNumber < 1 || !attemptsFile) {
  console.error("Usage: npx tsx .sandcastle/split.ts <issue-number> --attempts <file>");
  process.exit(2);
}

const gh = (ghArguments: string[], input?: string) =>
  execFileSync("gh", ghArguments, { encoding: "utf8", ...(input ? { input } : {}) }).trim();

const issue = JSON.parse(gh(["issue", "view", String(issueNumber), "--json", "title,body,labels,state"])) as {
  title: string;
  body: string;
  labels: { name: string }[];
  state: string;
};
const attempts = readFileSync(attemptsFile, "utf8");

if (issue.state !== "OPEN") {
  console.error(`Issue #${issueNumber} is ${issue.state.toLowerCase()}, so there is nothing to split.`);
  process.exit(1);
}
const original = splitFrom(issue.body);
if (original !== undefined) {
  console.error(`Issue #${issueNumber} came from splitting #${original}. A person decides what to do with it instead.`);
  process.exit(1);
}
// Prompt arguments are filled in before shell expressions run, so an issue body
// holding a shell expression would run a command in the sandbox.
if ([issue.title, issue.body, attempts].some((text) => text.includes("!`"))) {
  console.error(`Issue #${issueNumber} or its attempts' summary contains a shell expression. Refusing to run.`);
  process.exit(1);
}

const branch = `split-issue-${issueNumber}`;
let answer = "";
try {
  const result = await run({
    name: branch,
    // Read-only by permissions: in the default mode a headless agent is refused
    // anything not allowed here, and edits are never allowed.
    agent: claudeCode("opus", {
      permissionMode: "default",
      config: {
        permissions: {
          allow: ["Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)", "Bash(git status:*)"],
          deny: ["Edit", "Write", "NotebookEdit", "Bash(git commit:*)", "Bash(git push:*)", "Bash(gh:*)", "Bash(npm publish:*)"],
        },
      },
    }),
    sandbox: seatbelt(),
    branchStrategy: { type: "branch", branch, baseBranch: "origin/main" },
    promptFile: "./.sandcastle/split.md",
    promptArgs: {
      ISSUE_NUMBER: issueNumber,
      ISSUE_TITLE: issue.title,
      ISSUE_BODY: issue.body,
      ATTEMPTS: attempts,
    },
    output: Output.string({ tag: "split" }),
    maxIterations: 1,
    logging: { type: "file", path: `.sandcastle/logs/${branch}.log` },
  });
  if (result.commits.length > 0) {
    console.error(`The splitting agent committed to ${branch}, which it must never do. Nothing was filed, and the branch is kept for inspection.`);
    process.exit(1);
  }
  answer = result.output;
} catch (error) {
  console.error(`The splitting agent gave no answer: ${(error as Error).message}`);
}
// The branch only gave the agent a checkout of main; it holds no work.
spawnSync("git", ["branch", "-D", branch], { stdio: "ignore" });

let pieces;
try {
  pieces = parseSplit(answer);
} catch (error) {
  console.error(`Nothing was filed, because ${(error as Error).message} See .sandcastle/logs/${branch}.log.`);
  process.exit(1);
}

const numbers = fileSplit({ number: issueNumber, labels: issue.labels.map((label) => label.name) }, pieces, {
  create: (piece) =>
    Number(
      /(\d+)\s*$/.exec(
        gh(
          ["issue", "create", "--title", piece.title, "--body-file", "-", ...piece.labels.flatMap((label) => ["--label", label])],
          piece.body,
        ),
      )?.[1],
    ),
  close: (number, comment) => gh(["issue", "close", String(number), "--comment", comment]),
});

mkdirSync(".sandcastle/logs", { recursive: true });
writeFileSync(`.sandcastle/logs/split-issue-${issueNumber}.json`, JSON.stringify(numbers));
console.log(`Split #${issueNumber} into ${numbers.map((number) => `#${number}`).join(", ")}.`);
