// Writing to the code host: posting a review's reported findings, and
// reading, answering and resolving review threads. Every write needs the
// trusted policy's consent (actions.post), checked here before anything
// reaches the host.
//
//   review post      one comment-only review: a line comment for each reported
//                    finding on a line the change adds, the rest in the body.
//                    Each finding is then linked to the thread that carries it,
//                    as review link does, so a second run posts nothing and
//                    prints the first review's URL.
//   threads list     the unresolved threads, read-only.
//   threads reply    one reply; --expect-comments refuses a thread that moved on.
//   threads resolve  resolves a thread; --expect-comments as for reply.
//
// The host adapter is chosen by the command line and passed in, so the core
// never sees it.
import type { LocalGit } from '../adapters/git.ts';
import type {
  ChangeRef,
  DraftComment,
  HostAdapter,
  ReviewDraft,
  Thread,
} from '../adapters/host.ts';
import type {
  Finding,
  PolicySource,
  PolicyWarning,
  Reason,
  Review,
  ReviewState,
  Round,
} from '../index.ts';
import {
  activeRound,
  next,
  placement,
  trustedPolicy,
  POLICY_FILE,
  REFUSED,
  WorkflowError,
} from '../index.ts';

// Dispositions that say a finding is not a problem, so it is not posted.
const CLEARING = new Set(['wrong', 'intended', 'not-worth-it']);

const SEVERITY_LABEL: Record<string, string> = {
  blocker: 'Blocker',
  'should-fix': 'Should fix',
  nit: 'Nit',
};

// A plain comparison, so the order is the same in every locale.
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const reason = (code: string, message: string, extra: Record<string, unknown> = {}): Reason => ({
  code,
  message,
  ...extra,
});

/**
 * Refuses a step whose requirements are not met.
 * @param message What was refused.
 * @param reasons Every unmet requirement.
 */
function refuse(message: string, reasons: Reason[]): never {
  throw new WorkflowError(REFUSED, message, reasons);
}

/**
 * Where a policy was read from, for a person.
 * @param source The policy's source.
 * @returns Such as "agent-review.json at main (0123456789ab)".
 */
export function describeSource(source: PolicySource): string {
  const at = source.ref ? ` at ${source.ref}` : '';
  const commit = source.commit ? ` (${source.commit.slice(0, 12)})` : '';
  if (source.kind === 'default')
    return `the default policy, as there is no ${source.path ?? POLICY_FILE}${at}${commit}`;
  return `${source.path ?? POLICY_FILE}${at}${commit}`;
}

/**
 * Refuses unless the trusted policy at the target lets the harness post.
 * @param git The local repository.
 * @param target The target branch, whose tip holds the trusted policy.
 * @param what What would be posted, for the message.
 * @param warn Told of each warning about the legacy policy file.
 */
