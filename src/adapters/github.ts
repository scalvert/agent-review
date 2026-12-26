// The GitHub host adapter. Change state and eligibility facts are read
// through the REST API; review threads and reviews go through GraphQL. The
// only writes are a thread reply, resolving a thread, and one comment-only
// review. It never approves, requests changes or merges.
//
// api(path) returns the parsed JSON for a GET request, or throws with
// .status for an HTTP error. gh(args, input) runs the gh command and returns
// its output. Both default to the real gh, which must be signed in; tests
// pass fakes that replay recorded responses.
import { execFileSync } from 'node:child_process';
import type { CheckRunFact, CommitFact } from '../core/decide/eligibility.ts';
import { processOutput } from './git.ts';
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

/**
 * Reads one GitHub API path and returns its parsed JSON. The JSON is
 * whatever GitHub sent, so each caller reads only the fields it needs.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed GitHub API JSON, read field by field as GitHub documents it
export type GitHubApi = (path: string) => any;

/**
 * The facts GitHub knows about a pull request.
 */
export type GitHubFacts = HostFacts;

// The HTTP status an API error carries, if any.
const statusOf = (error: unknown): unknown =>
  error !== null && typeof error === 'object' && 'status' in error ? error.status : undefined;

/**
 * Reads a GitHub API path with the gh command.
 * @param path The API path, such as repos/owner/name/pulls/1.
 * @param cli The gh command to run; gh by default.
 * @returns The parsed JSON response.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed GitHub API JSON, read field by field as GitHub documents it
export function ghApi(path: string, cli = 'gh'): any {
  try {
    return JSON.parse(
      execFileSync(cli, ['api', '-H', 'Accept: application/vnd.github+json', path], {
        encoding: 'utf8',
        maxBuffer: 64 << 20,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
  } catch (error) {
    const stderr =
      error !== null && typeof error === 'object' && 'stderr' in error ? error.stderr : undefined;
    const status = /HTTP (\d{3})/.exec(String(stderr))?.[1];
    const said = String(processOutput(error)).trim();
    throw Object.assign(new Error(`gh api ${path}: ${said}`), {
      status: status ? Number(status) : null,
    });
  }
}

/**
 * Reads every page of a list endpoint, up to 30 pages of 100.
 * @param api Reads one API path.
 * @param path The list endpoint.
 * @returns The items from every page.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- items of parsed GitHub API JSON
function pages(api: GitHubApi, path: string): any[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- items of parsed GitHub API JSON
  const out: any[] = [];
  for (let page = 1; page <= 30; page++) {
    const batch = api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const items = Array.isArray(batch) ? batch : (batch.check_runs ?? []);
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

// Whether a review's pull request is open, merged or closed, for gc. A key
// that is not a pull request number, or a failed lookup, is "unknown" with
// the reason, and gc then goes by idle time alone.
/**
 * Whether a review's pull request is open, merged or closed.
 * @param options The review and how to read the API.
 * @param options.repo The repository, as owner/name.
 * @param options.key The review's key: a pull request number or a branch.
 * @param options.api Reads one API path; gh by default.
 * @returns The state, with the reason when it is unknown.
 */
