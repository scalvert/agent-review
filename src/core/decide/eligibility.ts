// Merge eligibility: a pure function of the review, its trusted policy, and
// facts observed from the repository host at decision time. It returns
// eligible, blocked or escalate, with every reason and the exact inputs it
// evaluated. It never acts.
//
// facts (from adapters; see docs/eligibility.md):
//   observedAt, target: { ref, commit }, head, mergeBase, policyDigest,
//   changedPaths, author: { login, type }, commits: [{ sha, verified, author }],
//   checks: { required: [names] | null, runs: [{ name, headSha, status, conclusion }] },
//   approvals: { count, required }, branchProtection: { known, satisfied },
//   dependencyChanges: null | [{ name, from, to, change, source }]
import { digestOf } from '../digest.ts';
import { matchPaths } from '../glob.ts';
import { isOneOf } from '../one-of.ts';
import { HOST_KINDS, type MergeRule, type MergeSettings } from '../policy/defaults.ts';
import type { BranchTip } from '../policy/trust.ts';
import type { Reason } from '../workflow/errors.ts';
import type {
  Binding,
  Classification,
  Finding,
  Invalidation,
  Resolution,
  ReviewState,
} from '../workflow/reducer.ts';
import { activeRound } from '../workflow/review.ts';
import { versionChange } from './semver.ts';

export const ELIGIBLE = 'eligible';
export const BLOCKED = 'blocked';
export const ESCALATE = 'escalate';

/**
 * What eligibility decided.
 */
export type Outcome = typeof ELIGIBLE | typeof BLOCKED | typeof ESCALATE;

/**
 * One commit on the pull request, as the host reports it.
 */
export interface CommitFact {
  sha: string;
  verified?: boolean | undefined;
  reason?: string | null | undefined;
  author?: string | null | undefined;
  committer?: string | null | undefined;
}

/**
 * One check run or commit status on a commit.
 */
export interface CheckRunFact {
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  source?: string | undefined;
}

/**
 * The checks branch protection requires, null when unknown, and the runs on the head.
 */
export interface ChecksFact {
  required: string[] | null;
  runs?: CheckRunFact[] | undefined;
}

/**
 * The approvals that count for the head, and how many branch protection requires.
 */
export interface ApprovalsFact {
  count: number;
  required?: number | undefined;
  ignored?: { login: string; permission: string | null }[] | undefined;
}

/**
 * Whether branch protection could be read, and whether it is satisfied.
 */
export interface BranchProtectionFact {
  known: boolean;
  satisfied: boolean | null;
  mergeableState?: string | null | undefined;
}

/**
 * One dependency change, from the lockfile diff. change is added, removed,
 * changed (a version step) or other, with detail saying why.
 */
export interface DependencyChange {
  name: string;
  from: string | null;
  to: string | null;
  change: string;
  source: string;
  detail?: string | undefined;
}

/**
 * Facts observed at decision time (see docs/eligibility.md). Any fact may be
 * missing; a missing fact never makes a change eligible. source is "github"
 * when the harness fetched the facts itself.
 */
export interface EligibilityFacts {
  observedAt?: string | null | undefined;
  source?: string | undefined;
  target?: BranchTip | null | undefined;
  localTarget?: BranchTip | null | undefined;
  head?: string | null | undefined;
  mergeBase?: string | null | undefined;
  policyDigest?: string | null | undefined;
  changedPaths?: string[] | null | undefined;
  author?: { login: string | null; type?: string | null | undefined } | null | undefined;
  commits?: CommitFact[] | null | undefined;
  commitsComplete?: boolean | undefined;
  checks?: ChecksFact | null | undefined;
  approvals?: ApprovalsFact | null | undefined;
  branchProtection?: BranchProtectionFact | null | undefined;
  dependencyChanges?: DependencyChange[] | null | undefined;
}

/**
 * Why one merge rule does not match.
 */
export interface RuleMiss {
  rule: string;
  why: string[];
}

/**
 * One reason for the outcome, and whether it blocks or escalates.
 */
export interface EligibilityReason extends Reason {
  effect: typeof BLOCKED | typeof ESCALATE;
  escalation?: string;
  finding?: number | null;
  rules?: RuleMiss[];
}

/**
 * The exact inputs an eligibility decision was made on.
 */
export interface EligibilityProvenance {
  round: number | null;
  binding: Binding | null;
  observed: {
    at: string | null;
    head: string | null;
    mergeBase: string | null;
    target: BranchTip | null;
    policyDigest: string | null;
    /**
     * The digest of the checks observed.
     */
    checks: string;
    approvals: ApprovalsFact | null;
  };
  factsDigest: string;
  factsSource: string;
  rule: string | null;
}

