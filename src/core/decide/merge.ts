// The boundary between deciding a merge and doing one.
//
// prepareMerge takes an eligibility result and, at action time, computes it
// again from fresh facts. If the outcome is no longer eligible, or the head,
// merge base, policy, checks, approvals or matched rule differ from what was
// decided, it refuses: a decision is never used on inputs it did not see.
// Only then does it call an executor, which must merge exactly the head that
// was reviewed (for example with the host's expected-SHA parameter).
//
// The harness ships only a dry-run executor. Nothing in this repository
// performs a merge.
import { WorkflowError, REFUSED, type Reason } from '../workflow/errors.ts';
import {
  ELIGIBLE,
  type Eligibility,
  type EligibilityProvenance,
  isFetchedSource,
} from './eligibility.ts';

/**
 * The pull request an executor merges, and the exact head it must merge.
 */
export interface MergeTarget {
  repo: unknown;
  number: unknown;
  sha: string | null;
}

/**
 * What merges a change. prepareMerge only hands a change to one that says it
 * is a dry run.
 */
export interface MergeExecutor {
  name: string;
  dryRun?: boolean;
  merge: (target: MergeTarget) => unknown;
}

/**
 * What the dry-run executor returns: what it would have merged.
 */
export interface DryRunResult {
  merged: false;
  dryRun: true;
  wouldMerge: MergeTarget;
}

/**
 * What prepareMerge did: the executor's result, with the provenance of both decisions.
 */
export interface PreparedMerge {
  executor: string;
  simulated: boolean;
  decidedOn: EligibilityProvenance;
  recheckedOn: EligibilityProvenance;
  /**
   * What the executor returned; a DryRunResult from the dry-run executor.
   */
  result: unknown;
}

export const dryRunExecutor = Object.freeze({
  name: 'dry-run',
  dryRun: true,
  merge: ({ repo, number, sha }: MergeTarget): DryRunResult => ({
    merged: false,
    dryRun: true,
    wouldMerge: { repo, number, sha },
  }),
} satisfies MergeExecutor);

// The provenance a fresh check must share with the decision, by name.
const KEYS: [string, (provenance: EligibilityProvenance) => unknown][] = [
  ['head', (p) => p.observed.head],
  ['merge base', (p) => p.observed.mergeBase],
  ['policy', (p) => p.observed.policyDigest],
  ['checks', (p) => p.observed.checks],
  ['approvals', (p) => JSON.stringify(p.observed.approvals)],
  ['matched rule', (p) => p.rule],
  ['facts source', (p) => p.factsSource],
];

const why = (code: string, message: string, extra: Record<string, unknown> = {}): Reason => ({
  code,
  message,
  ...extra,
});

/**
 * Rechecks an eligibility decision and hands the change to an executor.
 * The executor is the caller's; prepareMerge checks it is a dry run.
 * @param input The decision, a function that decides again from fresh facts, the executor, and the pull request.
 * @param input.eligibility The decision.
 * @param input.recheck Decides again from fresh facts.
 * @param input.executor What merges the change; the dry-run executor by default.
 * @param input.repo The pull request's repository.
 * @param input.number The pull request's number.
 * @returns What the executor did, with the provenance of both decisions.
 */
export function prepareMerge({
  eligibility,
  recheck,
  executor = dryRunExecutor,
  repo,
  number,
}: {
  eligibility: Eligibility;
  recheck: () => Eligibility;
  executor?: MergeExecutor | null | undefined;
  repo?: unknown;
  number?: unknown;
}): PreparedMerge {
  if (eligibility.outcome !== ELIGIBLE) {
    throw new WorkflowError(REFUSED, 'the change is not eligible to merge', [
      why('not-eligible', `the decision was ${eligibility.outcome}`),
      ...eligibility.reasons,
    ]);
  }
  if (!executor?.dryRun) {
    throw new WorkflowError(REFUSED, 'no merge executor is available', [
      why('no-executor', 'this harness performs dry runs only'),
    ]);
  }
  const fresh = recheck();
  const changed = KEYS.filter(
    ([, get]) => get(fresh.provenance) !== get(eligibility.provenance)
  ).map(([name]) => name);
  if (fresh.outcome !== ELIGIBLE || changed.length > 0) {
    throw new WorkflowError(REFUSED, 'the eligibility decision is stale', [
      ...changed.map((name) =>
        why('stale-eligibility', `the ${name} changed after eligibility was decided`)
      ),
      ...(fresh.outcome === ELIGIBLE
        ? []
        : [why('no-longer-eligible', `a fresh check says ${fresh.outcome}`), ...fresh.reasons]),
    ]);
  }
  // Facts the harness did not fetch itself make this a simulation, and the
  // result says so.
  const isSimulated = !isFetchedSource(fresh.provenance.factsSource);
  return {
    executor: executor.name,
    simulated: isSimulated,
    decidedOn: eligibility.provenance,
    recheckedOn: fresh.provenance,
    result: executor.merge({ repo, number, sha: fresh.provenance.observed.head }),
  };
}