export function pullState({
  repo,
  key,
  api = ghApi,
}: {
  repo: string;
  key: string;
  api?: GitHubApi | undefined;
}): ChangeState {
  if (!/^[1-9][0-9]*$/.test(String(key)))
    return { state: 'unknown', reason: 'the key is a branch, not a pull request number' };
  try {
    const pr = api(`repos/${repo}/pulls/${key}`);
    return {
      state: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
      reason: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { state: 'unknown', reason: message.split('\n', 1)[0] ?? '' };
  }
}

// Facts the host knows. mergeBase, policyDigest and dependencyChanges come
// from the local repository; the caller adds them.
/**
 * The facts GitHub knows about a pull request, for merge eligibility.
 * @param options The pull request, how to read the API, and the clock.
 * @param options.repo The repository, as owner/name.
 * @param options.number The pull request's number.
 * @param options.api Reads one API path; gh by default.
 * @param options.now The clock, as an ISO timestamp.
 * @returns The host facts.
 */
export function githubFacts({
  repo,
  number,
  api = ghApi,
  now = () => new Date().toISOString(),
}: {
  repo: string;
  number: number | string;
  api?: GitHubApi | undefined;
  now?: (() => string) | undefined;
}): GitHubFacts {
  const pr = api(`repos/${repo}/pulls/${number}`);
  const head: string = pr.head.sha;
  const commits: CommitFact[] = pages(api, `repos/${repo}/pulls/${number}/commits`).map((c) => ({
    sha: c.sha,
    verified: c.commit?.verification?.verified === true,
    reason: c.commit?.verification?.reason ?? null,
    author: c.author?.login ?? null,
    // "web-flow" when GitHub itself committed and signed it.
    committer: c.committer?.login ?? null,
  }));
  // This endpoint lists at most 250 commits. With 250, some may be missing.
  const isCommitsComplete = commits.length < 250;
  const files = pages(api, `repos/${repo}/pulls/${number}/files`);
  const changedPaths: string[] = [
    ...new Set<string>(files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean))),
  ];
  const runs: CheckRunFact[] = pages(api, `repos/${repo}/commits/${head}/check-runs`).map((r) => ({
    name: r.name,
    headSha: r.head_sha,
    status: r.status,
    conclusion: r.conclusion,
    source: 'check-run',
  }));
  // Branch protection can require contexts posted through the Statuses API,
  // which never appear as check runs. The combined status has the latest
  // state per context.
  const STATUS: Record<string, [string, string | null]> = {
    success: ['completed', 'success'],
    failure: ['completed', 'failure'],
    error: ['completed', 'failure'],
    pending: ['in_progress', null],
  };
  const statuses = api(`repos/${repo}/commits/${head}/status`).statuses ?? [];
  for (const s of statuses) {
    const [status, conclusion] = STATUS[s.state] ?? ['completed', 'failure'];
    runs.push({ name: s.context, headSha: head, status, conclusion, source: 'status' });
  }

  let required: string[] | null = null;
  let requiredApprovals = 0;
  let isProtectionKnown = false;
  try {
    const p = api(`repos/${repo}/branches/${encodeURIComponent(pr.base.ref)}/protection`);
    isProtectionKnown = true;
    const rsc = p.required_status_checks;
    required = rsc
      ? [
          ...new Set<string>([
            ...(rsc.contexts ?? []),
            ...(rsc.checks ?? []).map((c: { context: string }) => c.context),
          ]),
        ]
      : [];
    requiredApprovals = p.required_pull_request_reviews?.required_approving_review_count ?? 0;
  } catch (error) {
    // 404: no protection, which is not the same as protection satisfied.
    // 403: no permission to read it. Either way it stays unknown.
    if (statusOf(error) !== 404 && statusOf(error) !== 403) throw error;
  }

  // An approval counts if it is the reviewer's latest review, is for the
  // current head, and the reviewer can write to the repository. Anyone who
  // can see a pull request can approve it; GitHub ignores those approvals,
  // and so does this. If the permission cannot be read, it does not count.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- reviews from parsed GitHub API JSON
  const latest = new Map<string, any>();
  for (const r of pages(api, `repos/${repo}/pulls/${number}/reviews`))
    if (r.user?.login) latest.set(r.user.login, r);
  const ignored: { login: string; permission: string | null }[] = [];
  let approvals = 0;
  for (const r of latest.values()) {
    if (r.state !== 'APPROVED' || r.commit_id !== head) continue;
    let permission: string | null = null;
    try {
      permission = api(
        `repos/${repo}/collaborators/${encodeURIComponent(r.user.login)}/permission`
      ).permission;
    } catch (error) {
      if (statusOf(error) !== 404 && statusOf(error) !== 403) throw error;
    }
    if (permission !== null && ['admin', 'maintain', 'write'].includes(permission)) approvals += 1;
    else ignored.push({ login: r.user.login, permission });
  }

  const target = api(`repos/${repo}/branches/${encodeURIComponent(pr.base.ref)}`);
  return {
    observedAt: now(),
    target: { ref: pr.base.ref, commit: target.commit.sha },
    head,
    author: { login: pr.user?.login ?? null, type: pr.user?.type ?? null },
    commits,
    commitsComplete: isCommitsComplete,
    changedPaths,
    checks: { required, runs },
    approvals: { count: approvals, required: requiredApprovals, ignored },
    // GitHub reports "clean" only when the pull request can merge with every
    // protection rule satisfied.
    branchProtection: {
      known: isProtectionKnown,
      satisfied: isProtectionKnown ? pr.mergeable_state === 'clean' : null,
      mergeableState: pr.mergeable_state ?? null,
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed GitHub GraphQL JSON, read field by field as GitHub documents it
type GraphQLData = any;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Runs the gh command and returns its standard output.
 * @param cliArguments The arguments after gh.
 * @param input Standard input for the command, if any.
 * @param cli The gh command to run; gh by default.
 * @returns What gh printed.
 */
export function ghRun(cliArguments: string[], input?: string, cli = 'gh'): string {
  try {
    return execFileSync(cli, cliArguments, {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(input !== undefined && { input }),
    });
  } catch (error) {
    const said = String(processOutput(error)).trim();
    throw new Error(`gh ${cliArguments.slice(0, 2).join(' ')}: ${said}`, { cause: error });
  }
}

/**
 * Sends one GraphQL request through gh and returns its data. The request
 * goes on standard input, so no text passes through a command line.
 * @param gh Runs gh.
 * @param query The GraphQL document; its operation's name labels errors.
 * @param variables The query's variables.
 * @returns The response's data.
 */
function graphql(gh: HostRunner, query: string, variables: Record<string, unknown>): GraphQLData {
  const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'request';
  const fail = (why: string): never => {
    throw new Error(`GitHub GraphQL ${name}: ${why}`);
  };
  let out = '';
  try {
    out = gh(['api', 'graphql', '--input', '-'], JSON.stringify({ query, variables }));
  } catch (error) {
    fail(messageOf(error));
  }
  let parsed: GraphQLData;
  try {
    parsed = JSON.parse(out);
  } catch {
    fail('the response is not JSON');
  }
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0)
    fail(parsed.errors.map((problem: { message?: unknown }) => String(problem.message)).join('; '));
  if (parsed?.data === null || typeof parsed?.data !== 'object') fail('the response has no data');
  return parsed.data;
}

/**
 * The owner, name and pull request number of a change.
 * @param change Thechange.
 * @returns The parts GraphQL takes.
 */
function pullRequestOf(change: ChangeRef): { owner: string; name: string; number: number } {
  const [owner, name, ...rest] = String(change.repo).split('/');
  if (!owner || !name || rest.length > 0)
    throw new Error(`GitHub: ${JSON.stringify(change.repo)} is not a repository as owner/name`);
  if (!/^[1-9][0-9]*$/.test(String(change.key)))
    throw new Error(`GitHub: ${JSON.stringify(change.key)} is a branch, not a pull request number`);
  return { owner, name, number: Number(change.key) };
}

/**
 * Checks that a thread ID is a non-empty string.
 * @param threadId The thread's ID.
 */
function needThreadId(threadId: string): void {
  if (typeof threadId !== 'string' || !threadId.trim())
    throw new Error('GitHub: a thread ID is needed');
}

const COMMENT_FIELDS = 'id author { login } body createdAt url';

const THREADS_QUERY = `query PullRequestThreads($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine
          comments(first: 100) {
            pageInfo { hasNextPage endCursor }
            nodes { ${COMMENT_FIELDS} }
          }
        }
      }
    }
  }
}`;

const THREAD_COMMENTS_QUERY = `query ThreadComments($id: ID!, $cursor: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { ${COMMENT_FIELDS} }
      }
    }
  }
}`;

const REPLY_MUTATION = `mutation ReplyToThread($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id url }
  }
}`;

const RESOLVE_MUTATION = `mutation ResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

const PULL_REQUEST_QUERY = `query PullRequestForReview($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { id headRefOid }
  }
}`;

// event is always COMMENT: the review never approves or requests changes.
const REVIEW_MUTATION = `mutation SubmitReview($pullRequestId: ID!, $commitOID: GitObjectID!, $body: String!, $threads: [DraftPullRequestReviewThread!]) {
  addPullRequestReview(input: { pullRequestId: $pullRequestId, commitOID: $commitOID, body: $body, event: COMMENT, threads: $threads }) {
    pullRequestReview {
      id url
      comments(first: 100) { nodes { id path body } }
    }
  }
}`;

// The review's comments come back in one page of this size, so a review
// holds at most this many line comments.
const MAX_REVIEW_COMMENTS = 100;

/**
 * A comment from GraphQL, in the adapter's shape.
 * @param c The comment node.
 * @returns The comment.
 */
const toComment = (c: GraphQLData): ThreadComment => ({
  id: c.id,
  author: c.author?.login ?? null,
  body: c.body,
  createdAt: c.createdAt,
  url: c.url,
});

/**
 * The pull request node of a response, or an error when it does not exist.
 * @param data The response's data.
 * @param change Thechange it was asked for.
 * @returns The pull request node.
 */
function pullRequestNode(data: GraphQLData, change: ChangeRef): GraphQLData {
  const pr = data?.repository?.pullRequest;
  if (!pr) throw new Error(`GitHub: no pull request #${change.key} in ${change.repo}`);
  return pr;
}

