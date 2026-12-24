// Read-only GitHub facts for merge eligibility. It never writes to GitHub.
//
// api(path) returns the parsed JSON for a GET request, or throws with
// .status for an HTTP error. The default uses the gh command, which must be
// signed in; tests pass a fake.
import { execFileSync } from "node:child_process";
import type { CheckRun, CommitFact, Facts } from "../core/decide/eligibility.ts";
import type { HostState } from "../core/workflow/workdirs.ts";

// GitHub's JSON is a boundary: each response is read field by field, and
// its shape is GitHub's, not ours.
export type GhApi = (path: string) => any;

// An HTTP error from the API, with its status when there is one.
type ApiError = Error & { status?: number | null };

export function ghApi(path: string): any {
  try {
    return JSON.parse(execFileSync("gh", ["api", "-H", "Accept: application/vnd.github+json", path], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }));
  } catch (thrown) {
    const e = thrown as Error & { stderr?: string };
    const status = /HTTP (\d{3})/.exec(String(e.stderr))?.[1];
    throw Object.assign(new Error(`gh api ${path}: ${String(e.stderr ?? e.message).trim()}`), { status: status ? Number(status) : null });
  }
}

function pages(api: GhApi, path: string): any[] {
  const out: any[] = [];
  for (let page = 1; page <= 30; page++) {
    const batch = api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const items = Array.isArray(batch) ? batch : (batch.check_runs ?? []);
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

// Whether a review's pull request is open, merged or closed, for gc. A key
// that is not a pull request number, or a failed lookup, is "unknown" with
// the reason, and gc then goes by idle time alone.
export function pullState({ repo, key, api = ghApi }: { repo: string; key: string; api?: GhApi }): HostState {
  if (!/^[1-9][0-9]*$/.test(String(key))) return { state: "unknown", reason: "the key is a branch, not a pull request number" };
  try {
    const pr = api(`repos/${repo}/pulls/${key}`);
    return { state: pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open", reason: null };
  } catch (e) {
    return { state: "unknown", reason: (e as Error).message.split("\n")[0] ?? null };
  }
}

// Facts the host knows, every one of them observed.
export type GithubFacts = Facts &
  Required<Pick<Facts, "observedAt" | "target" | "author" | "commits" | "commitsComplete" | "changedPaths" | "checks" | "approvals" | "branchProtection">> & { head: string };

// Facts the host knows. mergeBase, policyDigest and dependencyChanges come
// from the local repository; the caller adds them.
export function githubFacts({ repo, number, api = ghApi, now = () => new Date().toISOString() }: { repo: string; number: string | number; api?: GhApi; now?: () => string }): GithubFacts {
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
  const commitsComplete = commits.length < 250;
  const files = pages(api, `repos/${repo}/pulls/${number}/files`);
  const changedPaths = [...new Set(files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)))];
  const runs: CheckRun[] = pages(api, `repos/${repo}/commits/${head}/check-runs`).map((r) => ({ name: r.name, headSha: r.head_sha, status: r.status, conclusion: r.conclusion, source: "check-run" }));
  // Branch protection can require contexts posted through the Statuses API,
  // which never appear as check runs. The combined status has the latest
  // state per context.
  const STATUS: Record<string, [string, string | null]> = { success: ["completed", "success"], failure: ["completed", "failure"], error: ["completed", "failure"], pending: ["in_progress", null] };
  for (const s of api(`repos/${repo}/commits/${head}/status`).statuses ?? []) {
    const [status, conclusion] = STATUS[s.state] ?? ["completed", "failure"];
    runs.push({ name: s.context, headSha: head, status, conclusion, source: "status" });
  }

  let required: string[] | null = null;
  let requiredApprovals = 0;
  let protectionKnown = false;
  try {
    const p = api(`repos/${repo}/branches/${encodeURIComponent(pr.base.ref)}/protection`);
    protectionKnown = true;
    const rsc = p.required_status_checks;
    required = rsc ? [...new Set([...(rsc.contexts ?? []), ...(rsc.checks ?? []).map((c: { context: string }) => c.context)])] : [];
    requiredApprovals = p.required_pull_request_reviews?.required_approving_review_count ?? 0;
  } catch (thrown) {
    const e = thrown as ApiError;
    // 404: no protection, which is not the same as protection satisfied.
    // 403: no permission to read it. Either way it stays unknown.
    if (e.status !== 404 && e.status !== 403) throw e;
  }

  // An approval counts if it is the reviewer's latest review, is for the
  // current head, and the reviewer can write to the repository. Anyone who
  // can see a pull request can approve it; GitHub ignores those approvals,
  // and so does this. If the permission cannot be read, it does not count.
  const latest = new Map<string, any>();
  for (const r of pages(api, `repos/${repo}/pulls/${number}/reviews`)) if (r.user?.login) latest.set(r.user.login, r);
  const ignored: { login: string; permission: string | null }[] = [];
  let approvals = 0;
  for (const r of [...latest.values()].filter((x) => x.state === "APPROVED" && x.commit_id === head)) {
    let permission: string | null = null;
    try {
      permission = api(`repos/${repo}/collaborators/${encodeURIComponent(r.user.login)}/permission`).permission;
    } catch (thrown) {
      const e = thrown as ApiError;
      if (e.status !== 404 && e.status !== 403) throw e;
    }
    if (permission !== null && ["admin", "maintain", "write"].includes(permission)) approvals += 1;
    else ignored.push({ login: r.user.login, permission });
  }

  const target = api(`repos/${repo}/branches/${encodeURIComponent(pr.base.ref)}`);
  return {
    observedAt: now(),
    target: { ref: pr.base.ref, commit: target.commit.sha },
    head,
    author: { login: pr.user?.login ?? null, type: pr.user?.type ?? null },
    commits,
    commitsComplete,
    changedPaths,
    checks: { required, runs },
    approvals: { count: approvals, required: requiredApprovals, ignored },
    // GitHub reports "clean" only when the pull request can merge with every
    // protection rule satisfied.
    branchProtection: { known: protectionKnown, satisfied: protectionKnown ? pr.mergeable_state === "clean" : null, mergeableState: pr.mergeable_state ?? null },
  };
}
