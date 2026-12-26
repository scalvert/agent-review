// The one interface through which the harness talks to a code host. Each
// host (GitHub through gh, GitLab through glab) has an adapter that
// implements every call here, and the same contract tests run against each.
//
// The core never imports this module or an adapter. The CLI picks an
// adapter once per command and hands the core plain facts.
import type {
  ApprovalsFact,
  BranchProtectionFact,
  CheckRunFact,
  ChecksFact,
  CommitFact,
} from '../core/decide/eligibility.ts';
import type { BranchTip } from '../core/policy/trust.ts';

/**
 * The code hosts an adapter can speak to.
 */
export type HostKind = 'github' | 'gitlab';

/**
 * A change on a host: a pull request or merge request in a repository.
 * repo is owner/name (group/project on GitLab). key is the review's key: a
 * change number, or a branch when there is no change yet.
 */
export interface ChangeRef {
  repo: string;
  key: string;
}

/**
 * Whether a change is open, merged or closed. "unknown" carries the reason,
 * such as a key that is a branch or a lookup that failed.
 */
export interface ChangeState {
  state: 'open' | 'merged' | 'closed' | 'unknown';
  reason: string | null;
}

/**
 * The facts a host knows about a change, for merge eligibility. The local
 * repository adds mergeBase, policyDigest and dependencyChanges.
 */
export interface HostFacts {
  observedAt: string;
  target: BranchTip;
  head: string;
  author: { login: string | null; type: string | null };
  commits: CommitFact[];
  commitsComplete: boolean;
  changedPaths: string[];
  checks: ChecksFact & { runs: CheckRunFact[] };
  approvals: ApprovalsFact;
  branchProtection: BranchProtectionFact;
}

/**
 * One comment in a review thread. author is null for a deleted account.
 */
export interface ThreadComment {
  id: string;
  author: string | null;
  body: string;
  createdAt: string;
  url: string;
}

/**
 * A review thread on a change: comments anchored to one line of one file.
 * line is the line in the current diff, or the original line when the
 * thread is outdated (its line changed since it was opened). author is who
 * opened it. comments holds every comment, oldest first.
 */
export interface Thread {
  id: string;
  path: string;
  line: number | null;
  author: string | null;
  resolved: boolean;
  outdated: boolean;
  url: string;
  comments: ThreadComment[];
}

/**
 * A line comment in a review to submit. ref is the caller's own key for it,
 * such as a finding's ID: it is never sent to the host, and comes back on the
 * matching LinkedThread. line is in the new version of the file, and
 * startLine, if given, starts a range that ends at line.
 */
export interface DraftComment {
  ref: string;
  path: string;
  line: number;
  startLine?: number | undefined;
  body: string;
}

/**
 * A review to submit: one comment-only review that never approves and never
 * requests changes. commitId is the head it is about; a stale one is refused.
 */
export interface ReviewDraft {
  commitId: string;
  body: string;
  comments: DraftComment[];
}

/**
 * The thread a submitted line comment opened, by the comment's ref.
 */
export interface LinkedThread {
  ref: string;
  threadId: string;
  url: string;
}

/**
 * What submitting a review returns: its URL and the thread for each line comment.
 */
export interface SubmittedReview {
  url: string;
  threads: LinkedThread[];
}

/**
 * Every call the harness makes to a code host.
 *
 * changeState never throws: a failure is "unknown" with the reason.
 * listThreads returns every thread, resolved or not. reply, resolve and
 * submitReview are the only writes, and submitReview submits one
 * comment-only review.
 */
export interface HostAdapter {
  kind: HostKind;
  changeState(change: ChangeRef): ChangeState;
  eligibilityFacts(change: ChangeRef): HostFacts;
  listThreads(change: ChangeRef): Thread[];
  reply(change: ChangeRef, threadId: string, body: string): void;
  resolve(change: ChangeRef, threadId: string): void;
  submitReview(change: ChangeRef, review: ReviewDraft): SubmittedReview;
}

/**
 * Runs a host CLI (gh or glab) with arguments and optional standard input,
 * and returns its standard output. It throws when the command fails. Tests
 * pass a fake that replays recorded responses.
 */
export type HostRunner = (cliArguments: string[], input?: string) => string;

/**
 * Checks a review draft before anything reaches the host, and throws with
 * the reason when it cannot be submitted.
 * @param review The draft.
 * @param host The host's name, for messages, such as GitHub.
 * @param maxComments The most line comments one review may hold.
 */
export function checkReviewDraft(review: ReviewDraft, host: string, maxComments = Infinity): void {
  const bad = (why: string): never => {
    throw new Error(`${host}: the review cannot be submitted: ${why}`);
  };
  if (!/^[0-9a-f]{40}$/.test(String(review?.commitId))) bad('commitId must be a full commit SHA');
  if (typeof review.body !== 'string') bad('body must be text');
  if (!Array.isArray(review.comments)) bad('comments must be a list');
  if (!review.body.trim() && review.comments.length === 0)
    bad('it has neither a body nor a line comment');
  if (review.comments.length > maxComments)
    bad(
      `it has ${review.comments.length} line comments, and one review holds at most ${maxComments}`
    );
  const references = new Set<string>();
  for (const c of review.comments) {
    const where = `comment ${JSON.stringify(c.ref)}`;
    if (typeof c.ref !== 'string' || !c.ref) bad('every line comment needs a ref');
    if (references.has(c.ref)) bad(`${where} appears twice`);
    references.add(c.ref);
    if (typeof c.path !== 'string' || !c.path) bad(`${where} has no path`);
    if (!Number.isSafeInteger(c.line) || c.line < 1) bad(`${where} has no line`);
    if (
      c.startLine !== undefined &&
      (!Number.isSafeInteger(c.startLine) || c.startLine < 1 || c.startLine >= c.line)
    )
      bad(`${where} starts at line ${c.startLine}, which is not before line ${c.line}`);
    if (typeof c.body !== 'string' || !c.body.trim()) bad(`${where} has no text`);
  }
}
