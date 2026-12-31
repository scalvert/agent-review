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
// A scope names any part of the repository, such as `cli` or `src/core`.
const CONVENTIONAL_TITLE = /^([a-z]+)(?:\(([^()]+)\))?: (.*)$/;

// Imperative verbs whose spelling ends the way a past tense, a gerund or a
// third person form does, so the ending alone does not refuse them.
const IMPERATIVE_VERBS = new Set([
  "bleed",
  "breed",
  "bring",
  "cling",
  "embed",
  "exceed",
  "feed",
  "fling",
  "heed",
  "need",
  "ping",
  "proceed",
  "ring",
  "seed",
  "shed",
  "shred",
  "sing",
  "sling",
  "speed",
  "spring",
  "sting",
  "string",
  "succeed",
  "swing",
  "wed",
  "weed",
  "wring",
]);

// Irregular past tenses and participles, which no ending reveals. A word that
// is also a base form in its own right, such as "set", "read" or "found", is
// left out, because a title may open with it as an imperative.
const IRREGULAR_PAST_FORMS = new Set([
  "began",
  "begun",
  "bent",
  "broke",
  "broken",
  "brought",
  "built",
  "caught",
  "chose",
  "chosen",
  "dealt",
  "did",
  "done",
  "drawn",
  "drew",
  "driven",
  "drove",
  "felt",
  "forgot",
  "forgotten",
  "froze",
  "frozen",
  "gave",
  "given",
  "got",
  "gotten",
  "had",
  "has",
  "held",
  "hid",
  "hidden",
  "kept",
  "knew",
  "known",
  "led",
  "left",
  "lost",
  "made",
  "meant",
  "met",
  "paid",
  "ran",
  "said",
  "sent",
  "shook",
  "shown",
  "sold",
  "sought",
  "spent",
  "stole",
  "stolen",
  "stood",
  "struck",
  "swept",
  "taken",
  "taught",
  "thought",
  "threw",
  "thrown",
  "told",
  "took",
  "understood",
  "was",
  "went",
  "were",
  "woke",
  "won",
  "wore",
  "written",
  "wrote",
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
 * third person, such as "added", "adding" or "adds", by its ending, and an
 * irregular past form, such as "wrote", from a list.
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
  if (isInflected(verb)) {
    return `The title "${title}" opens with "${verb}", which is not an imperative verb. Start the description with the verb's base form, such as "add" rather than "added", "adding" or "adds".`;
  }
  return undefined;
}

// Prefixes that make a verb from a verb, such as "reseed" from "seed" or
// "undid" from "did", so each list covers the prefixed forms of its words.
// "pre" is left out because "present" would read as "pre" and "sent".
const VERB_PREFIXES = ["re", "un", "mis", "over", "out", "under", "with", "up"];

// A word that ends in a vowel and "s", such as "alias" or "focus", is usually
// a base form, while a third person form ends in a consonant or "e" and "s".
function isInflected(verb: string): boolean {
  if (inVerbList(verb, IRREGULAR_PAST_FORMS)) {
    return true;
  }
  return !inVerbList(verb, IMPERATIVE_VERBS) && /(?:ed|ing|[^aiosu]s)$/.test(verb);
}

function inVerbList(verb: string, list: ReadonlySet<string>): boolean {
  return (
    list.has(verb) ||
    VERB_PREFIXES.some((prefix) => verb.startsWith(prefix) && list.has(verb.slice(prefix.length)))
  );
}
