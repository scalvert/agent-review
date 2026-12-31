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

// Imperative verbs that the endings below would otherwise read as past tense.
const IMPERATIVE_EXCEPTIONS = new Set(["embed"]);

// Past forms that no ending gives away. Forms that are also a base verb, such
// as "set", "put", "read" and "found", stay out, because "set the scope" is
// imperative.
const IRREGULAR_PAST_FORMS = new Set([
  "became", "been", "began", "begun", "bent", "bled", "bought", "broke", "broken", "brought",
  "built", "came", "caught", "chose", "chosen", "crept", "dealt", "did", "done", "drawn",
  "drew", "driven", "drove", "dug", "fed", "fell", "fallen", "felt", "fled", "flew", "flown",
  "forgot", "forgotten", "froze", "frozen", "gave", "given", "gone", "got", "gotten", "grew",
  "grown", "had", "held", "hid", "hidden", "kept", "knew", "known", "laid", "led", "lost",
  "made", "meant", "met", "paid", "ran", "rang", "rode", "said", "sang", "sent", "shook",
  "shown", "slept", "sold", "sought", "sped", "spent", "spoke", "spoken", "stole", "stood",
  "struck", "stuck", "swept", "taken", "taught", "thought", "threw", "thrown", "told", "took",
  "understood", "was", "went", "were", "woke", "won", "wore", "wrote", "written",
]);

// A prefix leaves the verb's form as it was, so "unembed" is imperative like
// "embed" and "rebuilt" is past tense like "built".
const VERB_PREFIXES = ["dis", "mis", "out", "over", "pre", "re", "un", "under"];

function withoutPrefix(word: string): string {
  const prefix = VERB_PREFIXES.find((candidate) => word.startsWith(candidate) && word.length > candidate.length + 2);
  return prefix ? word.slice(prefix.length) : word;
}

const VOWEL = /[aeiouy]/;

// A verb ending in "ed" reads as past tense ("added"), one ending in "ing" as
// a participle ("adding") and one ending in a single "s" as the third person
// ("adds"). Short verbs such as "shed" and "bring" end the same way, but the
// letters before their ending hold no vowel, so they cannot be a stem of their
// own. Verbs such as "proceed", "pass", "focus" and "alias" are still
// imperative, so the check leaves the endings "eed", "ss", "us", "is" and "as"
// alone.
function isNotImperative(word: string): boolean {
  const stem = withoutPrefix(word);
  if (IRREGULAR_PAST_FORMS.has(word) || IRREGULAR_PAST_FORMS.has(stem)) {
    return true;
  }
  if (IMPERATIVE_EXCEPTIONS.has(word) || IMPERATIVE_EXCEPTIONS.has(stem)) {
    return false;
  }
  const pastTense = word.endsWith("ed") && !word.endsWith("eed") && VOWEL.test(word.slice(0, -2));
  const participle = word.endsWith("ing") && VOWEL.test(word.slice(0, -3));
  const thirdPerson = word.endsWith("s") && !["ss", "us", "is", "as"].some((ending) => word.endsWith(ending));
  return pastTense || participle || thirdPerson;
}

const CONVENTIONAL_TITLE = new RegExp(String.raw`^(${CONVENTIONAL_TYPES.join("|")})(\([^()\s]+\))?: (.+)$`);

/**
 * Checks a title against the conventional commit form in the craft rules: a
 * type, an optional scope in parentheses and a lowercase imperative
 * description after `: `, such as `chore(factory): retry before alerting`.
 * @param title The title to check, or `undefined` when the implementer gave none.
 * @returns Why the title fails, or `undefined` when it passes.
 */
export function titleProblem(title: string | undefined): string | undefined {
  if (title === undefined) {
    return "the agent's final message does not end with a <pr-title> line.";
  }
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
  if (isNotImperative(firstWord)) {
    return `the title "${title}" starts its description with "${firstWord}". Use the imperative, such as "add" rather than "added", "adding" or "adds".`;
  }
  return undefined;
}
