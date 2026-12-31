// The GitLab host adapter. Every call goes through `glab api`, so glab
// holds the sign-in and the token, for gitlab.com and for a self-hosted
// instance glab is signed in to. The only writes are a reply in a
// discussion, resolving a discussion, and one comment-only review. It never
// approves, requests changes or merges.
//
// How GitLab's terms map to the facts the harness reads (pipelines to check
// runs, approval rules to required approvals) is in docs/eligibility.md.
import { execFileSync } from 'node:child_process';
import type { CheckRunFact, CommitFact } from '../core/decide/eligibility.ts';
import { processOutput } from './git.ts';
import { checkReviewDraft } from './host.ts';
import type {
  ChangeRef,
  ChangeState,
  HostAdapter,
  HostFacts,
  HostRunner,
  LinkedThread,
  ReviewDraft,
  SubmittedReview,
  Thread,
  ThreadComment,
} from './host.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed GitLab API JSON, read field by field as GitLab documents it
type GitLabJson = any;

/**
 * The name of the check run that stands for a merge request's whole
 * pipeline. It is the required check when the project only allows merging
 * once the pipeline succeeds.
 */
export const PIPELINE_CHECK = 'pipeline';

// The access level GitLab gives a developer: the least that can push, and so
// the least whose approval counts, as write access does on GitHub.
const DEVELOPER = 30;
const ACCESS_LEVEL: Record<number, string> = {
  10: 'guest',
  20: 'reporter',
  30: 'developer',
  40: 'maintainer',
  50: 'owner',
};

