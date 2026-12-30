import { fileList } from "./conflicts.ts";

/**
 * What the factory does when an issue's run does not land: it retries once
 * from main with the first attempt's summary, then has an agent split the
 * issue into smaller ones, and only then asks a person. These functions take
 * every step that touches git, GitHub or an agent as an injected function, so
 * the tests can check them without `gh`.
 */

/** How many pieces a split may produce, at least and at most. */
export const SPLIT_PIECES = { min: 2, max: 3 };

/** How one attempt at an issue ended. */
export type AttemptResult =
  | { outcome: "merged" }
  /** Its pull request is stacked on another branch and waits for that one to merge. */
  | { outcome: "waiting" }
  /**
   * The agent's work did not land, so a fresh attempt or a split may still get
   * there. The summary is what the attempt left behind for the next agent, such
   * as the implementer's last message and the review findings that stopped it.
   */
  | { outcome: "failed"; reason: string; summary: string }
  /**
   * Its pull request conflicts with main in these files, and the implementer
   * could not resolve the conflict. A fresh attempt from main may still get
   * there, but a split would not.
   */
  | { outcome: "conflicted"; reason: string; summary: string; files: string[] }
  /** Something only a person can fix, such as the reviewer not running, so retrying would fail the same way. */
  | { outcome: "stopped"; reason: string }
  /** The implementer asked the owner a question, and its pull request waits as a draft for the answer. */
  | { outcome: "needs-taste"; question: string };

/** The steps {@link buildWithRecovery} takes, each injected so tests can fake it. */
export interface RecoverySteps {
  /**
   * Implements the issue through to a merge, or as far as it gets.
   * @param previousAttempt The failed attempt's summary, on the retry only.
   */
  attempt: (previousAttempt: string | undefined) => Promise<AttemptResult>;
  /** Closes the issue's pull request and deletes its branch, local and remote, so the next attempt starts from the current main. */
  discard: () => void;
  /**
   * Has an agent split the issue, files the pieces and closes the issue.
   * @param attempts Both attempts' summaries, for the agent to learn from.
   * @returns The pieces' issue numbers, in dependency order.
   */
  split: (attempts: string) => Promise<number[]>;
  /** Labels the issue `needs-human` with the reason in a comment. */
  needsHuman: (reason: string) => void;
}

/** How the factory left an issue. */
export type BuildOutcome =
  | { outcome: "merged" | "waiting" | "needs-human" }
  | { outcome: "needs-taste"; question: string }
  | { outcome: "split"; pieces: number[] };

/**
 * The issue a split filed this one from, read from the line
 * {@link splitIssueBody} writes.
 * @param body The issue's body.
 * @returns The original issue's number, or undefined when this issue did not come from a split.
 */
export function splitFrom(body: string): number | undefined {
  const match = /^Split from #(\d+)\b/m.exec(body);
  return match ? Number(match[1]) : undefined;
}

/**
 * The text an attempt's failure hands to the next agent: why the factory
 * stopped it, and what the attempt left behind. It holds no `` !` ``,
 * because the prompts would run that as a shell expression.
 * @param attempt Which attempt failed, counting from 1.
 * @param failure The failed attempt.
 * @returns The summary as Markdown.
 */
export function attemptSummary(attempt: number, failure: { reason: string; summary: string }): string {
  return [
    `## Attempt ${attempt}`,
    "",
    `The factory stopped it because ${failure.reason}`,
    "",
    failure.summary.trim() || "The attempt left no summary.",
  ]
    .join("\n")
    .replaceAll("!`", "! `");
}

/**
 * Builds one issue, and recovers when the run does not land. A failed first
 * attempt is discarded and retried once from main with its summary, because a
 * fresh start often gets past what tangled the first one, and the retry is
 * not labeled when it lands. When the retry fails too, the issue is likely too
 * large for one pull request, so it is split. An issue that came from a split
 * is not split again, so the pieces cannot multiply without a person. Nor is
 * one whose pull request conflicted with main beyond the implementer's
 * repair, because smaller pieces would meet the same change on main; a person
 * gets it, with the conflicting files named. A question for the owner ends
 * the build at once, because only the owner's answer moves it on.
 * @param issue The issue's number and body.
 * @param steps Runs the attempts, discards branches, splits and labels.
 * @returns How the issue was left.
 */
export async function buildWithRecovery(issue: { number: number; body: string }, steps: RecoverySteps): Promise<BuildOutcome> {
  const summaries: string[] = [];
  let reason = "";
  const conflictingFiles = new Set<string>();
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) steps.discard();
    const result = await steps.attempt(summaries.at(-1));
    if (result.outcome === "merged" || result.outcome === "waiting") return { outcome: result.outcome };
    if (result.outcome === "needs-taste") return result;
    if (result.outcome === "stopped") {
      steps.needsHuman(result.reason);
      return { outcome: "needs-human" };
    }
    if (result.outcome === "conflicted") for (const file of result.files) conflictingFiles.add(file);
    summaries.push(attemptSummary(attempt, result));
    reason = result.reason;
  }

  // The second attempt's branch stays for the person who takes the issue over.
  if (conflictingFiles.size > 0) {
    steps.needsHuman(
      `its pull request conflicted with main in ${fileList([...conflictingFiles])}, and the implementer could not resolve the conflict, so the factory does not split it. The retry from main did not land either; it stopped because ${reason}`,
    );
    return { outcome: "needs-human" };
  }
  const original = splitFrom(issue.body);
  if (original !== undefined) {
    steps.needsHuman(
      `it came from splitting #${original}, so the factory does not split it again, and both attempts failed. The second stopped because ${reason}`,
    );
    return { outcome: "needs-human" };
  }
  steps.discard();
  try {
    return { outcome: "split", pieces: await steps.split(summaries.join("\n\n")) };
  } catch (error) {
    steps.needsHuman(`both attempts failed, and splitting the issue failed too: ${(error as Error).message}`);
    return { outcome: "needs-human" };
  }
}

