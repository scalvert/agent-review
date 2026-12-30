import { STATUS_LABEL } from "./alerts.ts";
import { blockers } from "./recovery.ts";

/**
 * What the factory does with a change that needs the owner's taste: one that
 * needs something on AGENTS.md's "Ask first" list, a new public API or command
 * name, or a choice the issue leaves to the owner. The implementer commits a
 * proposal and asks its question, `main.ts` opens the pull request as a draft
 * with the question at its top, and the factory labels the issue
 * `needs-taste`, alerts the owner and goes on to the next issue. These
 * functions hold those decisions, so the tests can check them without `gh`.
 */

/** The label on an issue whose draft pull request waits for the owner's answer. */
export const NEEDS_TASTE = "needs-taste";

/** The label on an issue or pull request the factory could not finish. */
export const NEEDS_HUMAN = "needs-human";

/** The signal an implementer ends with when its work is ready for review. */
export const COMPLETE_SIGNAL = "<promise>COMPLETE</promise>";

/** The signal an implementer ends with when the change needs the owner's answer. */
export const QUESTION_SIGNAL = "<promise>QUESTION</promise>";

/** The exit status of `main.ts` when it handed the change to the owner as a draft. */
export const TASTE_EXIT = 4;

const QUESTION_START = "<!-- factory question -->";
const QUESTION_END = "<!-- /factory question -->";

/**
 * The implementer's question for the owner: the text of the last
 * `<question>` block in its messages.
 * @param messages The implementer's messages, joined.
 * @returns The question, or undefined when it wrote none.
 */
export function parseQuestion(messages: string): string | undefined {
  const blocks = [...messages.matchAll(/<question>([\s\S]*?)<\/question>/g)];
  const question = blocks.at(-1)?.[1]?.trim();
  return question || undefined;
}

/** How a run of the implementer ended, as `main.ts` sees it. */
export interface RunEnd {
  /** What the run was for: an issue, a conflict on an issue's pull request, or a Dependabot pull request. */
  mode: "issue" | "rebase" | "pull-request";
  /** The completion signal the implementer gave, if any. */
  signal: string | undefined;
  /** The implementer's question, if it wrote one. */
  question: string | undefined;
  /** How many commits the run made. */
  commits: number;
  /** Whether the branch has an open pull request already. */
  pullRequestOpen: boolean;
}

/** What `main.ts` does with a finished run. */
export type Handoff =
  | { action: "pull request" }
  | { action: "draft"; question: string }
  | { action: "refuse"; reason: string };

/**
 * Decides what becomes of a run. Work signaled complete goes on to the checks
 * and a pull request. A question goes to the owner as a draft, which needs a
 * proposal to read: the run's commits, or the pull request already open. A
 * question with neither is refused, because the owner would get an alert with
 * nothing to look at. Only an issue's implementer may ask, because a conflict
 * or a Dependabot update leaves no choice for the owner's taste.
 * @param end How the run ended.
 * @returns What to do with it, or why it is refused.
 */
export function handoff(end: RunEnd): Handoff {
  if (end.signal === COMPLETE_SIGNAL) {
    if (end.commits === 0 && end.mode !== "pull-request") {
      return { action: "refuse", reason: "the run signaled completion with no commits." };
    }
    return { action: "pull request" };
  }
  if (end.signal !== QUESTION_SIGNAL) {
    return { action: "refuse", reason: `the run ended with no completion signal and ${end.commits} commit(s).` };
  }
  if (end.mode !== "issue") {
    return { action: "refuse", reason: "the implementer asked the owner a question, and only an issue's implementer may ask one. A conflict or a Dependabot update has no choice to leave to the owner." };
  }
  if (!end.question) {
    return { action: "refuse", reason: "the implementer signaled a question without writing one between <question> tags." };
  }
  if (end.commits === 0 && !end.pullRequestOpen) {
    return { action: "refuse", reason: "the implementer asked a question without committing a proposal, so the owner would have no draft to read." };
  }
  return { action: "draft", question: end.question };
}

/**
 * Removes the factory's question from a pull request's body.
 * @param body The pull request's body.
 * @returns The body without the question.
 */
export function withoutQuestion(body: string): string {
  const start = body.indexOf(QUESTION_START);
  const end = body.indexOf(QUESTION_END);
  if (start === -1 || end < start) return body;
  return (body.slice(0, start) + body.slice(end + QUESTION_END.length)).trim();
}

/**
 * Whether a pull request's body holds a question from the factory.
 * @param body The pull request's body.
 * @returns True when it does.
 */
export function hasQuestion(body: string): boolean {
  return withoutQuestion(body) !== body.trim();
}

/**
 * A draft pull request's body: the question at the top, how the owner answers
 * it, and then the body it had, without an earlier question.
 * @param issue The issue the pull request implements.
 * @param question The implementer's question.
 * @param body The pull request's body, or the body of the one to open.
 * @returns The body.
 */
export function draftBody(issue: number, question: string, body: string): string {
  return [
    QUESTION_START,
    "## A question for the owner",
    "",
    question,
    "",
    `The factory opened this pull request as a draft and labeled #${issue} \`${NEEDS_TASTE}\`. Write your answer into the text of #${issue}, then take the label off. The factory then reviews this pull request against the issue, and the implementer changes what the answer asks for.`,
    QUESTION_END,
    "",
    withoutQuestion(body),
  ].join("\n");
}

/**
 * The alert for a change that needs the owner's taste.
 * @param issue The issue.
 * @param question The implementer's question.
 * @param raised When the question came, which tells apart two questions on the same issue.
 * @returns The alert.
 */
export function tasteAlert(issue: number, question: string, raised: Date) {
  return {
    key: `taste #${issue} ${raised.toISOString()}`,
    message: `#${issue} needs your taste. Its draft pull request asks: ${question}`,
  };
}

/** An open issue, as the queue reads it. */
export interface QueuedIssue {
  number: number;
  body: string;
  author: { login: string };
  labels: { name: string }[];
}

/** What the queue does with one issue. */
export type QueueStep =
  | { step: "skip" }
  | { step: "needs-human" }
  | { step: "needs-taste" }
  | { step: "waits"; on: number[] }
  | { step: "build" };

/**
 * What the queue does with an issue. The factory acts only on the owner's
 * issues, because the agent acts on an issue's text and the repository is
 * public, and it leaves alone the status issue and an issue marked as an
 * owner task. An issue labeled `needs-human` or `needs-taste` waits for the
 * owner, so the queue goes on to the next issue. One whose dependencies are
 * open waits for them.
 * @param issue The issue.
 * @param context The owner's login and the numbers of the open issues.
 * @returns The step.
 */
export function triage(issue: QueuedIssue, context: { owner: string; open: Set<number> }): QueueStep {
  const labeled = (name: string) => issue.labels.some((label) => label.name === name);
  if (issue.author.login !== context.owner || labeled(STATUS_LABEL)) return { step: "skip" };
  if (/\*\*Owner task|do this one by hand/i.test(issue.body)) return { step: "skip" };
  if (labeled(NEEDS_HUMAN)) return { step: "needs-human" };
  if (labeled(NEEDS_TASTE)) return { step: "needs-taste" };
  const waitsOn = blockers(issue.body, context.open);
  return waitsOn.length > 0 ? { step: "waits", on: waitsOn } : { step: "build" };
}