/**
 * An eligibility decision: the outcome, every reason for it, and what it was decided on.
 */
export interface Eligibility {
  outcome: Outcome;
  reasons: EligibilityReason[];
  provenance: EligibilityProvenance;
}

/**
 * Whether facts came from the harness reading a code host itself, rather
 * than from a file or a caller. Only those make a real decision.
 * @param source The facts' source, such as "github", "gitlab" or "file".
 * @returns Whether it is a code host's kind.
 */
export const isFetchedSource = (source: string): boolean => isOneOf(HOST_KINDS, source);

// Dispositions that say a reported finding is not a problem for this head.
const CLEARED = new Set(['wrong', 'intended', 'not-worth-it']);

// The committer GitHub records for commits it creates and signs itself.
export const HOST_COMMITTER = 'web-flow';

const block = (
  code: string,
  message: string,
  extra: Partial<EligibilityReason> = {}
): EligibilityReason => ({ effect: BLOCKED, code, message, ...extra });
const escalate = (
  code: string,
  message: string,
  extra: Partial<EligibilityReason> = {}
): EligibilityReason => ({ effect: ESCALATE, code, message, ...extra });

/**
 * Why a merge rule does not match the change.
 * @param rule A merge rule from the policy.
 * @param context The host's facts and the change's classification.
 * @param context.facts The host's facts.
 * @param context.classification The change's classification.
 * @returns One message per unmet condition; empty when the rule matches.
 */
function ruleReasons(
  rule: MergeRule,
  { facts, classification }: { facts: EligibilityFacts; classification: Classification | null }
): string[] {
  const out: string[] = [];
  const r = { requireVerifiedCommits: true, dependencies: null, minApprovals: 0, ...rule };
  if (!classification || !r.categories.includes(classification.category)) {
    out.push(
      `the change is classified ${classification?.category ?? 'nothing yet'}, not ${r.categories.join(' or ')}`
    );
  }
  const login = facts.author?.login;
  if (!login || !r.authors.includes(login))
    out.push(`the author is ${login ?? 'unknown'}, not ${r.authors.join(' or ')}`);
  if (r.requireVerifiedCommits) {
    const commits = facts.commits ?? [];
    if (commits.length === 0) out.push('the commits are unknown');
    if (facts.commitsComplete === false)
      out.push('the host listed only part of the commits, so not all can be checked');
    for (const c of commits) {
      const sha = String(c.sha).slice(0, 12);
      if (c.verified !== true) out.push(`commit ${sha} has no verified signature`);
      if (!c.author || !r.authors.includes(c.author))
        out.push(`commit ${sha} was authored by ${c.author ?? 'an unknown account'}`);
      // A verified signature only says the committer signed it. A bot's own
      // commits are committed and signed by the host (web-flow); a commit
      // someone else signed, with the bot's author email, is not.
      if (c.committer !== HOST_COMMITTER)
        out.push(
          `commit ${sha} was committed by ${c.committer ?? 'an unknown account'}, not signed by the host`
        );
    }
  }
  const paths = facts.changedPaths ?? [];
  if (paths.length === 0) out.push('no changed paths are known');
  const allowed = new Set(matchPaths(paths, r.paths).map((m) => m.path));
  for (const p of paths) if (!allowed.has(p)) out.push(`${p} is outside the rule's paths`);
  if (r.dependencies === 'patch') {
    const changes = facts.dependencyChanges;
    if (!Array.isArray(changes) || changes.length === 0)
      out.push(
        'there is no usable dependency evidence (no changes found, or a lockfile format the harness cannot read), so none can be shown to be patch updates'
      );
    else {
      for (const d of changes) {
        const kind = d.change === 'changed' ? versionChange(d.from, d.to) : d.change;
        if (kind === 'other' && d.detail)
          out.push(`${d.name} (${d.source}): ${d.detail}, so it is not a patch update`);
        else if (kind !== 'patch')
          out.push(
            `${d.name} ${d.from ?? '(none)'} -> ${d.to ?? '(none)'} is ${kind}, not a patch update`
          );
      }
    }
  }
  const need = Math.max(r.minApprovals, facts.approvals?.required ?? 0);
  if ((facts.approvals?.count ?? 0) < need)
    out.push(`${facts.approvals?.count ?? 0} approvals; ${need} needed`);
  return out;
}

