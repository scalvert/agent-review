import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
 * The factory's question in a pull request's body, as {@link draftBody} wrote it.
 * @param body The pull request's body.
 * @returns The question, or undefined when the body holds none.
 */
export function questionIn(body: string): string | undefined {
  const start = body.indexOf(QUESTION_START);
  const end = body.indexOf(QUESTION_END);
  if (start === -1 || end < start) return undefined;
  const block = body.slice(start + QUESTION_START.length, end);
  const question = /## A question for the owner\n([\s\S]*?)\n\nThe factory opened this pull request as a draft/.exec(block)?.[1];
  return (question ?? block).trim() || undefined;
}

/** Where the factory records, for each issue, the question it asked the owner, relative to the clone. */
export const ASKED_FILE = ".sandcastle/taste.json";

/** A question the factory asked the owner about an issue. */
export interface AskedQuestion {
  /** The question, as the draft's body holds it. */
  question: string;
  /** The key of the alert that carries the question to the owner. */
  alertKey: string;
  /** Whether the factory saw the issue's `needs-taste` label on, so that its removal means the owner answered. */
  labeled: boolean;
}

const readAsked = (file: string) =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, AskedQuestion>) : {};
const writeAsked = (file: string, record: Record<string, AskedQuestion>) =>
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);

/**
 * The question the factory asked the owner about an issue.
 * @param file The record.
 * @param issue The issue.
 * @returns The question, or undefined when the factory asked none.
 */
export function askedQuestion(file: string, issue: number): AskedQuestion | undefined {
  return readAsked(file)[String(issue)];
}

/**
 * Records that the factory asks the owner a question about an issue, before
 * it labels the issue or alerts. Asking the same question again, before the
 * label went on, keeps the alert's key, so a factory that stopped partway
 * through asking does not alert twice.
 * @param file The record.
 * @param issue The issue.
 * @param question The question.
 * @param now When the factory asks it, which tells apart two questions on the same issue.
 * @returns What the factory recorded.
 */
export function recordQuestion(file: string, issue: number, question: string, now: Date): AskedQuestion {
  const record = readAsked(file);
  const earlier = record[String(issue)];
  const asked =
    earlier && !earlier.labeled && earlier.question === question
      ? earlier
      : { question, alertKey: `taste #${issue} ${now.toISOString()}`, labeled: false };
  record[String(issue)] = asked;
  writeAsked(file, record);
  return asked;
}

/**
 * Records that the factory saw an issue's `needs-taste` label on. The factory
 * calls it once it labels the issue, and again on each pass that finds the
 * label, so a factory that stopped between the two still learns of it.
 * @param file The record.
 * @param issue The issue.
 */
export function markLabeled(file: string, issue: number): void {
  const record = readAsked(file);
  const asked = record[String(issue)];
  if (!asked || asked.labeled) return;
  record[String(issue)] = { ...asked, labeled: true };
  writeAsked(file, record);
}

/**
 * Forgets an issue's question once the owner has answered it.
 * @param file The record.
 * @param issue The issue.
 */
export function forgetQuestion(file: string, issue: number): void {
  const record = readAsked(file);
  if (!(String(issue) in record)) return;
  delete record[String(issue)];
  writeAsked(file, record);
}

/** The steps {@link askOwner} takes on GitHub and with the owner. */
export interface AskSteps {
  /** Raises the alert and sends it. */
  alert: (alert: { key: string; message: string }) => void;
  /** Puts the `needs-taste` label on the issue. */
  label: () => void;
}

/**
 * Hands a question to the owner: records it, alerts, labels the issue and
 * records the label. Each step is recorded before the next runs, so a factory
 * that stops at any point finishes the rest on a later pass without a second
 * alert. Stopped before the label, the issue stays in the queue, and the next
 * pass asks the same question under the same alert key. Stopped after it, the
 * next pass finds the label and calls {@link markLabeled}.
 * @param file The record.
 * @param issue The issue.
 * @param question The implementer's question.
 * @param now When the factory asks it.
 * @param steps Alerts and labels.
 */
export function askOwner(file: string, issue: number, question: string, now: Date, steps: AskSteps): void {
  const asked = recordQuestion(file, issue, question, now);
  steps.alert(tasteAlert(issue, asked));
  steps.label();
  markLabeled(file, issue);
}

/** What the factory does with an issue's open pull request before it reviews it. */
export type DraftStep =
  | { step: "review" }
  | { step: "answered" }
  | { step: "ask"; question: string };

/**
 * Decides whether a draft's question is answered. An issue the queue builds
 * has no `needs-taste` label, but that proves an answer only when the factory
 * saw the issue labeled for this question first, and the owner then took the
 * label off. A factory that stopped after `main.ts` opened the draft, and
 * before it labeled the issue, leaves a draft whose question nobody has seen,
 * so the question goes to the owner again.
 * @param pullRequest Whether the pull request is a draft, and its body.
 * @param asked The question the factory asked about the issue, if any.
 * @returns `review` for a pull request with no question, `answered` when the owner answered it, and `ask` when the owner has not seen it.
 */
export function draftStep(pullRequest: { isDraft: boolean; body: string }, asked: AskedQuestion | undefined): DraftStep {
  const question = questionIn(pullRequest.body);
  if (!pullRequest.isDraft || question === undefined) return { step: "review" };
  return asked?.labeled && asked.question === question ? { step: "answered" } : { step: "ask", question };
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
 * @param asked The question, and the alert's key, as {@link recordQuestion} recorded them.
 * @returns The alert.
 */
export function tasteAlert(issue: number, asked: AskedQuestion) {
  return {
    key: asked.alertKey,
    message: `#${issue} needs your taste. Its draft pull request asks: ${asked.question}`,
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