/**
 * Every review thread on a pull request, with every comment.
 * @param gh Runs gh.
 * @param change Thepull request.
 * @returns The threads, in the order GitHub lists them.
 */
function listThreads(gh: HostRunner, change: ChangeRef): Thread[] {
  const { owner, name, number } = pullRequestOf(change);
  const threads: Thread[] = [];
  let cursor: string | null = null;
  for (;;) {
    const data = graphql(gh, THREADS_QUERY, { owner, name, number, cursor });
    const page = pullRequestNode(data, change).reviewThreads;
    const nodes: GraphQLData[] = page?.nodes ?? [];
    for (const n of nodes) {
      const comments: ThreadComment[] = (n.comments?.nodes ?? []).map((c: GraphQLData) =>
        toComment(c)
      );
      let more = n.comments?.pageInfo;
      while (more?.hasNextPage) {
        const next = graphql(gh, THREAD_COMMENTS_QUERY, { id: n.id, cursor: more.endCursor });
        const c = next?.node?.comments;
        if (!c) throw new Error(`GitHub: the comments of thread ${n.id} cannot be read`);
        comments.push(...(c.nodes ?? []).map((node: GraphQLData) => toComment(node)));
        more = c.pageInfo;
      }
      threads.push({
        id: n.id,
        path: n.path,
        line: n.line ?? n.originalLine ?? null,
        author: comments[0]?.author ?? null,
        resolved: n.isResolved === true,
        outdated: n.isOutdated === true,
        url: comments[0]?.url ?? '',
        comments,
      });
    }
    if (!page?.pageInfo?.hasNextPage) return threads;
    cursor = page.pageInfo.endCursor;
  }
}

