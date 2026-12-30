import { claudeCode, type AgentProvider, type AgentStreamEvent, type RunOptions } from "@ai-hero/sandcastle";
import { codexModel, seatbeltCodex } from "../scripts/review/agents.ts";

/**
 * Who reviews a pull request, and how their verdicts become the review's
 * exit code. The implementer runs Claude, so the reviewer runs Codex, a
 * different model family, and a change to a stored schema, the CLI's output
 * or the factory itself also gets a reviewer on Claude. The review approves
 * only when every reviewer approves, so either one can block the merge.
 */

/** The completion signal of a reviewer that approves. */
export const APPROVE = "<verdict>APPROVE</verdict>";
/** The completion signal of a reviewer that asks for changes. */
export const CHANGES = "<verdict>CHANGES</verdict>";

/** The review's exit code when every reviewer approves. */
export const EXIT_APPROVED = 0;
/** The review's exit code when a reviewer could not run or gave no verdict. */
export const EXIT_FAILED = 1;
/** The review's exit code when a reviewer asks for changes. */
export const EXIT_CHANGES = 3;

/** One reviewer: the agent that reads the pull request and gives a verdict. */
export interface Reviewer {
  /** A short name for run names, logs and comments. */
  readonly name: "codex" | "claude";
  /** The `provider/model` ID of the model the reviewer runs. */
  readonly model: string;
  /** Builds the Sandcastle agent provider, which cannot edit, commit or push. */
  readonly agent: () => AgentProvider;
}

/** The Claude model the second reviewer runs, as Claude Code names it. */
export const CLAUDE_REVIEW_MODEL = "opus";

/**
 * The reviewer every pull request gets: Codex, in Sandcastle's seatbelt.
 * @param model The Codex model, by default the one Codex's own config sets.
 * @returns The reviewer.
 */
export function codexReviewer(model: string = codexModel()): Reviewer {
  return { name: "codex", model: `openai/${model}`, agent: () => seatbeltCodex(model) };
}

/**
 * The second reviewer, on Claude. It may run the repository's checks, and it
 * is read-only by permissions: in the default mode a headless agent is
 * refused anything not allowed here, and edits are never allowed.
 */
