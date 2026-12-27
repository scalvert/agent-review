/**
 * What the factory does with a flaky check: a check that failed and then
 * passed on a rerun of the same commit. The pull request that hit it is not at
 * fault, so it merges, and the flake becomes an issue of its own that goes to
 * the front of the queue. These functions take GitHub as an injected object,
 * so the tests can check them without `gh`.
 */

/** The label that marks an issue the factory filed for a flaky check. */
export const FLAKE_LABEL = "flake";

/** How many lines of the failed log a flake issue quotes. */
export const FLAKE_LOG_LINES = 150;

/**
 * Removes what an agent should not read from a CI log: colour codes, which are
 * noise, and the `` !` `` that `main.ts` refuses because the prompt would run
 * it as a shell expression. Keeps the last `lines` lines.
 * @param log The log as `gh run view --log-failed` prints it.
 * @param lines How many lines to keep from the end.
 * @returns The cleaned log.
 */
export function cleanLog(log: string, lines: number): string {
  return stripColours(log)
    .replaceAll("!`", "! `")
    .split("\n")
    .slice(-lines)
    .join("\n");
}

// GitHub Actions sets CI, and Vitest colours its output whenever CI is set.
function stripColours(log: string): string {
  return log.replace(/(?:\x1b|\^\[)\[[0-9;]*m/g, "");
}

// Vitest ends each FAIL line with the test's file, as ` [ test/a.test.ts ]`,
// and, when it retried or repeated the test, which attempts failed first, as
// ` (2nd retry)` or ` (3 times in initial run)`. Neither is part of the name,
// and both change between occurrences of the same flake.
const ATTEMPT = String.raw`[\w ]*?(?:times|initial run|retry|repeat)`;
const FAIL_LINE_SUFFIX = new RegExp(String.raw`(?:\s+\(${ATTEMPT}(?:, ${ATTEMPT})*\))?(?:\s+\[ [^\]]+ \])?$`);

/**
 * The tests a Vitest log reports as failed, from its `FAIL` lines, in order
 * and without repeats.
 * @param log The failed jobs' log, with or without colour codes.
 * @returns Each failed test as Vitest names it, such as `test/a.test.ts > does a thing`.
 */
export function failingTests(log: string): string[] {
  const found = new Set<string>();
  for (const match of stripColours(log).matchAll(/\bFAIL\s+(.+?)\s*$/gm)) {
    const name = match[1]?.replace(FAIL_LINE_SUFFIX, "");
    if (name) found.add(name);
  }
  return [...found];
}

/** One flake as the factory saw it on a pull request. */
export interface FlakeReport {
  /** The checks that failed and then passed on the rerun. */
  checks: string[];
  /** The failed jobs' log, read before the rerun replaced it. */
  log: string;
  /** The commit the checks failed and passed on. */
  commit: string;
  /** The pull request whose checks hit the flake. */
  pullRequest: number;
}

/** The title and body of a flake issue. */
export interface FlakeIssue {
  title: string;
  body: string;
}

/**
 * The issue for a flake, named for the failing test, or for the check when the
 * log names no test. The body holds the commit and the failed log, and says
 * that the fix is at the cause, because a timeout or retry would hide it.
 * @param report The flake.
 * @returns The issue's title and body.
 */
export function flakeIssue(report: FlakeReport): FlakeIssue {
  const tests = failingTests(report.log);
  const names = tests.length > 0 ? tests : report.checks;
  const subject = names[0] ?? "an unnamed check";
  const more = names.length > 1 ? ` and ${names.length - 1} more` : "";
  const body = [
    `${report.checks.join(", ")} failed on commit ${report.commit} of #${report.pullRequest} and passed when the factory reran the failed jobs on the same commit, so the failure is a flake.`,
    "",
    tests.length > 0 ? `Failing tests:\n\n${tests.map((test) => `- \`${test}\``).join("\n")}` : "The log names no failing test.",
    "",
    `The last ${FLAKE_LOG_LINES} lines of the failed jobs' log follow.`,
    "",
    "~~~~text",
    cleanLog(report.log, FLAKE_LOG_LINES),
    "~~~~",
    "",
    "Find the cause of the flake and fix it there. A longer timeout, a skip, a retry, a looser assertion or a deleted test hides the failure and does not fix it.",
    "",
    "Done when: the cause is fixed, with a test or an explanation that shows why the test no longer fails intermittently.",
  ].join("\n");
  // Test names come from the log as well, and main.ts refuses an issue that holds a shell expression anywhere.
  const safe = (text: string) => text.replaceAll("!`", "! `");
  return { title: safe(`Flaky test: ${subject}${more}`), body: safe(body) };
}

/** What {@link fileFlake} needs from GitHub. */
export interface FlakeTracker {
  /** The open issues labeled {@link FLAKE_LABEL}. */
  openFlakes: () => { number: number; title: string }[];
  /** Files an issue labeled {@link FLAKE_LABEL} and returns its number. */
  create: (issue: FlakeIssue) => number;
  /** Comments on an issue. */
  comment: (issue: number, body: string) => void;
}

/**
 * Files the issue for a flake, or, when an open flake issue already has the
 * same title, adds this occurrence to it as a comment, so one flaky test makes
 * one issue however often it fails.
 * @param report The flake.
 * @param tracker Reads, files and comments on issues.
 * @returns The flake issue's number and whether this call filed it.
 */
export function fileFlake(report: FlakeReport, tracker: FlakeTracker): { number: number; filed: boolean } {
  const issue = flakeIssue(report);
  const existing = tracker.openFlakes().find((open) => open.title === issue.title);
  if (existing) {
    tracker.comment(existing.number, `It happened again.\n\n${issue.body}`);
    return { number: existing.number, filed: false };
  }
  return { number: tracker.create(issue), filed: true };
}

/**
 * The order the factory works through issues: flake issues first, because
 * until one is fixed every pull request can hit it, then the rest, each group
 * oldest first.
 * @param issues The open issues.
 * @returns The same issues in queue order.
 */
export function queueOrder<T extends { number: number; labels: { name: string }[] }>(issues: T[]): T[] {
  const isFlake = (issue: T) => issue.labels.some((label) => label.name === FLAKE_LABEL);
  return [...issues].sort((a, b) => Number(isFlake(b)) - Number(isFlake(a)) || a.number - b.number);
}
