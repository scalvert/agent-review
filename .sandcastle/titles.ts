/**
 * The pull request title the implementer gives at the end of its run. A squash
 * merge makes the title the commit on main, so `main.ts` opens a pull request
 * only under a title in the conventional commit form the craft rules set.
 */

// The types the Conventional Commits convention and its common tooling use.
const TITLE_TYPES = [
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
] as const;

const TITLE_TAG = /<pr-title>([^<\n]*)<\/pr-title>/g;
const CONVENTIONAL_TITLE = /^([a-z]+)(?:\(([a-z0-9-]+)\))?: (.*)$/;

/**
 * Reads the pull request title from the implementer's final message, from a
 * line such as `<pr-title>feat: add the threads command</pr-title>`. When the
 * message holds more than one, the last wins, because the agent may quote the
 * tag before it gives its own.
 * @param message The implementer's final message.
 * @returns The title without surrounding whitespace, or undefined when the
 *   message has no `<pr-title>` line.
 */
export function readPullRequestTitle(message: string): string | undefined {
  const titles = [...message.matchAll(TITLE_TAG)].map((match) => (match[1] ?? "").trim());
  return titles.at(-1) || undefined;
}

/**
 * Checks a pull request title against the conventional commit form: a type,
 * an optional scope in parentheses and a lowercase description after `: `.
 * It does not judge whether the description is imperative, because no word
 * list tells every verb from its past tense; the reviewer judges the mood.
 * @param title The title to check, or undefined when the implementer gave none.
 * @returns Why the title fails, as a sentence, or undefined when it passes.
 */
export function titleProblem(title: string | undefined): string | undefined {
  if (title === undefined) {
    return "The implementer's final message has no <pr-title> line.";
  }
  // main.ts and the reviewer refuse to run on text that holds a shell
  // expression, so a title holding one would stop every later pass.
  if (title.includes("!`")) {
    return `The title "${title}" holds "!\`", which the factory refuses as a shell expression.`;
  }
  const match = CONVENTIONAL_TITLE.exec(title);
  if (!match) {
    return `The title "${title}" is not a conventional commit. Write it as a type, an optional scope in parentheses, ": " and a lowercase imperative description, such as "feat: add the threads command".`;
  }
  const [, type = "", , description = ""] = match;
  if (!(TITLE_TYPES as readonly string[]).includes(type)) {
    return `The title "${title}" starts with the type "${type}". Use one of: ${TITLE_TYPES.join(", ")}.`;
  }
  if (!/^[a-z]/.test(description)) {
    return `The title "${title}" has a description that does not start with a lowercase letter. Start it with a lowercase imperative verb, such as "add".`;
  }
  return undefined;
}
