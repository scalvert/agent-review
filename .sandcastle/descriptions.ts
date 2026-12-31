/**
 * The pull request description the implementer gives in its final message.
 * The implementer runs in a sandbox with no `gh`, so a review finding about
 * the description, not the code, reaches the pull request only when `main.ts`
 * reads the new text from the message and edits the pull request on the host.
 */

const OPENING_TAG = "<pr-description>";
const CLOSING_TAG = "</pr-description>";

/**
 * Reads the pull request description from the implementer's final message: the
 * text between the last `<pr-description>` line and the `</pr-description>`
 * line after it, each tag alone on its line. A tag that shares its line with
 * other text does not count, because the agent may quote the prompt's
 * instruction inline.
 * @param message The implementer's final message.
 * @returns The description without surrounding blank lines, or undefined when
 *   the message holds no block, or only an empty one.
 */
export function readPullRequestDescription(message: string): string | undefined {
  const lines = message.split("\n").map((line) => line.trim());
  const closing = lines.lastIndexOf(CLOSING_TAG);
  if (closing === -1) return undefined;
  const opening = lines.lastIndexOf(OPENING_TAG, closing);
  if (opening === -1) return undefined;
  const description = message.split("\n").slice(opening + 1, closing).join("\n").trim();
  return description || undefined;
}

/**
 * Removes fenced code blocks and inline code spans so closing keywords quoted
 * inside code examples are not mistaken for real GitHub closing references.
 * @param markdown The Markdown description to scrub.
 * @returns The Markdown with code blocks and inline spans replaced by spaces.
 */
function stripCode(markdown: string): string {
  return markdown
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, "$1")
    .replace(/(`+)[^`\n]*?\1/g, " ");
}

/**
 * The body the factory sets on the pull request. The reviewer reads the issue
 * through the pull request's closing references, so a description that drops
 * the closing line gets `Closes #<issue>` added at its end.
 * @param description The implementer's description.
 * @param issue The issue the pull request closes.
 * @returns The description, ending with a closing line for the issue.
 */
export function pullRequestBody(description: string, issue: number): string {
  const closesIssue = new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#${issue}(?!\d)`, "i");
  return closesIssue.test(stripCode(description)) ? description : `${description}\n\nCloses #${issue}`;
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
 * @param run.finalMessage The agent's last message, which may hold a `<pr-description>` block.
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
  finalMessage: string;
  issue: number;
  mayDescribe: boolean;
  mayCommitNothing: boolean;
}): RunStep {
  const description = run.mayDescribe ? readPullRequestDescription(run.finalMessage) : undefined;
  const body = description === undefined ? undefined : pullRequestBody(description, run.issue);
  if (!run.completionSignaled) {
    return { action: "refuse", reason: `${run.commits} commit(s), no completion signal.` };
  }
  if (run.commits > 0 || run.mayCommitNothing) return { action: "publish", body };
  if (body !== undefined) return { action: "describe", body };
  return {
    action: "refuse",
    reason: run.mayDescribe
      ? "0 commit(s) and no <pr-description> block, completion signaled."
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
