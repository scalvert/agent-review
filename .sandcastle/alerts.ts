/**
 * How the factory reports to the owner. Everything goes to one pinned issue,
 * "Factory status", which the factory rewrites after every pass. Only a change
 * that needs the owner's taste, a release that is ready, or a factory that
 * cannot go on interrupts the owner, with an alert: a macOS notification and a
 * comment on that issue that mentions them. These functions take GitHub and
 * the notification as injected functions, so the tests can check them without
 * `gh` or `osascript`.
 */

/** The status issue's title. */
export const STATUS_TITLE = "Factory status";

/** The label that marks the status issue, so the factory never takes it for work. */
export const STATUS_LABEL = "factory-status";

/** The label on an issue whose change waits for the owner's decision. */
export const NEEDS_TASTE = "needs-taste";

/** The signal the implementer ends with when the change needs the owner's decision. */
export const TASTE_SIGNAL = "<promise>TASTE</promise>";

/** How `main.ts` exits when it left the change for the owner's decision. */
export const TASTE_EXIT_CODE = 4;

/**
 * The files whose change reaches the package's users: the sources `dist/` is
 * built from and the other files `package.json` publishes.
 */
export const USER_FACING_PATHS = ["src/", "schema/", "skills/", "README.md", "LICENSE"];

/** What one pass did, as the status issue shows it. */
export interface PassSummary {
  /** When the pass finished, or when the running issue started, as an ISO time. */
  time: string;
  /** The issue the pass is working on, such as `#72 Factory: alerts`, or undefined once the pass finished. */
  running: string | undefined;
  /** The issues merged in this pass. */
  merged: number[];
  /** Each split in this pass, such as `#70 into #81, #82`. */
  split: string[];
  /** Each issue that waits, and on what, such as `#73 waits on #72`. */
  waiting: string[];
  /** What waits for the owner: decisions, issues that need a person and a ready release. */
  openAlerts: string[];
}

const items = (lines: string[]) => (lines.length > 0 ? lines.map((line) => `- ${line}`).join("\n") : "None.");
const issueList = (numbers: number[]) => numbers.map((number) => `#${number}`);

/**
 * The status issue's body for a pass, so the owner sees the factory's state
 * without reading its log.
 * @param summary What the pass did.
 * @returns The body as Markdown.
 */
export function statusBody(summary: PassSummary): string {
  const when = summary.running ? `Pass running since an issue started at ${summary.time}.` : `Last pass finished at ${summary.time}.`;
  return [
    "The factory rewrites this issue after every pass. Alerts for the owner arrive as comments here and as macOS notifications.",
    "",
    when,
    "",
    "## Running",
    "",
    summary.running ?? "Nothing. The factory waits for the next pass.",
    "",
    "## Merged",
    "",
    items(issueList(summary.merged)),
    "",
    "## Split",
    "",
    items(summary.split),
    "",
    "## Waiting",
    "",
    items(summary.waiting),
    "",
    "## Open alerts",
    "",
    items(summary.openAlerts),
  ].join("\n");
}

/** What the status issue needs from GitHub. */
export interface StatusBoard {
  /** The open issue labeled {@link STATUS_LABEL}, or undefined when there is none. */
  find: () => number | undefined;
  /** Files the status issue with {@link STATUS_LABEL}, pins it and returns its number. */
  create: (title: string, body: string) => number;
  /** Replaces an issue's body. */
  edit: (issue: number, body: string) => void;
  /** Comments on an issue. */
  comment: (issue: number, body: string) => void;
}

/** Runs `gh` with the given arguments and input, and returns what it printed. */
export type GhCommand = (ghArguments: string[], input?: string) => string;

/**
 * The status issue on GitHub, through `gh`.
 * @param gh Runs `gh`, and throws when it fails.
 * @param warn Reports a step that failed without stopping the factory, such as pinning.
 * @returns The status board.
 */
