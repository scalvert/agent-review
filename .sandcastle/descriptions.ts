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
 * @returns Refuse with the reason, edit the body only, or check and push.
 */
export function runStep(run: {
  completionSignaled: boolean;
  commits: number;
  output: string;
  issue: number;
  mayDescribe: boolean;
  mayCommitNothing: boolean;
}): RunStep {
  const description = run.mayDescribe ? readPullRequestDescription(run.output) : undefined;
  const body = description === undefined ? undefined : pullRequestBody(description, run.issue);
  if (!run.completionSignaled) {
    return { action: "refuse", reason: `${run.commits} commit(s), no completion signal.` };
  }
  if (run.commits > 0 || run.mayCommitNothing) return { action: "publish", body };
  if (body !== undefined) return { action: "describe", body };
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
