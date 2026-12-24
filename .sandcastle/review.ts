import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { run, claudeCode } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

/**
 * Reviews one pull request with a second agent that can read and run checks
 * but cannot edit, commit or push.
 *
 *   npm run review-pr -- <pr-number>
 *
 * Posts the review as a comment on the pull request. Exits 0 when the reviewer
 * approves, and 3 when it asks for changes, after writing its findings to
 * `.sandcastle/reviews/pr-<number>.md` for the implementer's next pass. Exits 1
 * when the review could not run or gave no verdict.
 */
const APPROVE = "<verdict>APPROVE</verdict>";
const CHANGES = "<verdict>CHANGES</verdict>";

const prNumber = Number(process.argv[2]);
if (!Number.isInteger(prNumber) || prNumber < 1) {
  console.error("Usage: npm run review-pr -- <pr-number>");
  process.exit(2);
}

const gh = (args: string[], input?: string) =>
  execFileSync("gh", args, { encoding: "utf8", ...(input ? { input } : {}) }).trim();

const pr = JSON.parse(
  gh([
    "pr",
    "view",
    String(prNumber),
    "--json",
    "title,headRefName,baseRefName,state,closingIssuesReferences",
  ]),
) as {
  title: string;
  headRefName: string;
  baseRefName: string;
  state: string;
  closingIssuesReferences: { number: number }[];
};

if (pr.state !== "OPEN") {
  console.error(`Pull request #${prNumber} is ${pr.state.toLowerCase()}, not open.`);
  process.exit(1);
}

const issueText =
  pr.closingIssuesReferences
    .map(({ number }) => {
      const issue = JSON.parse(
        gh(["issue", "view", String(number), "--json", "title,body"]),
      ) as { title: string; body: string };
      return `Issue #${number}: ${issue.title}\n\n${issue.body}`;
    })
    .join("\n\n") || "The pull request names no issue. Review it against its title.";

// Prompt arguments are filled in before shell expressions run. The diff is
// never passed in, the reviewer reads it with git, so only the issue text and
// title need this check.
if ([issueText, pr.title].some((text) => text.includes("!`"))) {
  console.error(`Pull request #${prNumber} or its issue contains a shell expression. Refusing to run.`);
  process.exit(1);
}

execFileSync("git", ["fetch", "--quiet", "origin", pr.baseRefName, pr.headRefName], {
  stdio: "inherit",
});

const messages: string[] = [];
const result = await run({
  name: `review-pr-${prNumber}`,
  // Read-only by permissions: in the default mode a headless agent is refused
  // anything not allowed here, and edits are never allowed.
  agent: claudeCode("opus", {
    permissionMode: "default",
    config: {
      permissions: {
        allow: [
          "Bash(git diff:*)",
          "Bash(git log:*)",
          "Bash(git show:*)",
          "Bash(git status:*)",
          "Bash(npm test:*)",
          "Bash(npm run:*)",
          "Bash(npx tsc:*)",
          "Bash(node:*)",
        ],
        deny: [
          "Edit",
          "Write",
          "NotebookEdit",
          "Bash(git commit:*)",
          "Bash(git push:*)",
          "Bash(gh:*)",
          "Bash(npm publish:*)",
        ],
      },
    },
  }),
  sandbox: seatbelt(),
  branchStrategy: { type: "branch", branch: pr.headRefName },
  promptFile: "./.sandcastle/review.md",
  promptArgs: {
    PR_NUMBER: prNumber,
    PR_TITLE: pr.title,
    BASE_BRANCH: pr.baseRefName,
    ISSUE_TEXT: issueText,
  },
  completionSignal: [APPROVE, CHANGES],
  maxIterations: 1,
  hooks: {
    sandbox: {
      onSandboxReady: [{ command: "npm install", timeoutMs: 300_000 }],
    },
  },
  logging: {
    type: "file",
    path: `.sandcastle/logs/review-pr-${prNumber}.log`,
    onAgentStreamEvent: (event) => {
      if (event.type === "text") messages.push(event.message);
    },
  },
});

if (result.commits.length > 0) {
  console.error(`The reviewer committed to ${pr.headRefName}, which it must never do.`);
  process.exit(1);
}
if (result.completionSignal === undefined) {
  console.error(`The reviewer gave no verdict. Run log: ${result.logFilePath}`);
  process.exit(1);
}

const approved = result.completionSignal === APPROVE;
const final = [...messages].reverse().find((m) => m.includes("<verdict>")) ?? "";
const findings = final.replace(APPROVE, "").replace(CHANGES, "").trim();

gh(
  ["pr", "comment", String(prNumber), "--body-file", "-"],
  [
    approved ? "**Agent review: approved.**" : "**Agent review: changes requested.**",
    findings,
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ]
    .filter(Boolean)
    .join("\n\n"),
);

if (approved) {
  console.log(`Pull request #${prNumber}: approved by the reviewer.`);
  process.exit(0);
}

mkdirSync(".sandcastle/reviews", { recursive: true });
writeFileSync(`.sandcastle/reviews/pr-${prNumber}.md`, findings);
console.log(`Pull request #${prNumber}: the reviewer asked for changes.`);
process.exit(3);