export function checkPostAllowed(
  git: LocalGit,
  target: string,
  what: string,
  warn?: (warning: PolicyWarning) => void
): void {
  let t;
  try {
    t = trustedPolicy({ git, targetRef: target, head: target, warn }).trusted;
  } catch (error) {
    // An invalid policy is refused as everywhere else; a target that cannot
    // be read leaves nothing to give consent.
    if (error instanceof Error && 'code' in error && /^policy\//.test(String(error.code)))
      throw error;
    refuse(`${what} was not posted`, [
      reason(
        'no-trusted-policy',
        `the trusted policy at ${target} cannot be read (${error instanceof Error ? error.message : String(error)}); give --target`
      ),
    ]);
  }
  if (t.policy.actions.post !== true)
    refuse(`${what} was not posted`, [
      reason(
        'post-disabled',
        `posting is off: actions.post is not true in the trusted policy, ${describeSource(t.source)}`,
        { source: t.source }
      ),
    ]);
}

/**
 * The findings a review post carries: the active round's reported findings,
 * and disputed ones a person said are real, unless a person since said they
 * are not a problem. In number order.
 * @param state The review state.
 * @param r The active round, which has reported.
 * @returns The findings.
 */
function postable(state: ReviewState, r: Round): Finding[] {
  const report = r.report;
  if (!report) return [];
  const approved = new Set(
    state.escalations
      .filter((x) => x.round === r.round && x.status === 'approved' && x.finding)
      .map((x) => x.finding)
  );
  return state.findings
    .filter(
      (f) =>
        f.round === r.round &&
        f.number !== null &&
        (report.reported.includes(f.id) || approved.has(f.id)) &&
        !(f.disposition && CLEARING.has(f.disposition.as))
    )
    .toSorted((a, b) => (a.number ?? 0) - (b.number ?? 0));
}

/**
 * A finding's place, such as src/a.ts:12.
 * @param place A file and line.
 * @param place.file The file.
 * @param place.line The line, if any.
 * @returns The place.
 */
const where = (place: { file: string | null; line: number | null }): string =>
  `${place.file ?? '(no file)'}${place.line == null ? '' : `:${place.line}`}`;

/**
 * What a finding says, as a person would write it in a review: what is
 * wrong, when it goes wrong and why, and the evidence. It never carries the
 * harness's finding or candidate numbers.
 * @param f The finding.
 * @param isInBody Whether it goes in the review's body, which names its place.
 * @returns The text, in Markdown.
 */
export function findingText(f: Finding, isInBody: boolean): string {
  const severity = placement(f).severity;
  const label = severity ? `**${SEVERITY_LABEL[severity] ?? severity}:** ` : '';
  const place = isInBody && f.file ? ` (\`${where(f)}\`)` : '';
  const parts = [`${label}${f.title.trim()}${place}`];
  const when = f.precondition?.trim();
  const scenario = f.scenario?.trim();
  if (when && scenario) parts.push(`When ${when.replace(/\.$/, '')}: ${scenario}`);
  else if (scenario) parts.push(scenario);
  if (f.evidence?.trim()) parts.push(f.evidence.trim());
  const others = f.instances.filter((other) => other.file !== f.file || other.line !== f.line);
  if (others.length > 0)
    parts.push(
      `The same problem is also at ${others.map((other) => `\`${where(other)}\``).join(', ')}.`
    );
  return parts.join('\n\n');
}

/**
 * The review to post: a line comment for each finding on a line the change
 * adds, and the rest in the body, with how the review ran.
 * @param r The round.
 * @param findings The findings to post, in number order.
 * @param changed The lines the change adds, by path.
 * @returns The draft, and which findings went in the body.
 */
export function reviewDraft(
  r: Round,
  findings: Finding[],
  changed: Map<string, Set<number>>
): { draft: ReviewDraft; inBody: Finding[] } {
  const comments: DraftComment[] = [];
  const inBody: Finding[] = [];
  for (const f of findings) {
    if (f.file && f.line != null && changed.get(f.file)?.has(f.line))
      comments.push({
        ref: String(f.number),
        path: f.file,
        line: f.line,
        body: findingText(f, false),
      });
    else inBody.push(f);
  }
  const runs = Object.values(r.runs).filter((run) => run.status === 'ok');
  const lenses = [...new Set(runs.map((run) => run.lens))].toSorted(byText);
  const families = [
    ...new Set(runs.map((run) => run.family).filter((family) => family !== null)),
  ].toSorted(byText);
  const total = findings.length;
  const how = [
    ...(lenses.length > 0 ? [`lenses: ${lenses.join(', ')}`] : []),
    ...(families.length > 0 ? [`model families: ${families.join(', ')}`] : []),
  ];
  const reviewers = `${runs.length} ${runs.length === 1 ? 'reviewer' : 'reviewers'}`;
  const found = `${total} ${total === 1 ? 'finding' : 'findings'}`;
  const below = comments.length > 0 ? `, ${comments.length} on the lines below` : '';
  const lines = [
    `Reviewed at ${r.binding.head.slice(0, 12)} by ${reviewers}${how.length > 0 ? ` (${how.join('; ')})` : ''}. ${found}${below}.`,
  ];
  if (inBody.length > 0) {
    lines.push(
      inBody.length === 1
        ? 'This one is not on a line the change adds:'
        : 'These are not on a line the change adds:'
    );
    for (const f of inBody) lines.push(findingText(f, true));
  }
  return {
    draft: { commitId: r.binding.head, body: lines.join('\n\n'), comments },
    inBody,
  };
}

/**
 * What review post did: whether it posted, the review's URL, and the
 * thread that carries each finding, by finding number.
 */
export interface PostResult {
  posted: boolean;
  url: string;
  head: string;
  comments: number;
  inBody: number;
  threads: { finding: number; thread: string; url: string | null }[];
}

/**
 * Posts the active round's report as one comment-only review, once.
 * @param options The review, the repository, and the host.
 * @param options.review The open review.
 * @param options.git The local repository.
 * @param options.target The target branch, whose tip holds the trusted policy.
 * @param options.change The pull request or merge request.
 * @param options.host Chooses the host adapter; called only to post.
 * @param options.actor Who calls.
 * @param options.opId The operation's ID, if any.
 * @param options.warn Told of each warning about the legacy policy file.
 * @returns What it did.
 */
export function postReview({
  review,
  git,
  target,
  change,
  host,
  actor,
  opId,
  warn,
}: {
  review: Review;
  git: () => LocalGit;
  target: () => string;
  change: ChangeRef;
  host: () => HostAdapter;
  actor: string;
  opId?: string | undefined;
  warn?: ((warning: PolicyWarning) => void) | undefined;
}): PostResult {
  const state = review.read();
  const r = activeRound(state);
  if (!r) refuse('the review was not posted', [reason('not-started', 'no review has started')]);
  const status = next(state).status;
  if (status === 'invalidated')
    refuse('the review was not posted', [
      reason(
        'head-moved',
        `round ${r.round} was made at ${r.binding.head.slice(0, 12)}, and the change has moved since; a new round is needed (review start)`
      ),
    ]);
  if (status !== 'reported' && status !== 'complete')
    refuse('the review was not posted', [
      reason('not-reported', `the review is ${status}; post it once it is reported`),
    ]);
  // A round that has reported has its report.
  const reported = r as Round & { report: NonNullable<Round['report']> };
  // Consent first, so nothing reaches the host without it. The round's own
  // policy must allow it too: it is the policy the review ran under.
  if (reported.policy.resolved.actions?.post !== true)
    refuse('the review was not posted', [
      reason(
        'post-disabled',
        `posting is off: actions.post is not true in the policy round ${r.round} ran under, ${describeSource(reported.policy.source)}`,
        { source: reported.policy.source }
      ),
    ]);
  checkPostAllowed(git(), target(), 'the review', warn);

  const findings = postable(state, reported);
  const posted = findings.filter((f) => f.thread);
  if (posted.length > 0) {
    // Posted before. A finding in the body is linked to the review itself,
    // so its URL is the review's; with none, the first line comment's.
    const isBody = (f: Finding): boolean => f.thread?.id === f.thread?.url;
    const first = posted.find((f) => isBody(f)) ?? posted[0];
    return {
      posted: false,
      url: first?.thread?.url ?? first?.thread?.id ?? '',
      head: r.binding.head,
      comments: posted.filter((f) => !isBody(f)).length,
      inBody: posted.filter((f) => isBody(f)).length,
      threads: posted.map((f) => ({
        finding: f.number ?? 0,
        thread: f.thread?.id ?? '',
        url: f.thread?.url ?? null,
      })),
    };
  }
  if (findings.length === 0)
    refuse('the review was not posted', [
      reason('nothing-to-post', `round ${r.round} reported no findings to post`),
    ]);

  let changed: Map<string, Set<number>>;
  try {
    changed = git().changedLines(r.binding.mergeBase, r.binding.head);
  } catch (error) {
    refuse('the review was not posted', [
      reason(
        'change-unreadable',
        `the change at ${r.binding.head.slice(0, 12)} cannot be read here (${error instanceof Error ? error.message.split('\n', 1)[0] : String(error)}); fetch it first`
      ),
    ]);
  }
  const { draft, inBody } = reviewDraft(reported, findings, changed);
  const submitted = host().submitReview(change, draft);

  const threads: PostResult['threads'] = [];
  const record = (n: number, thread: string, url: string): void => {
    review.link({
      finding: n,
      thread,
      url,
      actor,
      opId: opId === undefined ? undefined : `${opId}:link:${n}`,
    });
    threads.push({ finding: n, thread, url });
  };
  for (const t of submitted.threads) record(Number(t.ref), t.threadId, t.url);
  // A finding in the body is carried by the review itself.
  for (const f of inBody) record(f.number ?? 0, submitted.url, submitted.url);
  threads.sort((a, b) => a.finding - b.finding);
  return {
    posted: true,
    url: submitted.url,
    head: r.binding.head,
    comments: draft.comments.length,
    inBody: inBody.length,
    threads,
  };
}

/**
 * The unresolved threads on a change.
 * @param host The host adapter.
 * @param change The pull request or merge request.
 * @returns The threads, as the host lists them.
 */
export function openThreads(host: HostAdapter, change: ChangeRef): Thread[] {
  return host.listThreads(change).filter((t) => !t.resolved);
}

/**
 * Refuses when a thread is gone, or has a different number of comments than
 * the caller read, so an agent never answers a thread that moved on.
 * @param host The host adapter.
 * @param change The pull request or merge request.
 * @param threadId The thread.
 * @param expected The number of comments the caller read, or null to skip the check.
 * @param what What would be done, for the message.
 */
export function checkThread(
  host: HostAdapter,
  change: ChangeRef,
  threadId: string,
  expected: number | null,
  what: string
): void {
  if (expected === null) return;
  const thread = host.listThreads(change).find((t) => t.id === threadId);
  if (!thread)
    refuse(`${what} was not posted`, [
      reason('unknown-thread', `there is no thread ${threadId} on ${change.repo} ${change.key}`, {
        thread: threadId,
      }),
    ]);
  const count = thread.comments.length;
  if (count !== expected)
    refuse(`${what} was not posted`, [
      reason(
        'thread-moved',
        `thread ${threadId} now has ${count} ${count === 1 ? 'comment' : 'comments'}, not ${expected}; read it again before answering`,
        { thread: threadId, comments: count, expected }
      ),
    ]);
}

/**
 * Threads as short text: one line each, then each comment's first line.
 * @param threads The threads.
 * @returns The text.
 */
export function renderThreads(threads: Thread[]): string {
  if (threads.length === 0) return 'no unresolved threads';
  const out: string[] = [];
  for (const t of threads) {
    const count = `${t.comments.length} ${t.comments.length === 1 ? 'comment' : 'comments'}`;
    out.push(
      `${t.id}  ${where({ file: t.path, line: t.line })}  ${t.author ?? '(deleted)'}  ${count}${t.outdated ? '  outdated' : ''}`
    );
    for (const c of t.comments)
      out.push(`  ${c.author ?? '(deleted)'}: ${c.body.trim().split('\n', 1)[0] ?? ''}`);
  }
  return out.join('\n');
}

/**
 * What review post did, as short text.
 * @param out What it printed.
 * @returns The text.
 */
export function renderPost(out: PostResult): string {
  const counts = `${out.comments} line ${out.comments === 1 ? 'comment' : 'comments'}, ${out.inBody} in the body`;
  return out.posted
    ? `posted ${out.url}\n${counts}`
    : `already posted at ${out.head.slice(0, 12)}: ${out.url}`;
}