/** One piece of a split issue, as the splitting agent describes it. */
export interface SplitPiece {
  title: string;
  /** What the piece asks for, without its "Done when" line. */
  body: string;
  /** The check that says the piece is finished. */
  doneWhen: string;
  /** The earlier pieces this one needs, numbered from 1 in the agent's list. */
  dependsOn: number[];
}

/**
 * Reads the splitting agent's answer: a JSON list of two or three pieces, each
 * depending only on pieces before it. Requiring that order means filing them
 * in the order given always fills in `Depends on` with numbers that exist,
 * and the queue, which runs issues in number order, reaches each piece after
 * the ones it needs.
 * @param answer The JSON the agent wrote inside its output tag.
 * @returns The pieces.
 * @throws When the answer is not that shape, saying what is wrong.
 */
export function parseSplit(answer: string): SplitPiece[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer);
  } catch {
    throw new Error("the splitting agent's answer is not JSON.");
  }
  if (!Array.isArray(parsed) || parsed.length < SPLIT_PIECES.min || parsed.length > SPLIT_PIECES.max) {
    throw new Error(`the splitting agent must answer with a list of ${SPLIT_PIECES.min} or ${SPLIT_PIECES.max} pieces.`);
  }
  return parsed.map((value: unknown, index): SplitPiece => {
    const piece = (value ?? {}) as Record<string, unknown>;
    const position = index + 1;
    for (const field of ["title", "body", "doneWhen"]) {
      const text = piece[field];
      if (typeof text !== "string" || text.trim() === "") {
        throw new Error(`piece ${position} of the split has no ${field}.`);
      }
    }
    const dependsOn = piece.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.some((earlier) => !Number.isInteger(earlier) || earlier < 1 || earlier >= position)) {
      throw new Error(`piece ${position} of the split may depend only on pieces before it, numbered from 1.`);
    }
    return {
      title: (piece.title as string).trim(),
      body: (piece.body as string).trim(),
      doneWhen: (piece.doneWhen as string).trim(),
      dependsOn: [...new Set(dependsOn as number[])],
    };
  });
}

/**
 * The body of a filed piece: what the piece asks for, its "Done when" line,
 * the `Depends on` line the factory waits on, and the line that marks it as
 * split from the original, so it is not split again.
 * @param piece The piece.
 * @param original The issue that was split.
 * @param dependencies The issue numbers of the pieces it depends on.
 * @returns The body, without `` !` ``, which the implementer's prompt would run.
 */
export function splitIssueBody(piece: SplitPiece, original: number, dependencies: number[]): string {
  return [
    piece.body,
    "",
    `Done when: ${piece.doneWhen.replace(/^done when:\s*/i, "")}`,
    ...(dependencies.length > 0 ? ["", `Depends on ${dependencies.map((number) => `#${number}`).join(", ")}`] : []),
    "",
    `Split from #${original}, which failed twice in the factory. Where this piece and #${original} disagree, #${original} is the source of truth.`,
  ]
    .join("\n")
    .replaceAll("!`", "! `");
}

/** What {@link fileSplit} needs from GitHub. */
export interface SplitTracker {
  /** Files an issue as the owner and returns its number. */
  create: (issue: { title: string; body: string; labels: string[] }) => number;
  /** Comments on an issue and closes it. */
  close: (issue: number, comment: string) => void;
}

/**
 * Files the pieces of a split in order, so each `Depends on` names a piece
 * already filed, and closes the original with links to them. Each piece keeps
 * the original's labels, such as `factory`, because those decide what its
 * implementer may change.
 * @param original The split issue's number and labels.
 * @param pieces The pieces, as {@link parseSplit} returns them.
 * @param tracker Files and closes issues.
 * @returns The pieces' issue numbers, in the order filed.
 */
export function fileSplit(original: { number: number; labels: string[] }, pieces: SplitPiece[], tracker: SplitTracker): number[] {
  const numbers: number[] = [];
  for (const piece of pieces) {
    const dependencies = piece.dependsOn.map((earlier) => numbers[earlier - 1] as number);
    numbers.push(
      tracker.create({
        title: piece.title.replaceAll("!`", "! `"),
        body: splitIssueBody(piece, original.number, dependencies),
        labels: original.labels,
      }),
    );
  }
  const links = numbers.map((number) => `#${number}`);
  const list = links.length > 1 ? `${links.slice(0, -1).join(", ")} and ${links.at(-1)}` : links.join("");
  tracker.close(
    original.number,
    `The factory could not land this issue in two attempts, so it split it into ${list}. It works through them in that order. This issue's text stays the source of truth for them.`,
  );
  return numbers;
}

/**
 * The open issues an issue waits on, from lines such as `Depends on #12, #13`
 * or `Blocked by #12`.
 * @param body The issue's body.
 * @param open The numbers of the issues still open.
 * @returns The open issues it names on those lines.
 */
export function blockers(body: string, open: Set<number>): number[] {
  const found = new Set<number>();
  for (const line of body.match(/^[\s*_-]*(?:depends on|blocked by)\b.*$/gim) ?? []) {
    for (const match of line.matchAll(/#(\d+)/g)) found.add(Number(match[1]));
  }
  return [...found].filter((number) => open.has(number));
}