export const CLAUDE_REVIEWER: Reviewer = {
  name: "claude",
  model: `anthropic/${CLAUDE_REVIEW_MODEL}`,
  agent: () =>
    claudeCode(CLAUDE_REVIEW_MODEL, {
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
};

/**
 * Paths whose change gets a second reviewer: the stored schema, the CLI,
 * whose code and pinned snapshots define its output, and the factory, which
 * merges every later change and so cannot be allowed to break unseen.
 */
export const SECOND_REVIEW_PATHS = ["schema/", "src/cli/", "test/__snapshots__/", ".sandcastle/"] as const;

/**
 * The reviewers a pull request needs.
 * @param changedFiles The repository paths the pull request changes.
 * @returns Codex always, followed by Claude when a path falls under {@link SECOND_REVIEW_PATHS}.
 */
export function reviewersFor(changedFiles: readonly string[]): Reviewer[] {
  const needsSecond = changedFiles.some((file) => SECOND_REVIEW_PATHS.some((path) => file.startsWith(path)));
  const codex = codexReviewer();
  return needsSecond ? [codex, CLAUDE_REVIEWER] : [codex];
}

/** What one reviewer said. */
export type Verdict =
  | { readonly reviewer: Reviewer; readonly outcome: "approved" | "changes"; readonly findings: string }
  | { readonly reviewer: Reviewer; readonly outcome: "failed"; readonly reason: string };

/**
 * The review's exit code from every reviewer's verdict. A reviewer that could
 * not run fails the review even when another asked for changes, because the
 * factory must not hand the implementer a review that is missing a reviewer.
 * @param verdicts One verdict per reviewer.
 * @returns {@link EXIT_APPROVED} when all approve, {@link EXIT_FAILED} when any failed, and otherwise {@link EXIT_CHANGES}.
 */
export function reviewExitCode(verdicts: readonly Verdict[]): number {
  if (verdicts.length === 0 || verdicts.some((verdict) => verdict.outcome === "failed")) return EXIT_FAILED;
  return verdicts.every((verdict) => verdict.outcome === "approved") ? EXIT_APPROVED : EXIT_CHANGES;
}

/** The pull request under review, as the review script read it from GitHub. */
export interface ReviewRequest {
  readonly prNumber: number;
  readonly title: string;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly issueText: string;
  readonly changedFiles: readonly string[];
}

/** A Sandcastle run's options, without the sandbox, which the runner supplies. */
export type ReviewRunOptions = Omit<RunOptions, "sandbox">;

/** The parts of a Sandcastle run's result the review reads. */
export interface ReviewRunResult {
  readonly commits: readonly { sha: string }[];
  readonly completionSignal?: string | undefined;
  readonly logFilePath?: string | undefined;
}

/** The side effects of a review, injected so tests can run it without agents or GitHub. */
export interface ReviewSteps {
  /** Runs one reviewer, as Sandcastle's `run` does in a sandbox. */
  readonly run: (options: ReviewRunOptions) => Promise<ReviewRunResult>;
  /**
   * The state of the files in a branch's review worktree, which changes when
   * any file there is edited, added or removed. Equal before and after a run
   * when the reviewer left the files alone.
   */
  readonly worktreeState: (branch: string) => string;
  /** Posts a comment on the pull request. */
  readonly comment: (body: string) => void;
  /** Writes the findings for the implementer's next pass. */
  readonly writeFindings: (findings: string) => void;
  /** Prints a line to the factory's log. */
  readonly log: (line: string) => void;
}

/**
 * The log file of one reviewer's run on a pull request.
 * @param prNumber The pull request's number.
 * @param reviewer The reviewer.
 * @returns The path, relative to the repository.
 */
export function reviewLogPath(prNumber: number, reviewer: Reviewer): string {
  return `.sandcastle/logs/review-pr-${prNumber}-${reviewer.name}.log`;
}

/**
 * Builds the Sandcastle options for one reviewer's run. The run's name holds
 * the model, so every line of its log says which model reviewed.
 * @param request The pull request under review.
 * @param reviewer The reviewer.
 * @param onText Receives each text message the agent writes.
 * @returns The options, without the sandbox.
 */
export function reviewRunOptions(
  request: ReviewRequest,
  reviewer: Reviewer,
  onText: (message: string) => void,
): ReviewRunOptions {
  return {
    name: `review-pr-${request.prNumber} ${reviewer.model}`,
    agent: reviewer.agent(),
    branchStrategy: { type: "branch", branch: request.headRefName },
    promptFile: "./.sandcastle/review.md",
    promptArgs: {
      PR_NUMBER: request.prNumber,
      PR_TITLE: request.title,
      BASE_BRANCH: request.baseRefName,
      ISSUE_TEXT: request.issueText,
    },
    completionSignal: [APPROVE, CHANGES],
    maxIterations: 1,
    hooks: {
      sandbox: {
        onSandboxReady: [{ command: "npm ci", timeoutMs: 300_000 }],
      },
    },
    logging: {
      type: "file",
      path: reviewLogPath(request.prNumber, reviewer),
      onAgentStreamEvent: (event: AgentStreamEvent) => {
        if (event.type === "text") onText(event.message);
      },
    },
  };
}

async function runReviewer(request: ReviewRequest, reviewer: Reviewer, steps: ReviewSteps): Promise<Verdict> {
  const messages: string[] = [];
  steps.log(`Pull request #${request.prNumber}: reviewing with ${reviewer.name} (${reviewer.model}).`);
  const before = steps.worktreeState(request.headRefName);
  let result: ReviewRunResult;
  try {
    result = await steps.run(reviewRunOptions(request, reviewer, (message) => messages.push(message)));
  } catch (error) {
    return { reviewer, outcome: "failed", reason: `the ${reviewer.name} reviewer could not run: ${(error as Error).message}` };
  }
  if (result.commits.length > 0) {
    return { reviewer, outcome: "failed", reason: `the ${reviewer.name} reviewer committed to ${request.headRefName}, which it must never do.` };
  }
  if (steps.worktreeState(request.headRefName) !== before) {
    return {
      reviewer,
      outcome: "failed",
      reason: `the ${reviewer.name} reviewer changed files in the ${request.headRefName} worktree, which it must never do.`,
    };
  }
  if (result.completionSignal === undefined) {
    return {
      reviewer,
      outcome: "failed",
      reason: `the ${reviewer.name} reviewer gave no verdict. Run log: ${result.logFilePath ?? reviewLogPath(request.prNumber, reviewer)}`,
    };
  }
  const final = [...messages].reverse().find((message) => message.includes("<verdict>")) ?? "";
  return {
    reviewer,
    outcome: result.completionSignal === APPROVE ? "approved" : "changes",
    findings: final.replace(APPROVE, "").replace(CHANGES, "").trim(),
  };
}

/**
 * Reviews a pull request with every reviewer it needs, one after another, so
 * the implementer's next pass gets all of their findings at once. Each
 * reviewer's verdict becomes a comment on the pull request that names its
 * model.
 * @param request The pull request under review.
 * @param steps The runner and the side effects.
 * @returns The exit code, from {@link reviewExitCode}.
 */
export async function reviewPullRequest(request: ReviewRequest, steps: ReviewSteps): Promise<number> {
  const verdicts: Verdict[] = [];
  for (const reviewer of reviewersFor(request.changedFiles)) {
    const verdict = await runReviewer(request, reviewer, steps);
    verdicts.push(verdict);
    if (verdict.outcome === "failed") {
      steps.log(`Pull request #${request.prNumber}: ${verdict.reason}`);
      continue;
    }
    const approved = verdict.outcome === "approved";
    steps.comment(
      [
        `**Agent review by ${reviewer.model}: ${approved ? "approved" : "changes requested"}.**`,
        verdict.findings,
        reviewer.name === "claude" ? "🤖 Generated with [Claude Code](https://claude.com/claude-code)" : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
    steps.log(`Pull request #${request.prNumber}: ${approved ? "approved" : "the reviewer asked for changes"} (${reviewer.model}).`);
  }

  const exitCode = reviewExitCode(verdicts);
  if (exitCode === EXIT_CHANGES) {
    steps.writeFindings(
      verdicts
        .flatMap((verdict) => (verdict.outcome === "changes" ? [verdict] : []))
        .map((verdict) => `## Findings from the reviewer on ${verdict.reviewer.model}\n\n${verdict.findings}`)
        .join("\n\n"),
    );
  }
  return exitCode;
}
