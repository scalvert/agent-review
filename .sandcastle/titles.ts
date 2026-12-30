/**
 * The title of the pull request the factory opens for an issue. The
 * implementer writes it, because it knows what the change does, and the
 * factory checks it, because a squash merge makes the title the commit on
 * main and the changelog lists it.
 */

/** The commit types the craft rules accept in a conventional title. */
export const CONVENTIONAL_TYPES = [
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

/**
 * Reads the pull request title from the implementer's final message, which
 * ends with a line such as `<pr-title>feat: add the threads command</pr-title>`.
 * When the message holds more than one, the last one wins, because the
 * implementer may quote the form before it gives its own.
 * @param message The implementer's final message.
 * @returns The title without its tags or surrounding space, or `undefined` when the message has none.
 */
export function readPullRequestTitle(message: string): string | undefined {
  const matches = [...message.matchAll(/<pr-title>(.*?)<\/pr-title>/g)];
  const title = matches.at(-1)?.[1]?.trim();
  return title || undefined;
}

const CONVENTIONAL_TITLE = new RegExp(String.raw`^(${CONVENTIONAL_TYPES.join("|")})(\([a-z0-9-]+\))?: (.+)$`);

/**
 * Checks a title against the conventional commit form in the craft rules: a
 * type, an optional scope in parentheses and a lowercase imperative
 * description after `: `, such as `chore(factory): retry before alerting`.
 * @param title The title to check.
 * @returns Why the title fails, or `undefined` when it passes.
 */
export function titleProblem(title: string): string | undefined {
  // main.ts and the reviewer refuse to run on text that holds a shell
  // expression, so a title holding one would stop the review of its own pull
  // request.
  if (title.includes("!`")) {
    return `the title "${title}" holds a shell expression, which the reviewer refuses to run on.`;
  }
  const match = CONVENTIONAL_TITLE.exec(title);
  if (!match) {
    return (
      `the title "${title}" is not a conventional commit. ` +
      `It needs a type (${CONVENTIONAL_TYPES.join(", ")}), an optional scope in parentheses and ": " before the description, ` +
      'such as "feat: add the threads command".'
    );
  }
  const description = match[3] ?? "";
  if (!/^[a-z]/.test(description)) {
    return `the title "${title}" does not start its description with a lowercase word, such as "add" or "fix".`;
  }
  return undefined;
}