export function githubStatusBoard(gh: GhCommand, warn: (message: string) => void): StatusBoard {
  return {
    find: () => {
      const found = gh(["issue", "list", "--state", "open", "--label", STATUS_LABEL, "--limit", "1", "--json", "number", "--jq", ".[0].number"]);
      return found ? Number(found) : undefined;
    },
    create: (title, body) => {
      gh(["label", "create", STATUS_LABEL, "--color", "0e8a16", "--force", "--description", "The factory's status, rewritten after every pass"]);
      const url = gh(["issue", "create", "--label", STATUS_LABEL, "--title", title, "--body-file", "-"], body);
      const issue = Number(/(\d+)\s*$/.exec(url)?.[1]);
      try {
        gh(["issue", "pin", String(issue)]);
      } catch (error) {
        // GitHub pins at most three issues. The status issue still works unpinned, so the owner pins it by hand.
        warn(`Could not pin the status issue #${issue}: ${(error as Error).message}`);
      }
      return issue;
    },
    edit: (issue, body) => {
      gh(["issue", "edit", String(issue), "--body-file", "-"], body);
    },
    comment: (issue, body) => {
      gh(["issue", "comment", String(issue), "--body-file", "-"], body);
    },
  };
}

/**
 * A macOS notification, through `osascript`. The message goes in as an
 * argument, not into the script, so no text in it can change the script.
 * @param run Runs a command. Off macOS `osascript` is missing, and the runner reports that without throwing.
 * @returns A function that shows a notification.
 */
