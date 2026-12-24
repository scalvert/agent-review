// Read-only GitHub facts for merge eligibility. It never writes to GitHub.
//
// api(path) returns the parsed JSON for a GET request, or throws with
// .status for an HTTP error. The default uses the gh command, which must be
// signed in; tests pass a fake.
import { execFileSync } from 'node:child_process';
import type {
  ApprovalsFact,
  BranchProtectionFact,
  CheckRunFact,
  ChecksFact,
  CommitFact,
} from '../core/decide/eligibility.ts';
import type { BranchTip } from '../core/policy/trust.ts';
import type { HostState } from '../core/workflow/workdirs.ts';
import { processOutput } from './git.ts';

/**
 * Reads one GitHub API path and returns its parsed JSON. The JSON is
 * whatever GitHub sent, so each caller reads only the fields it needs.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed GitHub API JSON, read field by field as GitHub documents it
export type GitHubApi = (path: string) => any;

/**
 * The facts GitHub knows about a pull request.
 */
export interface GitHubFacts {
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

// The HTTP status an API error carries, if any.
const statusOf = (error: unknown): unknown =>
  error !== null && typeof error === 'object' && 'status' in error ? error.status : undefined;

/**
 * Reads a GitHub API path with the gh command.
 * @param path The API path, such as repos/owner/name/pulls/1.
 * @returns The parsed JSON response.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed GitHub API JSON, read field by field as GitHub documents it
export function ghApi(path: string): any {
  try {
    return JSON.parse(
      execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github+json', path], {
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
}): HostState & { reason: string | null } {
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
