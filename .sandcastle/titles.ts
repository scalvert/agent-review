/**
 * The pull request title the implementer gives in its final message. A squash
 * merge makes the title the commit on main, and the changelog lists it, so
 * `main.ts` opens a pull request only under a title in the craft rules'
 * conventional commit form.
 */

// Subjects that open a statement about the change rather than an instruction,
// as in "we added the command" or "this adds the command".
const SUBJECT_WORDS: readonly string[] = ["i", "we", "you", "they", "he", "she", "it", "this", "these", "those"];

// Imperative verbs that end in "ed", which the past tense check lets through.
const VERBS_ENDING_IN_ED: readonly string[] = ["embed", "imbed", "shed", "shred", "wed"];

/**
 * Reads the pull request title from the implementer's final message. The
 * title counts only when the message's last nonblank line is the whole
 * `<pr-title>…</pr-title>` tag, because a summary that quotes the prompt's
 * example earlier in the message must not open a pull request under it.
 * @param message The implementer's final message.
 * @returns The trimmed title, or undefined when the last nonblank line is not a
 *   `<pr-title>` tag, or holds an empty one.
 */
export function readPullRequestTitle(message: string): string | undefined {
  const lastLine = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .findLast((line) => line !== "");
  const match = /^<pr-title>(?<title>.*)<\/pr-title>$/.exec(lastLine ?? "");
  return match?.groups?.title?.trim() || undefined;
}

/**
 * Names the way a description's first word reads as a statement rather than
 * an imperative: a subject such as "we", a past tense such as "added", a third
 * person form such as "adds" or a gerund such as "adding". It catches only
 * these clear forms and leaves the rest to the reviewer, because a wider rule
 * would refuse valid verbs such as "address", "focus" or "bring".
 * @param word The description's first word, or its part after the last
 *   hyphen, in lowercase letters only.
 * @returns How the word reads as a statement, or undefined when it may be an
 *   imperative.
 */
function declarativeForm(word: string): string | undefined {
  if (SUBJECT_WORDS.includes(word)) {
    return `starts with the subject "${word}"`;
  }
  if (word.endsWith("ed") && !word.endsWith("eed") && !VERBS_ENDING_IN_ED.includes(word)) {
    return `starts with "${word}", a past tense`;
  }
  if (/[^aisu]s$/.test(word)) {
    return `starts with "${word}", a third person form`;
  }
  if (word.endsWith("ing") && /[aeiouy]/.test(word.slice(0, -3))) {
    return `starts with "${word}", a gerund`;
  }
  return undefined;
}

/**
 * Checks a title against the craft rules' conventional commit form: a
 * lowercase type, an optional scope in parentheses, then `: ` and a lowercase
 * imperative description.
 * @param title The title to check, or undefined when the implementer gave none.
 * @returns Why the title fails, or undefined when it is in the form.
 */
export function titleProblem(title: string | undefined): string | undefined {
  if (title === undefined) {
    return "the final message does not end with a <pr-title> line.";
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
  if (!/^[a-z]+$/.test(type)) {
    return `the title "${title}" has the type "${type}", which is not a lowercase word.`;
  }
  if (scope !== undefined && !/^\S+$/.test(scope)) {
    return `the title "${title}" has the scope "${scope}", which is empty or holds a space.`;
  }
  if (!/^[a-z]/.test(description)) {
    return `the title "${title}" has a description that does not start with a lowercase letter.`;
  }
  // A compound verb such as "re-embed" takes its tense from the part after the
  // last hyphen, so the check reads "embed" rather than "reembed".
  const firstWord = description.split(/\s/, 1)[0] ?? "";
  const verb = (firstWord.split("-").at(-1) ?? "").replace(/[^a-z]/g, "");
  const form = declarativeForm(verb);
  if (form !== undefined) {
    return `the title "${title}" has a description that ${form}, not an imperative such as "add".`;
  }
  return undefined;
}
