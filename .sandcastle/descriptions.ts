/**
 * The pull request description the implementer gives in its output. The
 * implementer runs in a sandbox with no `gh`, so a review finding about the
 * description, not the code, reaches the pull request only when `main.ts`
 * reads the new text from the output and edits the pull request on the host.
 */
import { lastTagContent } from "./tags.ts";

/**
 * Reads the pull request description from the implementer's output: the text
 * in its last `<pr-description>` tag, by the rule Sandcastle's
 * `Output.string()` uses.
 * @param output The implementer's output, the run's `stdout`.
 * @returns The description, or undefined when the output holds no tag, or
 *   only an empty one.
 */
export function readPullRequestDescription(output: string): string | undefined {
  return lastTagContent(output, "pr-description") || undefined;
}

/**
 * Exit status `main.ts` returns when a description-only `gh pr edit` fails.
 * `factory.ts` maps this to `stopped` rather than `failed`, so a transient
 * GitHub API error does not discard the pull request and its branch.
 */
export const EDIT_FAILED_EXIT_CODE = 4;

/**
 * Finds issue numbers closed by the description other than the run's assigned
 * issue. The factory works only on issues the repository owner opened, so an
 * implementer description must not add closing references to other issues.
 * @param description The implementer's description.
 * @param issue The assigned issue number.
 * @returns Sorted unique issue numbers closed by the description other than `issue`.
 */
export function foreignClosingIssues(description: string, issue: number): number[] {
  const pattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)\b/gi;
  const foreign = new Set<number>();
  for (const match of description.matchAll(pattern)) {
    const number = Number(match[1]);
    if (Number.isInteger(number) && number !== issue) foreign.add(number);
  }
  return [...foreign].sort((left, right) => left - right);
}

/**
 * The body the factory sets on the pull request. The reviewer reads the issue
 * through the pull request's closing references, so the body ends with a
 * `Closes #<issue>` line unless the description already has that exact line.
 * Another closing keyword for the issue gets the line too, which GitHub reads
 * as the same reference.
 * @param description The implementer's description.
 * @param issue The issue the pull request closes.
 * @returns The description, with a line that closes the issue.
 */
export function pullRequestBody(description: string, issue: number): string {
  const closingLine = `Closes #${issue}`;
  const closes = description.split("\n").some((line) => line.trim().toLowerCase() === closingLine.toLowerCase());
  return closes ? description : `${description}\n\n${closingLine}`;
}

/** What `main.ts` does once the implementer's run ends. */
export type RunStep =
  | { action: "refuse"; reason: string }
  /** The run committed nothing and gave a description: edit the open pull request's body, with no checks and no push. */
  | { action: "describe"; body: string }
  /** Check and push the branch, then set the body on the open pull request when the run gave one. */
  | { action: "publish"; body: string | undefined };

/**
 * Decides what follows the implementer's run, from how the run ended.
 * @param run How the run ended.
 * @param run.completionSignaled Whether the agent signaled that it finished.
 * @param run.commits How many commits the run made.
 * @param run.output The agent's output, the run's `stdout`, which may hold a `<pr-description>` tag.
 * @param run.issue The issue the run works on, which the body must close.
 * @param run.mayDescribe Whether the run may replace the pull request's body.
 *   Not on a Dependabot pull request, whose body the factory reads the update
 *   from, nor on a rebase, which only replays commits.
 * @param run.mayCommitNothing Whether a run with no commits still goes on to
 *   the checks and the push, as on a Dependabot branch, where the update
 *   itself is the change.
 * @param run.hasUncommittedChanges Whether the run left uncommitted changes in
 *   its worktree, which must not pass as a description-only update.
 * @returns Refuse with the reason, edit the body only, or check and push.
 */
