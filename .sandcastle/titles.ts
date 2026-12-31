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

// Greedy, so a title that names an element, such as `<summary>`, keeps it.
const TITLE_LINE = /^<pr-title>(.*)<\/pr-title>$/;
const CONVENTIONAL_TITLE = /^([a-z]+)(?:\(([a-z0-9-]+)\))?: (.*)$/;

// Imperative verbs whose spelling ends the way a past tense, a gerund or a
// third person form does, so the ending alone does not refuse them.
const IMPERATIVE_VERBS = new Set([
  "bleed",
  "breed",
  "bring",
  "embed",
  "exceed",
  "feed",
  "need",
  "ping",
  "proceed",
  "ring",
  "seed",
  "shed",
  "shred",
  "speed",
  "spring",
  "string",
  "succeed",
  "swing",
  "wed",
  "weed",
]);

/**
 * Reads the pull request title from the implementer's final message, from its
 * last nonblank line, which must hold the tag and title alone, such as
 * `<pr-title>feat: add the threads command</pr-title>`. A tag anywhere else is
 * not the title, because the agent may quote the prompt's example inline.
 * @param message The implementer's final message.
 * @returns The title without surrounding whitespace, or undefined when the
 *   last nonblank line is not a `<pr-title>` line.
 */
export function readPullRequestTitle(message: string): string | undefined {
  const lastLine = message.trimEnd().split("\n").at(-1)?.trim() ?? "";
  const title = TITLE_LINE.exec(lastLine)?.[1]?.trim();
  return title || undefined;
}

/**
 * Checks a pull request title against the conventional commit form: a type,
 * an optional scope in parentheses and a lowercase imperative description
 * after `: `. It refuses an opening verb in the past tense, the gerund or the
 * third person, such as "added", "adding" or "adds", by its ending.
 * @param title The title to check, or undefined when the implementer gave none.
 * @returns Why the title fails, as a sentence, or undefined when it passes.
 */
export function titleProblem(title: string | undefined): string | undefined {
  if (title === undefined) {
    return "The implementer's final message does not end with a <pr-title> line.";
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
  const verb = description.split(" ")[0] ?? "";
  if (!IMPERATIVE_VERBS.has(verb) && /(?:ed|ing|[^siu]s)$/.test(verb)) {
    return `The title "${title}" opens with "${verb}", which is not an imperative verb. Start the description with the verb's base form, such as "add" rather than "added", "adding" or "adds".`;
  }
  return undefined;
}
