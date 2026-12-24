// Read-only GitHub facts for merge eligibility. It never writes to GitHub.
//
// api(path) returns the parsed JSON for a GET request, or throws with
// .status for an HTTP error. The default uses the gh command, which must be
// signed in; tests pass a fake.
import { execFileSync } from 'node:child_process';

/**
 * Reads a GitHub API path with the gh command.
 * @param {string} path The API path, such as repos/owner/name/pulls/1.
 * @returns {any} The parsed JSON response.
 */
export function ghApi(path) {
  try {
    return JSON.parse(
      execFileSync('gh', ['api', '-H', 'Accept: application/vnd.github+json', path], {
        encoding: 'utf8',
        maxBuffer: 64 << 20,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
  } catch (error) {
    const status = /HTTP (\d{3})/.exec(String(error.stderr))?.[1];
    throw Object.assign(
      new Error(`gh api ${path}: ${String(error.stderr ?? error.message).trim()}`),
      { status: status ? Number(status) : null }
    );
  }
}

/**
 * Reads every page of a list endpoint, up to 30 pages of 100.
 * @param {(path: string) => any} api Reads one API path.
 * @param {string} path The list endpoint.
 * @returns {any[]} The items from every page.
 */
function pages(api, path) {
  const out = [];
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
 * @param {{ repo: string, key: string, api?: (path: string) => any }} options The review and how to read the API.
 * @returns {{ state: string, reason: string | null }} The state, with the reason when it is unknown.
 */
export function pullState({ repo, key, api = ghApi }) {
  if (!/^[1-9][0-9]*$/.test(String(key)))
    return { state: 'unknown', reason: 'the key is a branch, not a pull request number' };
  try {
    const pr = api(`repos/${repo}/pulls/${key}`);
    return {
      state: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
      reason: null,
    };
  } catch (error) {
    return { state: 'unknown', reason: error.message.split('\n', 1)[0] };
  }
}

// Facts the host knows. mergeBase, policyDigest and dependencyChanges come
// from the local repository; the caller adds them.
/**
 * The facts GitHub knows about a pull request, for merge eligibility.
 * @param {{ repo: string, number: number | string, api?: (path: string) => any, now?: () => string }} options The pull request, how to read the API, and the clock.
 * @returns {any} The host facts.
 */
export function githubFacts({ repo, number, api = ghApi, now = () => new Date().toISOString() }) {
  const pr = api(`repos/${repo}/pulls/${number}`);
  const head = pr.head.sha;
  const commits = pages(api, `repos/${repo}/pulls/${number}/commits`).map((c) => ({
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
  const changedPaths = [
    ...new Set(files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean))),
  ];
  const runs = pages(api, `repos/${repo}/commits/${head}/check-runs`).map((r) => ({
    name: r.name,
    headSha: r.head_sha,
    status: r.status,
    conclusion: r.conclusion,
    source: 'check-run',
  }));
  // Branch protection can require contexts posted through the Statuses API,
  // which never appear as check runs. The combined status has the latest
  // state per context.
  const STATUS = {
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

  let required = null;
  let requiredApprovals = 0;
  let isProtectionKnown = false;
  try {
    const p = api(`repos/${repo}/branches/${encodeURIComponent(pr.base.ref)}/protection`);
    isProtectionKnown = true;
    const rsc = p.required_status_checks;
    required = rsc
      ? [...new Set([...(rsc.contexts ?? []), ...(rsc.checks ?? []).map((c) => c.context)])]
      : [];
    requiredApprovals = p.required_pull_request_reviews?.required_approving_review_count ?? 0;
  } catch (error) {
    // 404: no protection, which is not the same as protection satisfied.
    // 403: no permission to read it. Either way it stays unknown.
    if (error.status !== 404 && error.status !== 403) throw error;
  }

  // An approval counts if it is the reviewer's latest review, is for the
  // current head, and the reviewer can write to the repository. Anyone who
  // can see a pull request can approve it; GitHub ignores those approvals,
  // and so does this. If the permission cannot be read, it does not count.
  const latest = new Map();
  for (const r of pages(api, `repos/${repo}/pulls/${number}/reviews`))
    if (r.user?.login) latest.set(r.user.login, r);
  const ignored = [];
  let approvals = 0;
  for (const r of latest.values()) {
    if (r.state !== 'APPROVED' || r.commit_id !== head) continue;
    let permission = null;
    try {
      permission = api(
        `repos/${repo}/collaborators/${encodeURIComponent(r.user.login)}/permission`
      ).permission;
    } catch (error) {
      if (error.status !== 404 && error.status !== 403) throw error;
    }
    if (['admin', 'maintain', 'write'].includes(permission)) approvals += 1;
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