export function runStep(run: {
  completionSignaled: boolean;
  commits: number;
  output: string;
  issue: number;
  mayDescribe: boolean;
  mayCommitNothing: boolean;
  hasUncommittedChanges?: boolean;
}): RunStep {
  const description = run.mayDescribe ? readPullRequestDescription(run.output) : undefined;
  if (!run.completionSignaled) {
    return { action: "refuse", reason: `${run.commits} commit(s), no completion signal.` };
  }
  if (description !== undefined) {
    const foreign = foreignClosingIssues(description, run.issue);
    if (foreign.length > 0) {
      return {
        action: "refuse",
        reason: `description closes issue(s) other than #${run.issue}: ${foreign.map((number) => `#${number}`).join(", ")}.`,
      };
    }
  }
  const body = description === undefined ? undefined : pullRequestBody(description, run.issue);
  if (run.commits > 0 || run.mayCommitNothing) return { action: "publish", body };
  if (body !== undefined) {
    if (run.hasUncommittedChanges) {
      return {
        action: "refuse",
        reason: "0 commit(s) with uncommitted changes left in the worktree.",
      };
    }
    return { action: "describe", body };
  }
  return {
    action: "refuse",
    reason: run.mayDescribe
      ? "0 commit(s) and no <pr-description> tag, completion signaled."
      : "0 commit(s), completion signaled.",
  };
}

/**
 * Replaces the body of the branch's open pull request.
 * @param open The branch's open pull requests, as `gh pr list` gives them.
 * @param body The new body, from {@link runStep}.
 * @param edit Sets a pull request's body, given its URL.
 * @returns Why the body was not set, or undefined once it is.
 */
export function describePullRequest(
  open: readonly { url: string }[],
  body: string,
  edit: (url: string, body: string) => void,
): string | undefined {
  const pullRequest = open[0];
  if (pullRequest === undefined) {
    return "the branch has no open pull request, so there is no description to replace.";
  }
  edit(pullRequest.url, body);
  return undefined;
}

/**
 * Executes a description-only step on the branch's open pull request.
 * @param options The callbacks for listing and editing the pull request, and logging.
 * @param options.body The new pull request body.
 * @param options.openPullRequests Lists the branch's open pull requests.
 * @param options.editBody Replaces a pull request's body.
 * @param options.log Logs a status line on success.
 * @param options.error Logs an error line on failure.
 * @returns Process exit code: 0 on success, 1 if no PR is open, or {@link EDIT_FAILED_EXIT_CODE} on edit failure.
 */
export function applyDescribeStep(options: {
  body: string;
  openPullRequests: () => readonly { url: string }[];
  editBody: (url: string, body: string) => void;
  log: (message: string) => void;
  error: (message: string) => void;
}): number {
  const open = options.openPullRequests();
  try {
    const problem = describePullRequest(open, options.body, options.editBody);
    if (problem !== undefined) {
      options.error(`Nothing changed: ${problem}`);
      return 1;
    }
  } catch (caught) {
    options.error(`Editing the pull request description failed: ${(caught as Error).message}`);
    return EDIT_FAILED_EXIT_CODE;
  }
  options.log(`Replaced the description of ${open[0]?.url}. The run made no commits, so nothing was checked or pushed.`);
  return 0;
}

/**
 * Replaces the open pull request's body after a successful push. Failures are
 * logged as warnings so a transient GitHub error never discards pushed commits.
 * @param options The open pull requests, body, edit callback, and loggers.
 * @param options.open The branch's open pull requests.
 * @param options.body The new pull request body, if one was supplied.
 * @param options.editBody Replaces a pull request's body.
 * @param options.log Logs a status line on success.
 * @param options.error Logs a warning if the edit fails.
 */
export function applyPostPushDescription(options: {
  open: readonly { url: string }[];
  body: string | undefined;
  editBody: (url: string, body: string) => void;
  log: (message: string) => void;
  error: (message: string) => void;
}): void {
  if (options.body === undefined) return;
  try {
    const problem = describePullRequest(options.open, options.body, options.editBody);
    if (problem === undefined) {
      options.log(`Replaced the description of ${options.open[0]?.url}.`);
    }
  } catch (caught) {
    options.error(
      `Warning: pushed to ${options.open[0]?.url}, but editing its description failed: ${(caught as Error).message}`,
    );
  }
}
