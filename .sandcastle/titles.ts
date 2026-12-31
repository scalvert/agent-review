/**
 * The pull request title the implementer gives in its final message. A squash
 * merge makes the title the commit on main, and the changelog lists it, so
 * `main.ts` opens a pull request only under a title in the craft rules'
 * conventional commit form.
 */
import { lastTagContent } from "./tags.ts";

// The types the Conventional Commits convention lists.
const COMMIT_TYPES: readonly string[] = [
  "build",
  "chore",
  "ci",
  "docs",
  "feat",
  "fix",
  "perf",
  "refactor",
  "revert",
  "style",
  "test",
];

/**
 * Reads the pull request title from the implementer's final message: the text
 * in its last `<pr-title>` tag.
 * @param message The implementer's final message.
 * @returns The trimmed title, or undefined when the message holds no tag, or
 *   only an empty one.
 */
export function readPullRequestTitle(message: string): string | undefined {
  return lastTagContent(message, "pr-title") || undefined;
}

/**
 * Checks a title against the craft rules' conventional commit form: a type, an
 * optional scope in parentheses, then `: ` and a description that starts with
 * a lowercase letter. Whether the description reads as an imperative is a
 * judgment the reviewer makes, because a check on the first word alone
 * refuses valid verbs and accepts nouns that open a statement.
 * @param title The title to check, or undefined when the implementer gave none.
 * @returns Why the title fails, or undefined when it is in the form.
 */
export function titleProblem(title: string | undefined): string | undefined {
  if (title === undefined) {
    return "the final message has no <pr-title> line.";
  }
  // `main.ts` and the reviewer refuse to run on text that holds a shell
  // expression, so a title with one would stop every later review.
  if (title.includes("!`")) {
    return `the title "${title}" holds a shell expression (!\`).`;
  }
  if (/[\r\n]/.test(title)) {
    return "the title spans more than one line.";
  }
  const match = /^(?<type>[^\s(:]+)(?:\((?<scope>[^()]*)\))?: (?<description>.*)$/.exec(title);
  if (!match?.groups) {
    return `the title "${title}" is not "type: description" or "type(scope): description".`;
  }
  const { type, scope, description } = match.groups as { type: string; scope?: string; description: string };
  if (!COMMIT_TYPES.includes(type)) {
    return `the title "${title}" starts with "${type}", which is not one of the types ${COMMIT_TYPES.join(", ")}.`;
  }
  if (scope !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(scope)) {
    return `the title "${title}" has the scope "${scope}", which is not a lowercase word.`;
  }
  if (!/^[a-z]/.test(description)) {
    return `the title "${title}" has a description that does not start with a lowercase letter.`;
  }
  return undefined;
}
