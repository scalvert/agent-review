import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { DEPENDABOT_AUTHOR, dependabotTask, parseUpdate } from "./dependabot.ts";
import { runInSeatbelt } from "./logins.ts";
import { reviewPullRequest } from "./reviewers.ts";
import { reviewWorktreePath, worktreeState } from "./worktree-state.ts";

/**
 * Reviews one pull request with agents that can read and run checks but
 * cannot edit, commit or push.
 *
 *   npm run review-pr -- <pr-number>
 *
 * Codex reviews every pull request, and Claude reviews it too when it changes
 * a stored schema, the CLI's output or the factory (`reviewers.ts`). Each
 * reviewer posts its verdict as a comment on the pull request. Exits 0 when
 * every reviewer approves, and 3 when one asks for changes, after writing the
 * findings to `.sandcastle/reviews/pr-<number>.md` for the implementer's next
 * pass. Exits 1 when a review could not run or gave no verdict.
 */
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
    "title,body,author,headRefName,baseRefName,state,closingIssuesReferences",
  ]),
) as {
  title: string;
  body: string;
  author: { login: string };
  headRefName: string;
  baseRefName: string;
  state: string;
  closingIssuesReferences: { number: number }[];
};

if (pr.state !== "OPEN") {
  console.error(`Pull request #${prNumber} is ${pr.state.toLowerCase()}, not open.`);
  process.exit(1);
}

// A Dependabot pull request names no issue, so the reviewer gets the task the
// fixing agent got, which holds the rules for a dependency fix. Only issues
// opened by the repository owner are included, matching the factory's trust
// boundary.
const repoOwner = gh(["repo", "view", "--json", "owner", "--jq", ".owner.login"]);
const issueText =
  pr.author.login === DEPENDABOT_AUTHOR
    ? dependabotTask(prNumber, parseUpdate(pr.title, pr.body))
    : pr.closingIssuesReferences
        .flatMap(({ number }) => {
          const issue = JSON.parse(
            gh(["issue", "view", String(number), "--json", "title,body,author"]),
          ) as { title: string; body: string; author: { login: string } };
          if (issue.author.login !== repoOwner) return [];
          return [`Issue #${number}: ${issue.title}\n\n${issue.body}`];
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

const changedFiles = execFileSync(
  "git",
  ["diff", "--name-only", `origin/${pr.baseRefName}...origin/${pr.headRefName}`],
  { encoding: "utf8" },
)
  .split("\n")
  .filter(Boolean);

process.exit(
  await reviewPullRequest(
    {
      prNumber,
      title: pr.title,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
      issueText,
      changedFiles,
    },
    {
      run: (options) => runInSeatbelt(options),
      worktreeState: (branch) => worktreeState(reviewWorktreePath(process.cwd(), branch)),
      comment: (body) => gh(["pr", "comment", String(prNumber), "--body-file", "-"], body),
      writeFindings: (findings) => {
        mkdirSync(".sandcastle/reviews", { recursive: true });
        writeFileSync(`.sandcastle/reviews/pr-${prNumber}.md`, findings);
      },
      log: (line) => console.log(line),
    },
  ),
);