// A job's status as a check run's status and conclusion. A job that failed
// but is allowed to fail is neutral, as GitLab treats it.
const JOB_STATUS: Record<string, [string, string | null]> = {
  success: ['completed', 'success'],
  failed: ['completed', 'failure'],
  canceled: ['completed', 'cancelled'],
  canceling: ['in_progress', null],
  skipped: ['completed', 'skipped'],
  manual: ['waiting', null],
  scheduled: ['queued', null],
  created: ['queued', null],
  pending: ['queued', null],
  waiting_for_resource: ['queued', null],
  waiting_for_callback: ['in_progress', null],
  preparing: ['in_progress', null],
  running: ['in_progress', null],
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// The HTTP status an API error carries, if any.
const statusOf = (error: unknown): unknown =>
  error !== null && typeof error === 'object' && 'status' in error ? error.status : undefined;

/**
 * Runs the glab command and returns its standard output. An HTTP error
 * carries its status, read from what glab printed.
 * @param cliArguments The arguments after glab.
 * @param input Standard input for the command, if any.
 * @param cli The glab command to run; glab by default.
 * @returns What glab printed.
 */
export function glabRun(cliArguments: string[], input?: string, cli = 'glab'): string {
  try {
    return execFileSync(cli, cliArguments, {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(input !== undefined && { input }),
    });
  } catch (error) {
    const said = String(processOutput(error)).trim();
    const status = /HTTP (\d{3})/.exec(said)?.[1] ?? /^glab: (\d{3}) /m.exec(said)?.[1];
    throw Object.assign(new Error(`glab ${cliArguments.at(-1) ?? ''}: ${said}`, { cause: error }), {
      status: status ? Number(status) : null,
    });
  }
}

/**
 * One request to the GitLab REST API through a runner.
 */
type Request = (method: string, path: string, body?: unknown) => GitLabJson;

/**
 * A REST client over glab api. The method and body are explicit, and a body
 * goes on standard input as JSON, so no text passes through a command line.
 * @param glab Runs glab.
 * @param hostname The instance's host name; glab's default when null.
 * @returns The client.
 */
function client(glab: HostRunner, hostname: string | null): Request {
  return (method, path, body) => {
    const cliArguments = ['api', '--method', method];
    if (hostname) cliArguments.push('--hostname', hostname);
    if (body !== undefined)
      cliArguments.push('--header', 'Content-Type: application/json', '--input', '-');
    cliArguments.push(path);
    const out = body === undefined ? glab(cliArguments) : glab(cliArguments, JSON.stringify(body));
    if (!out.trim()) return null;
    try {
      return JSON.parse(out);
    } catch {
      throw new Error(`GitLab ${method} ${path}: the response is not JSON`);
    }
  };
}

/**
 * Reads every page of a list endpoint, up to 30 pages of 100.
 * @param request Sends one request.
 * @param path The list endpoint.
 * @returns The items from every page, and whether the last page was read.
 */
function pages(request: Request, path: string): { items: GitLabJson[]; complete: boolean } {
  const items: GitLabJson[] = [];
  for (let page = 1; page <= 30; page++) {
    const batch = request(
      'GET',
      `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`
    );
    if (!Array.isArray(batch))
      throw new TypeError(`GitLab GET ${path}: the response is not a list`);
    items.push(...batch);
    if (batch.length < 100) return { items, complete: true };
  }
  return { items, complete: false };
}

/**
 * A GET that is null when the resource is missing (404) or cannot be read (403).
 * @param request Sends one request.
 * @param path The resource.
 * @returns Its JSON, or null.
 */
function readIfAllowed(request: Request, path: string): GitLabJson {
  try {
    return request('GET', path);
  } catch (error) {
    if (statusOf(error) === 404 || statusOf(error) === 403) return null;
    throw error;
  }
}

/**
 * The API paths of a merge request.
 * @param change The change: repo is the project's full path, key the merge request's IID.
 * @returns The project's path and the merge request's.
 */
function pathsOf(change: ChangeRef): { project: string; mr: string; iid: string } {
  const parts = String(change.repo).split('/');
  if (parts.length < 2 || parts.some((p) => !p))
    throw new Error(`GitLab: ${JSON.stringify(change.repo)} is not a project as group/name`);
  if (!/^[1-9][0-9]*$/.test(String(change.key)))
    throw new Error(
      `GitLab: ${JSON.stringify(change.key)} is a branch, not a merge request number`
    );
  const project = `projects/${encodeURIComponent(change.repo)}`;
  return { project, mr: `${project}/merge_requests/${change.key}`, iid: change.key };
}

/**
 * Whether a merge request is open, merged or closed. A locked merge request
 * is still open.
 * @param request Sends one request.
 * @param change The change.
 * @returns The state, with the reason when it is unknown.
 */
function changeState(request: Request, change: ChangeRef): ChangeState {
  if (!/^[1-9][0-9]*$/.test(String(change.key)))
    return { state: 'unknown', reason: 'the key is a branch, not a merge request number' };
  try {
    const mr = request('GET', pathsOf(change).mr);
    const state = mr?.state;
    if (state === 'merged' || state === 'closed') return { state, reason: null };
    if (state === 'opened' || state === 'locked') return { state: 'open', reason: null };
    return { state: 'unknown', reason: `GitLab reports the state ${JSON.stringify(state)}` };
  } catch (error) {
    return { state: 'unknown', reason: messageOf(error).split('\n', 1)[0] ?? '' };
  }
}

/**
 * A pipeline job as a check run.
 * @param job The job.
 * @param sha The commit its pipeline ran on.
 * @returns The check run.
 */
function jobRun(job: GitLabJson, sha: string): CheckRunFact {
  const [status, conclusion] = JOB_STATUS[job.status] ?? ['completed', 'failure'];
  return {
    name: String(job.name),
    headSha: sha,
    status,
    conclusion: conclusion === 'failure' && job.allow_failure === true ? 'neutral' : conclusion,
    source: 'job',
  };
}

/**
 * The facts GitLab knows about a merge request, for merge eligibility.
 * @param request Sends one request.
 * @param change The merge request.
 * @param now The clock, as an ISO timestamp.
 * @returns The host facts.
 */
function eligibilityFacts(request: Request, change: ChangeRef, now: () => string): HostFacts {
  const { project, mr: mrPath } = pathsOf(change);
  const mr = request('GET', mrPath);
  const head: string = mr.sha;

  // GitLab lists commits with names and emails, not accounts, so a commit's
  // author and committer are unknown. The signature says whether it is verified.
  const listed = pages(request, `${mrPath}/commits`);
  const commits: CommitFact[] = listed.items.map((c) => {
    const signature = readIfAllowed(
      request,
      `${project}/repository/commits/${encodeURIComponent(c.id)}/signature`
    );
    const status: string | null = signature?.verification_status ?? null;
    return {
      sha: c.id,
      verified: status === 'verified' || status === 'verified_system',
      reason: signature ? status : 'unsigned',
      author: null,
      committer: null,
    };
  });

  const diffs = pages(request, `${mrPath}/diffs`).items;
  const changedPaths: string[] = [
    ...new Set<string>(diffs.flatMap((d) => [d.new_path, d.old_path].filter(Boolean))),
  ];

  // The head pipeline's jobs, then the pipeline itself. A pipeline on
  // another commit, such as a merged-results pipeline, is not the head's.
  const runs: CheckRunFact[] = [];
  const pipeline = mr.head_pipeline;
  if (pipeline?.id) {
    const sha: string = pipeline.sha ?? '';
    for (const job of pages(request, `${project}/pipelines/${pipeline.id}/jobs`).items)
      runs.push(jobRun(job, sha));
    runs.push({
      ...jobRun({ name: PIPELINE_CHECK, status: pipeline.status }, sha),
      source: 'pipeline',
    });
  }

  // The project setting "Pipelines must succeed" makes the pipeline required.
  const settings = request('GET', project);
  const required = settings.only_allow_merge_if_pipeline_succeeds === true ? [PIPELINE_CHECK] : [];

  // Approval rules (GitLab Premium) each require a number of approvals; their
  // sum is what this requires, which never asks for fewer than GitLab does.
  // Without rules, the merge request's own count applies.
  const approvals = request('GET', `${mrPath}/approvals`);
  const state = readIfAllowed(request, `${mrPath}/approval_state`);
  const rules: GitLabJson[] = Array.isArray(state?.rules) ? state.rules : [];
  const requiredApprovals =
    rules.length > 0
      ? rules.reduce((sum, r) => sum + (Number(r.approvals_required) || 0), 0)
      : Number(approvals.approvals_required) || 0;

  // An approval is for the current head only when the project drops
  // approvals on every push. Otherwise none counts. Of those for the head,
  // only an approver with developer access or more counts.
  const config = readIfAllowed(request, `${project}/approvals`);
  const isResetOnPush = config?.reset_approvals_on_push === true;
  const ignored: { login: string; permission: string | null }[] = [];
  let count = 0;
  const approvers = (approvals.approved_by ?? []) as { user: GitLabJson }[];
  for (const { user } of approvers) {
    if (!user?.username) continue;
    const member = readIfAllowed(request, `${project}/members/all/${user.id}`);
    const level: number | null =
      typeof member?.access_level === 'number' ? member.access_level : null;
    const permission = level === null ? null : (ACCESS_LEVEL[level] ?? String(level));
    if (isResetOnPush && level !== null && level >= DEVELOPER) count += 1;
    else ignored.push({ login: user.username, permission });
  }

  // A protected target branch is GitLab's branch protection. It is satisfied
  // when GitLab says the merge request can merge.
  const target = mr.target_branch;
  const isProtected =
    readIfAllowed(request, `${project}/protected_branches/${encodeURIComponent(target)}`) !== null;
  const tip = request('GET', `${project}/repository/branches/${encodeURIComponent(target)}`);
  const mergeStatus: string | null = mr.detailed_merge_status ?? mr.merge_status ?? null;

  return {
    observedAt: now(),
    target: { ref: target, commit: tip.commit.id },
    head,
    author: {
      login: mr.author?.username ?? null,
      type: typeof mr.author?.bot === 'boolean' ? (mr.author.bot ? 'Bot' : 'User') : null,
    },
    commits,
    commitsComplete: listed.complete,
    changedPaths,
    checks: { required, runs },
    approvals: { count, required: requiredApprovals, ignored },
    branchProtection: {
      known: isProtected,
      satisfied: isProtected ? mergeStatus === 'mergeable' : null,
      mergeableState: mergeStatus,
    },
  };
}

/**
 * The web address of a note on a merge request.
 * @param mr The merge request.
 * @param noteId The note's ID.
 * @returns The address.
 */
const noteUrl = (mr: GitLabJson, noteId: unknown): string => `${mr.web_url}#note_${noteId}`;

/**
 * Every diff discussion on a merge request, with every note. A discussion
 * that is not on a line of a file, or a system note, is not a review thread.
 * @param request Sends one request.
 * @param change The merge request.
 * @returns The threads, in the order GitLab lists them.
 */
function listThreads(request: Request, change: ChangeRef): Thread[] {
  const { mr: mrPath } = pathsOf(change);
  const mr = request('GET', mrPath);
  const threads: Thread[] = [];
  for (const d of pages(request, `${mrPath}/discussions`).items) {
    const notes: GitLabJson[] = (d.notes ?? []).filter((n: GitLabJson) => n.system !== true);
    const first = notes[0];
    if (first?.type !== 'DiffNote' || !first.position) continue;
    const comments: ThreadComment[] = notes.map((n) => ({
      id: String(n.id),
      author: n.author?.username ?? null,
      body: n.body,
      createdAt: n.created_at,
      url: noteUrl(mr, n.id),
    }));
    const position = first.position;
    // GitLab moves a note's position to each new head while its line is
    // still in the diff; a position left on an older head is outdated.
    threads.push({
      id: String(d.id),
      path: position.new_path ?? position.old_path,
      line: position.new_line ?? position.old_line ?? null,
      author: comments[0]?.author ?? null,
      resolved: notes.filter((n) => n.resolvable).every((n) => n.resolved === true),
      outdated: position.head_sha !== mr.sha,
      url: comments[0]?.url ?? '',
      comments,
    });
  }
  return threads;
}

/**
 * Checks that a thread ID is a non-empty string.
 * @param threadId The discussion's ID.
 */
function needThreadId(threadId: string): void {
  if (typeof threadId !== 'string' || !threadId.trim())
    throw new Error('GitLab: a thread ID is needed');
}

/**
 * Submits one comment-only review: each comment becomes a draft note, and
 * one bulk publish posts them together. Then it finds the discussion each
 * line comment opened.
 * @param request Sends one request.
 * @param change The merge request.
 * @param review The review.
 * @returns The review's URL and the threads.
 */
function submitReview(request: Request, change: ChangeRef, review: ReviewDraft): SubmittedReview {
  const { mr: mrPath, iid } = pathsOf(change);
  checkReviewDraft(review, 'GitLab');
  const mr = request('GET', mrPath);
  if (mr.sha !== review.commitId)
    throw new Error(
      `GitLab: merge request !${iid} is at ${mr.sha}, not ${review.commitId}; a new round is needed`
    );
  // Publishing posts every draft note the signed-in user has on the merge
  // request, so drafts left from before would go out with this review.
  const existing = pages(request, `${mrPath}/draft_notes`).items;
  if (existing.length > 0)
    throw new Error(
      `GitLab: you have ${existing.length} unpublished draft comments on merge request !${iid}; publish or delete them first`
    );
  const references = mr.diff_refs ?? {};
  const renamed = new Map<string, string>();
  if (review.comments.length > 0)
    for (const d of pages(request, `${mrPath}/diffs`).items)
      if (d.new_path && d.old_path) renamed.set(d.new_path, d.old_path);

  const created: unknown[] = [];
  const discard = (): void => {
    for (const id of created)
      try {
        request('DELETE', `${mrPath}/draft_notes/${id}`);
      } catch {
        // The draft may be gone already; what is left is the user's to delete.
      }
  };
  try {
    const drafts = [
      ...(review.body.trim() ? [{ note: review.body }] : []),
      ...review.comments.map((c) => ({
        note: c.body,
        position: {
          position_type: 'text',
          base_sha: references.base_sha,
          start_sha: references.start_sha,
          head_sha: references.head_sha ?? review.commitId,
          old_path: renamed.get(c.path) ?? c.path,
          new_path: c.path,
          new_line: c.line,
        },
      })),
    ];
    for (const draft of drafts) {
      const note = request('POST', `${mrPath}/draft_notes`, draft);
      if (note?.id === undefined) throw new Error('GitLab: a draft comment was not created');
      created.push(note.id);
    }
    request('POST', `${mrPath}/draft_notes/bulk_publish`, {});
  } catch (error) {
    discard();
    throw error;
  }

  // Each line comment opened a discussion whose first note is that comment.
  // They are matched by path, line and text, each used once, newest first.
  const threads = listThreads(request, change).toReversed();
  const linked: LinkedThread[] = [];
  const used = new Set<string>();
  for (const c of review.comments) {
    const thread = threads.find(
      (t) =>
        !used.has(t.id) &&
        t.path === c.path &&
        t.line === c.line &&
        String(t.comments[0]?.body).trim() === c.body.trim()
    );
    if (!thread)
      throw new Error(
        `GitLab: the review was posted on ${mr.web_url}, but the thread for comment ${JSON.stringify(c.ref)} was not found`
      );
    used.add(thread.id);
    linked.push({ ref: c.ref, threadId: thread.id, url: thread.url });
  }
  return { url: linked[0]?.url ?? String(mr.web_url), threads: linked };
}

/**
 * The GitLab host adapter.
 * @param options How to reach GitLab, and the clock.
 * @param options.cli The glab command that glab runs by default; glab when omitted.
 * @param options.hostname The self-hosted instance's host name; glab's default when omitted.
 * @param options.glab Runs glab; the real one by default.
 * @param options.now The clock, as an ISO timestamp.
 * @returns The adapter.
 */
export function gitlabAdapter({
  cli = 'glab',
  hostname = null,
  glab = (cliArguments, input) => glabRun(cliArguments, input, cli),
  now = () => new Date().toISOString(),
}: {
  cli?: string | undefined;
  hostname?: string | null | undefined;
  glab?: HostRunner | undefined;
  now?: (() => string) | undefined;
} = {}): HostAdapter {
  const request = client(glab, hostname);
  return {
    kind: 'gitlab',
    changeState: (change) => changeState(request, change),
    eligibilityFacts: (change) => eligibilityFacts(request, change, now),
    listThreads: (change) => listThreads(request, change),
    reply(change, threadId, body) {
      const { mr } = pathsOf(change);
      needThreadId(threadId);
      if (typeof body !== 'string' || !body.trim()) throw new Error('GitLab: a reply needs text');
      const note = request('POST', `${mr}/discussions/${encodeURIComponent(threadId)}/notes`, {
        body,
      });
      if (note?.id === undefined)
        throw new Error(`GitLab: the reply to thread ${threadId} was not created`);
    },
    resolve(change, threadId) {
      const { mr } = pathsOf(change);
      needThreadId(threadId);
      const discussion = request('PUT', `${mr}/discussions/${encodeURIComponent(threadId)}`, {
        resolved: true,
      });
      const notes: GitLabJson[] = (discussion?.notes ?? []).filter((n: GitLabJson) => n.resolvable);
      if (notes.length === 0 || notes.some((n) => n.resolved !== true))
        throw new Error(`GitLab: thread ${threadId} was not resolved`);
    },
    submitReview: (change, review) => submitReview(request, change, review),
  };
}
