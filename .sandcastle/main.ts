import { execFileSync } from "node:child_process";
import { run, claudeCode } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

/**
 * Runs one agent on one GitHub issue, in a sandbox, on its own branch.
 *
 *   npm run sandcastle -- <issue-number> [branch-name]
 *
 * The branch defaults to `issue-<number>`. The agent's commits land there and
 * nothing is pushed, merged or published. Run it from a shell where `gh` is
 * logged in to the account that owns the repo: the issue is read here, on the
 * host, so the sandbox needs no GitHub token.
 */
const [issueArg, branchArg] = process.argv.slice(2);
const issueNumber = Number(issueArg);

if (!Number.isInteger(issueNumber) || issueNumber < 1) {
  console.error("Usage: npm run sandcastle -- <issue-number> [branch-name]");
  process.exit(2);
}

const issue = JSON.parse(
  execFileSync(
    "gh",
    ["issue", "view", String(issueNumber), "--json", "title,body"],
    { encoding: "utf8" },
  ),
) as { title: string; body: string };

// Prompt arguments are filled in before shell expressions run, so an issue body
// holding a shell expression would run a command in the sandbox.
if (issue.body.includes("!`") || issue.title.includes("!`")) {
  console.error(`Issue #${issueNumber} contains a shell expression. Refusing to run.`);
  process.exit(1);
}

await run({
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
  branchStrategy: { type: "branch", branch: branchArg ?? `issue-${issueNumber}` },
  promptFile: "./.sandcastle/prompt.md",
  promptArgs: {
    ISSUE_NUMBER: issueNumber,
    ISSUE_TITLE: issue.title,
    ISSUE_BODY: issue.body,
  },
  maxIterations: 3,
  hooks: {
    sandbox: {
      onSandboxReady: [{ command: "npm install", timeoutMs: 300_000 }],
    },
  },
});