/**
 * Decides whether the review's change may merge.
 * @param input The review state and the facts observed from the host.
 * @param input.state The review state.
 * @param input.facts The facts observed from the host.
 * @returns The outcome, every reason for it, and the inputs it was decided on.
 */
export function evaluateEligibility({
  state,
  facts,
}: {
  state: ReviewState;
  facts: EligibilityFacts;
}): Eligibility {
  const reasons: EligibilityReason[] = [];
  const r = activeRound(state);
  const provenance: EligibilityProvenance = {
    round: r?.round ?? null,
    binding: r?.binding ?? null,
    observed: {
      at: facts.observedAt ?? null,
      head: facts.head ?? null,
      mergeBase: facts.mergeBase ?? null,
      target: facts.target ?? null,
      policyDigest: facts.policyDigest ?? null,
      checks: digestOf(facts.checks ?? null),
      approvals: facts.approvals ?? null,
    },
    factsDigest: digestOf(facts),
    // Where the facts came from: the host's kind ("github" or "gitlab") when
    // the harness fetched them, otherwise whatever the caller said (a file
    // is "file"). Only fetched facts make a real decision; anything else is
    // a simulation.
    factsSource: facts.source ?? 'caller',
    rule: null,
  };
  const done = (outcome: Outcome): Eligibility => ({ outcome, reasons, provenance });

  if (!r) {
    reasons.push(
      block(
        'no-review',
        state.legacy?.length
          ? 'only v1 history exists; there is no review under a version 1 policy'
          : 'no review has started'
      )
    );
    return done(BLOCKED);
  }
  if (r.status === 'invalidated') {
    reasons.push(
      block(
        'review-invalidated',
        // An invalidated round records why.
        `round ${r.round} was invalidated (${(r.invalidated as Invalidation).reason}); review the new head`
      )
    );
    return done(BLOCKED);
  }

  // The review must be for exactly what would merge, under the policy that
  // governs it now.
  if (facts.head !== r.binding.head)
    reasons.push(
      block(
        'head-changed',
        `the head is now ${String(facts.head).slice(0, 12)}; the review covers ${r.binding.head.slice(0, 12)}`
      )
    );
  if (facts.mergeBase !== r.binding.mergeBase)
    reasons.push(
      block(
        'merge-base-changed',
        `the merge base is now ${String(facts.mergeBase).slice(0, 12)}; the review covers ${r.binding.mergeBase.slice(0, 12)}`
      )
    );
  if (facts.policyDigest !== r.binding.policyDigest)
    reasons.push(block('policy-changed', 'the trusted policy changed since the review started'));
  // The policy and merge base come from a local ref. If it is not where the
  // host says the target is, they may be stale or doctored.
  if (
    facts.target?.commit &&
    facts.localTarget?.commit &&
    facts.target.commit !== facts.localTarget.commit
  ) {
    reasons.push(
      block(
        'target-not-fetched',
        `the local ${facts.localTarget.ref} is at ${facts.localTarget.commit.slice(0, 12)}, but the host's ${facts.target.ref} is at ${facts.target.commit.slice(0, 12)}; fetch it, then start the review again`
      )
    );
  }

  const policy = r.policy.resolved;
  // A round stores the policy as resolved when it started. Rounds from older
  // builds lack newer merge settings; fill them with the safe defaults.
  const stored: Partial<MergeSettings> | undefined = policy.actions?.merge;
  const merge: MergeSettings = {
    enabled: false,
    disqualifying: ['blocker', 'should-fix'],
    rules: [],
    ...stored,
  };
  const disqualifying: readonly string[] = merge.disqualifying;
  if (!merge.enabled)
    reasons.push(
      block(
        'merge-disabled',
        'the policy does not enable merge eligibility (actions.merge.enabled)'
      )
    );

  const open = state.escalations.filter((x) => x.round === r.round && x.status === 'open');
  if (r.status !== 'reported')
    reasons.push(block('review-incomplete', `the review is ${r.status}, not reported`));
  for (const x of open)
    reasons.push(
      escalate('escalation-open', `${x.id} is open: ${x.message}`, { escalation: x.id })
    );
  // A rejected dispute about a finding means the finding is not a problem;
  // it does not block. Any other rejected escalation does.
  for (const x of state.escalations) {
    if (x.round !== r.round || x.status !== 'rejected' || x.finding) continue;
    // A rejected escalation has its resolution.
    const resolution = x.resolution as Resolution;
    reasons.push(
      block(
        'escalation-rejected',
        `${x.id} was rejected by ${resolution.actor}: ${resolution.reason}`,
        { escalation: x.id }
      )
    );
  }

  if (r.report) {
    if (!r.report.coverage.complete)
      reasons.push(
        block(
          'coverage-gaps',
          `the panel ran with gaps: ${r.report.coverage.gaps.map((g) => g.slot).join(', ')}`
        )
      );
    const byId = new Map(state.findings.map((f) => [f.id, f]));
    const approvedEscalations = new Set(
      state.escalations
        .filter((x) => x.round === r.round && x.finding && x.status === 'approved')
        .map((x) => x.finding)
    );
    for (const id of [
      ...r.report.reported,
      ...r.report.escalated.filter((x) => approvedEscalations.has(x)),
    ]) {
      // A report names findings its review holds.
      const f = byId.get(id) as Finding;
      const sev = f.decisions['finding-severity']?.at(-1)?.label ?? null;
      if (f.disposition && CLEARED.has(f.disposition.as)) continue;
      // Findings are named by their report number, never their internal key.
      const n = f.number;
      if (f.decisions['finding-triage']?.at(-1)?.label === 'needs-judgment' && !f.disposition) {
        reasons.push(
          escalate('needs-judgment', `finding ${n} needs a person's call: ${f.title}`, {
            finding: n,
          })
        );
      } else if (sev === null || disqualifying.includes(sev)) {
        reasons.push(
          block(
            'disqualifying-finding',
            `finding ${n} (${sev ?? 'unrated'}) is unresolved${f.disposition ? ` (${f.disposition.as})` : ''}: ${f.title}`,
            { finding: n }
          )
        );
      }
    }
  }

  // Classification is evidence. Missing, uncertain or sensitive goes to a person.
  const c = r.classification;
  if (c) {
    if (c.probability < policy.thresholds.classify)
      reasons.push(
        escalate(
          'uncertain-classification',
          `classified ${c.category} with probability ${c.probability}, below ${policy.thresholds.classify}`
        )
      );
    if (policy.escalation.categories.includes(c.category))
      reasons.push(
        escalate(
          'escalation-category',
          `the change is classified ${c.category}, which goes to a person`
        )
      );
  } else {
    reasons.push(escalate('unclassified', 'the change has not been classified'));
  }

  // Required checks for the exact head, and branch protection.
  const runs = (facts.checks?.runs ?? []).filter((x) => x.headSha === facts.head);
  if (facts.checks?.required == null)
    reasons.push(
      block(
        'required-checks-unknown',
        'the required checks are unknown, so they cannot be shown to pass'
      )
    );
  else {
    for (const name of facts.checks.required) {
      const run = runs.findLast((x) => x.name === name);
      if (!run)
        reasons.push(
          block(
            'check-missing',
            `required check ${name} has not run on ${String(facts.head).slice(0, 12)}`
          )
        );
      else if (run.status !== 'completed' || run.conclusion !== 'success')
        reasons.push(
          block(
            'check-not-green',
            `required check ${name} is ${run.status}${run.conclusion ? `/${run.conclusion}` : ''}`
          )
        );
    }
  }
  for (const run of runs)
    if (isOneOf(['failure', 'timed_out', 'cancelled', 'action_required'], run.conclusion))
      reasons.push(block('check-failed', `check ${run.name} ended ${run.conclusion}`));
  if (!facts.branchProtection?.known)
    reasons.push(block('branch-protection-unknown', 'branch protection could not be read'));
  else if (facts.branchProtection.satisfied !== true)
    reasons.push(block('branch-protection', 'branch protection is not satisfied'));

  // A rule must match. Without one, the change merges by hand.
  // Without a classification no rule can match, but the right outcome is
  // to classify the change, so it escalates rather than blocks.
  if (c && merge.enabled) {
    const misses: RuleMiss[] = [];
    const hit = merge.rules.find((rule) => {
      const why = ruleReasons(rule, { facts, classification: c });
      if (why.length > 0) misses.push({ rule: rule.name, why });
      return why.length === 0;
    });
    if (hit) provenance.rule = hit.name;
    else
      reasons.push(
        block('no-rule-matches', 'no merge rule matches; merge by hand', { rules: misses })
      );
  }

  if (reasons.some((x) => x.effect === BLOCKED)) return done(BLOCKED);
  if (reasons.some((x) => x.effect === ESCALATE)) return done(ESCALATE);
  return done(ELIGIBLE);
}
