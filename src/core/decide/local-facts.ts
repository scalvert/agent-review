// Facts from the local repository for an eligibility check: the merge base
// between the target's tip and the head, and the trusted policy's digest
// now, with the same overrides the round started with. If the target's
// policy file changed, the digest changes, and the check blocks.
import type { GitAdapter } from '../git.ts';
import { applyOverrides } from '../policy/overrides.ts';
import type { PolicyWarning } from '../policy/load.ts';
import { trustedPolicy, type BranchTip } from '../policy/trust.ts';
import type { Round } from '../workflow/reducer.ts';

/**
 * The eligibility facts that come from the local repository.
 */
export interface LocalFacts {
  target: BranchTip;
  head: string;
  mergeBase: string;
  policyDigest: string;
}

/**
 * A nested settings object, built by dotted path.
 */
type Settings = Record<string, unknown>;

/**
 * The overrides a round started with, as a nested policy object.
 * @param round A review round.
 * @returns The overrides, keyed like the policy.
 */
function overridesOf(round: Pick<Round, 'policy'>): Settings {
  const out: Settings = {};
  const overrides = round.policy.overrides ?? [];
  for (const { path, to } of overrides) {
    const keys = path.split('.');
    // split always gives at least one key.
    const last = keys.pop() as string;
    let parent = out;
    for (const k of keys) parent = (parent[k] ??= {}) as Settings;
    parent[last] = to;
  }
  return out;
}

/**
 * Reads the eligibility facts that come from the local repository.
 * @param input A git adapter, the round, the target ref and the head.
 * @param input.git A git adapter.
 * @param input.round The round.
 * @param input.targetRef The target ref.
 * @param input.head The head.
 * @param input.warn Told of each warning about the legacy policy file.
 * @returns The target, head, merge base and trusted policy digest.
 */
export function localFacts({
  git,
  round,
  targetRef,
  head,
  warn,
}: {
  git: GitAdapter;
  round: Pick<Round, 'policy'>;
  targetRef: string;
  head: string;
  warn?: ((warning: PolicyWarning) => void) | undefined;
}): LocalFacts {
  const tp = trustedPolicy({ git, targetRef, head, warn });
  const resolved = applyOverrides(tp.trusted, overridesOf(round), { source: 'round overrides' });
  return {
    target: tp.target,
    head: tp.head,
    mergeBase: git.mergeBase(tp.target.commit, tp.head),
    policyDigest: resolved.effectiveDigest,
  };
}
