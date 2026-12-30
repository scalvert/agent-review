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
 * Only the last nonblank line counts, and only when the tags hold the whole
 * line, because the message may quote the form inline before it gives its own
 * title, and a quoted example must not become the title.
 * @param message The implementer's final message.
 * @returns The title without its tags or surrounding space, or `undefined` when the last line is not a title line.
 */
export function readPullRequestTitle(message: string): string | undefined {
  const lastLine = message
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "");
  const title = /^<pr-title>(.*)<\/pr-title>$/.exec(lastLine ?? "")?.[1]?.trim();
  return title || undefined;
}

// Words that end in "ed" and are still imperative.
const IMPERATIVE_WORDS_ENDING_IN_ED = new Set(["embed"]);

// A short word such as "shed" and one ending in "eed", such as "proceed", is
// imperative even though it ends in "ed".
function isPastTense(word: string): boolean {
  return (
    word.length > 4 && word.endsWith("ed") && !word.endsWith("eed") && !IMPERATIVE_WORDS_ENDING_IN_ED.has(word)
  );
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
  const firstWord = description.split(" ")[0] ?? "";
  if (isPastTense(firstWord)) {
    return `the title "${title}" starts its description with "${firstWord}". Use the imperative, such as "add" rather than "added".`;
  }
  return undefined;
}