export function macNotification(run: (command: string, commandArguments: string[]) => unknown): (message: string) => void {
  return (message) => {
    run("osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "ptal factory"', "-e", "end run", message]);
  };
}

/**
 * The status issue's number, filing and pinning it when it does not exist.
 * @param board Reads and writes issues.
 * @returns The status issue's number.
 */
export function statusIssue(board: StatusBoard): number {
  return board.find() ?? board.create(STATUS_TITLE, "The factory fills this in after its first pass.");
}

/**
 * Rewrites the status issue's body with the pass's summary.
 * @param summary What the pass did.
 * @param board Reads and writes issues.
 * @returns The status issue's number.
 */
export function publishStatus(summary: PassSummary, board: StatusBoard): number {
  const issue = statusIssue(board);
  board.edit(issue, statusBody(summary));
  return issue;
}

/** Where an alert goes. */
export interface AlertChannels {
  /** The owner's GitHub login, mentioned in the comment. */
  owner: string;
  /** The status issue. */
  board: StatusBoard;
  /** Shows a macOS notification. */
  notify: (message: string) => void;
}

/**
 * Alerts the owner: a macOS notification, for when they are at the Mac, and a
 * comment on the status issue that mentions them, for when they are not.
 * @param message What the owner needs to know or decide.
 * @param channels The owner, the status issue and the notification.
 */
export function sendAlert(message: string, channels: AlertChannels): void {
  channels.notify(message);
  channels.board.comment(statusIssue(channels.board), `@${channels.owner} ${message}`);
}

/** How the factory left an issue, as far as alerts are concerned. */
export type AlertOutcome =
  | { outcome: "merged" | "waiting" | "needs-human" | "split" }
  | { outcome: "needs-taste"; question: string; pullRequest: number | undefined };

/**
 * The alert an issue's outcome raises. A merge, a split or a wait goes only to
 * the status issue, because the factory handles those itself. A change that
 * needs the owner's decision alerts. An issue that needs a person alerts when
 * it is labeled, with its reason, not here.
 * @param issue The issue's number.
 * @param result How the factory left it.
 * @returns The alert's message, or undefined when the outcome raises none.
 */
export function outcomeAlert(issue: number, result: AlertOutcome): string | undefined {
  if (result.outcome !== "needs-taste") return undefined;
  const where = result.pullRequest === undefined ? "its issue" : `draft pull request #${result.pullRequest}`;
  return `#${issue} needs your decision, and the factory moved on to other issues. The question, also at the top of ${where}: ${result.question} Answer in a comment on ${where}, then take the \`${NEEDS_TASTE}\` label off. The implementer applies your answer before the review.`;
}

/**
 * The alert for an issue the factory labels `needs-human`.
 * @param issue The issue's number.
 * @param reason Why the factory stopped on it.
 * @returns The alert's message.
 */
export function needsHumanAlert(issue: number, reason: string): string {
  return `#${issue} needs a person: ${reason}`;
}

/**
 * The open-alert line for an issue that already waits on the owner, from its
 * labels, so the status issue lists it on every pass, not only the one that
 * labeled it.
 * @param issue The issue's number.
 * @param label {@link NEEDS_TASTE} or `needs-human`.
 * @returns The line for the status issue.
 */
export function waitingOnOwner(issue: number, label: string): string {
  return label === NEEDS_TASTE
    ? `#${issue} needs your decision. Answer in a comment, then take the \`${NEEDS_TASTE}\` label off.`
    : `#${issue} needs a person. Its last comment says why.`;
}

/**
 * The question the implementer asked the owner, from its last message.
 * @param message The implementer's last message.
 * @returns The text inside its last `<question>` tag, or a pointer to the message when it has none.
 */
export function tasteQuestion(message: string): string {
  const questions = [...message.matchAll(/<question>([\s\S]*?)<\/question>/g)];
  const question = questions.at(-1)?.[1]?.trim();
  return question || "The implementer stopped for your decision without stating the question. Its last message is in the factory's log.";
}

const QUESTION_HEADING = "**This change needs the owner's decision.**";
const QUESTION_END = "\n\n---\n\n";

/**
 * Whether a run that needs the owner's decision has a pull request to put its
 * question on. The agent often asks without committing, because its proposal
 * is already on the branch; the open pull request then carries the question,
 * so the owner's answer can be matched to it later. With no commits and no
 * pull request there is nothing to show, and the question goes on the issue.
 * @param commits The number of commits the run made.
 * @param hasOpenPullRequest Whether the branch already has an open pull request.
 * @returns True when the run should draft a pull request with the question.
 */
export function draftsQuestion(commits: number, hasOpenPullRequest: boolean): boolean {
  return commits > 0 || hasOpenPullRequest;
}

/**
 * A draft pull request's body, with the owner's question first, so it is the
 * first thing they read. A question an earlier run put there is replaced, not
 * stacked under the new one.
 * @param question The implementer's question.
 * @param body The rest of the body, with or without an earlier question.
 * @returns The body as Markdown.
 */
export function draftBody(question: string, body: string): string {
  return `${QUESTION_HEADING} ${question}${QUESTION_END}${withoutQuestion(body)}`;
}

/**
 * The question at the top of a pull request's body, which waits for the
 * owner's answer.
 * @param body The pull request's body.
 * @returns The question block's text, or undefined when the body has none.
 */
export function pendingQuestion(body: string): string | undefined {
  const end = body.indexOf(QUESTION_END);
  if (!body.startsWith(QUESTION_HEADING) || end === -1) return undefined;
  return body.slice(QUESTION_HEADING.length, end).trim();
}

/**
 * A pull request's body without the question block, for when the owner has
 * answered, so the merged pull request does not still ask for a decision.
 * @param body The pull request's body, with or without a question.
 * @returns The body after the question block, or the body unchanged when it has none.
 */
export function withoutQuestion(body: string): string {
  return pendingQuestion(body) === undefined ? body : body.slice(body.indexOf(QUESTION_END) + QUESTION_END.length);
}

/** How the factory's comment on an issue starts when the question has no pull request to head. */
export const TASTE_COMMENT = "This change needs the owner's decision:";

/** A comment or review on the issue or its pull request. */
export interface Reply {
  /** The GitHub login that wrote it. */
  author: string;
  body: string;
  /** When it was written, as an ISO time. */
  createdAt: string;
  /** Where it was written, such as `pull request #90`. */
  where: string;
}

/** What the factory reads to find the owner's answer to a question. */
export interface TasteThread {
  /** The owner's GitHub login. Only their replies count, because the repository is public. */
  owner: string;
  /** When the factory last labeled the issue {@link NEEDS_TASTE}, or undefined when it never did. */
  askedAt: string | undefined;
  /** The open pull request's body, or undefined when the issue has no open pull request. */
  pullRequestBody: string | undefined;
  /** The comments and reviews on the issue and its pull request. */
  replies: Reply[];
}

/** The owner's answer, ready for the implementer. */
export interface TasteAnswer {
  /** The question the implementer asked. */
  question: string;
  /** The question and the owner's replies, as feedback for the implementer. */
  feedback: string;
}

/**
 * The owner's answer to the question an issue waited on, so the implementer
 * applies it before the review. Without this the factory would review and
 * merge the change as proposed, whatever the owner replied. The owner answers
 * in comments on the pull request or the issue, and takes the label off. A
 * label taken off with no reply accepts the change as proposed.
 * @param thread The owner, when the factory asked, the pull request's body and the replies.
 * @returns The question and the feedback, or undefined when no question waits for an answer.
 */
export function tasteAnswer(thread: TasteThread): TasteAnswer | undefined {
  const since = thread.askedAt ?? "";
  const byOwner = thread.replies
    .filter((reply) => reply.author === thread.owner && reply.createdAt >= since)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  // An open pull request without the question has had the answer applied, so
  // an older question on the issue no longer counts.
  const question =
    thread.pullRequestBody === undefined
      ? thread.askedAt === undefined
        ? undefined
        : byOwner.findLast((reply) => reply.body.startsWith(TASTE_COMMENT))?.body.slice(TASTE_COMMENT.length).trim()
      : pendingQuestion(thread.pullRequestBody);
  if (question === undefined) return undefined;
  // The factory runs as the owner, so its own question comment reads as theirs.
  const answers = byOwner.filter((reply) => !reply.body.startsWith(TASTE_COMMENT));
  const replies =
    answers.length > 0
      ? answers.map((reply) => `On ${reply.where}, at ${reply.createdAt}:\n\n${reply.body.trim()}`).join("\n\n")
      : "The owner took the `needs-taste` label off without a written reply, which accepts the change as proposed.";
  return { question, feedback: [`You asked the owner: ${question}`, "The owner's answer:", replies].join("\n\n") };
}

/** An open milestone, as the release check reads it. */
export interface Milestone {
  title: string;
  openIssues: number;
  closedIssues: number;
}

/** What the release check reads from GitHub and git. */
export interface ReleaseState {
  /** The open milestones. */
  milestones: Milestone[];
  /** True when no open issue is left for the factory to build or wait on. */
  queueEmpty: boolean;
  /** The last tag on main, or undefined when main has none. */
  lastTag: string | undefined;
  /** The files that differ between the last tag and main, or every file when there is no tag. */
  changedSinceTag: string[];
  /** The commit at the tip of main. */
  mainCommit: string;
}

/** What {@link releaseAlert} decided. */
export interface ReleaseDecision {
  /** Why a release is ready, or undefined when none is. */
  ready: string | undefined;
  /** True when the owner has not been alerted for this main commit yet. */
  send: boolean;
}

/**
 * Whether a release is ready, and whether to alert about it. A release is
 * ready when an open milestone's issues are all closed, or, with no milestone
 * open, when the queue is empty and main changed what users get since the last
 * tag. The factory alerts once for a given main commit, because the passes
 * repeat every minute and the owner decides when to release.
 * @param state The milestones, the queue and main.
 * @param lastAlertedCommit The main commit of the last release alert, if any.
 * @returns Why a release is ready, and whether to send the alert.
 */
export function releaseAlert(state: ReleaseState, lastAlertedCommit: string | undefined): ReleaseDecision {
  const ready = releaseReason(state);
  return { ready, send: ready !== undefined && state.mainCommit !== lastAlertedCommit };
}

function releaseReason(state: ReleaseState): string | undefined {
  const done = state.milestones.find((milestone) => milestone.openIssues === 0 && milestone.closedIssues > 0);
  if (done) return `A release is ready: every issue in the milestone "${done.title}" is closed.`;
  if (state.milestones.length > 0 || !state.queueEmpty) return undefined;
  const userFacing = state.changedSinceTag.filter((file) =>
    USER_FACING_PATHS.some((prefix) => (prefix.endsWith("/") ? file.startsWith(prefix) : file === prefix)),
  );
  if (userFacing.length === 0) return undefined;
  const since = state.lastTag ? `since ${state.lastTag}` : "and no release is tagged";
  return `A release is ready: the queue is empty, and main changed ${userFacing.length} user-facing file${userFacing.length === 1 ? "" : "s"} ${since}.`;
}