/**
 * Refuses a review draft with the reason.
 * @param why What is wrong with it.
 */
function bad(why: string): never {
  throw new Error(`GitHub: the review cannot be submitted: ${why}`);
}

/**
 * Checks a review draft before anything reaches GitHub.
 * @param review The draft.
 */
function checkDraft(review: ReviewDraft): void {
  if (!/^[0-9a-f]{40}$/.test(String(review?.commitId))) bad('commitId must be a full commit SHA');
  if (typeof review.body !== 'string') bad('body must be text');
  if (!Array.isArray(review.comments)) bad('comments must be a list');
  if (!review.body.trim() && review.comments.length === 0)
    bad('it has neither a body nor a line comment');
  if (review.comments.length > MAX_REVIEW_COMMENTS)
    bad(
      `it has ${review.comments.length} line comments, and one review holds at most ${MAX_REVIEW_COMMENTS}`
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

/**
 * Submits one comment-only review and finds the thread each line comment opened.
 * @param gh Runs gh.
 * @param change Thepull request.
 * @param review The review.
 * @returns The review's URL and the threads.
 */
function submitReview(gh: HostRunner, change: ChangeRef, review: ReviewDraft): SubmittedReview {
  const { owner, name, number } = pullRequestOf(change);
  checkDraft(review);
  const pr = pullRequestNode(graphql(gh, PULL_REQUEST_QUERY, { owner, name, number }), change);
  if (pr.headRefOid !== review.commitId)
    throw new Error(
      `GitHub: pull request #${number} is at ${pr.headRefOid}, not ${review.commitId}; a new round is needed`
    );
  const threads = review.comments.map((c) => ({
    path: c.path,
    line: c.line,
    side: 'RIGHT',
    ...(c.startLine !== undefined && { startLine: c.startLine, startSide: 'RIGHT' }),
    body: c.body,
  }));
  const data = graphql(gh, REVIEW_MUTATION, {
    pullRequestId: pr.id,
    commitOID: review.commitId,
    body: review.body,
    threads,
  });
  const posted = data?.addPullRequestReview?.pullRequestReview;
  if (!posted?.url) throw new Error('GitHub: the review was not created');
  if (review.comments.length === 0) return { url: posted.url, threads: [] };

  // Each line comment opens a thread whose first comment is that comment.
  // The review's comments are matched to the draft's by path and text, each
  // used once, and then to their threads by that first comment.
  const unused: GraphQLData[] = [...(posted.comments?.nodes ?? [])];
  const byFirstComment = new Map<string, Thread>();
  for (const t of listThreads(gh, change)) {
    const first = t.comments[0];
    if (first) byFirstComment.set(first.id, t);
  }
  const linked: LinkedThread[] = [];
  for (const c of review.comments) {
    const index = unused.findIndex(
      (p) => p.path === c.path && String(p.body).trim() === c.body.trim()
    );
    const thread = index === -1 ? undefined : byFirstComment.get(unused[index].id);
    if (!thread)
      throw new Error(
        `GitHub: the review was posted at ${posted.url}, but the thread for comment ${JSON.stringify(c.ref)} was not found`
      );
    unused.splice(index, 1);
    linked.push({ ref: c.ref, threadId: thread.id, url: thread.url });
  }
  return { url: posted.url, threads: linked };
}

/**
 * The GitHub host adapter.
 * @param options How to reach GitHub, and the clock.
 * @param options.api Reads one REST API path; gh by default.
 * @param options.gh Runs gh, for GraphQL; the real gh by default.
 * @param options.now The clock, as an ISO timestamp.
 * @param options.cli The gh command that api and gh run by default; gh
 * when omitted.
 * @returns The adapter.
 */
export function githubAdapter({
  cli = 'gh',
  api = (path) => ghApi(path, cli),
  gh = (cliArguments, input) => ghRun(cliArguments, input, cli),
  now,
}: {
  api?: GitHubApi | undefined;
  gh?: HostRunner | undefined;
  now?: (() => string) | undefined;
  cli?: string | undefined;
} = {}): HostAdapter {
  return {
    kind: 'github',
    changeState: (change) => pullState({ repo: change.repo, key: change.key, api }),
    eligibilityFacts: (change) => githubFacts({ repo: change.repo, number: change.key, api, now }),
    listThreads: (change) => listThreads(gh, change),
    reply(change, threadId, body) {
      pullRequestOf(change);
      needThreadId(threadId);
      if (typeof body !== 'string' || !body.trim()) throw new Error('GitHub: a reply needs text');
      const data = graphql(gh, REPLY_MUTATION, { threadId, body });
      if (!data?.addPullRequestReviewThreadReply?.comment?.id)
        throw new Error(`GitHub: the reply to thread ${threadId} was not created`);
    },
    resolve(change, threadId) {
      pullRequestOf(change);
      needThreadId(threadId);
      const data = graphql(gh, RESOLVE_MUTATION, { threadId });
      if (data?.resolveReviewThread?.thread?.isResolved !== true)
        throw new Error(`GitHub: thread ${threadId} was not resolved`);
    },
    submitReview: (change, review) => submitReview(gh, change, review),
  };
}
