// Facts from the local repository for an eligibility check: the merge base
// between the target's tip and the head, and the trusted policy's digest
// now, with the same overrides the round started with. If the target's
// policy file changed, the digest changes, and the check blocks.
import { applyOverrides } from '../policy/overrides.mjs';
import { trustedPolicy } from '../policy/trust.mjs';

/**
 * The overrides a round started with, as a nested policy object.
 * @param {any} round A review round.
 * @returns {Record<string, any>} The overrides, keyed like the policy.
 */
function overridesOf(round) {
  const out = {};
  const overrides = round.policy.overrides ?? [];
  for (const { path, to } of overrides) {
    const keys = path.split('.');
    const last = keys.pop();
    let parent = out;
    for (const k of keys) parent = parent[k] ??= {};
    parent[last] = to;
  }
  return out;
}

/**
 * Reads the eligibility facts that come from the local repository.
 * @param {{ git: any, round: any, targetRef: string, head: string }} input A git adapter, the round, the target ref and the head.
 * @returns {{ target: any, head: string, mergeBase: string, policyDigest: string }} The target, head, merge base and trusted policy digest.
 */
export function localFacts({ git, round, targetRef, head }) {
  const tp = trustedPolicy({ git, targetRef, head });
  const resolved = applyOverrides(tp.trusted, overridesOf(round), { source: 'round overrides' });
  return {
    target: tp.target,
    head: tp.head,
    mergeBase: git.mergeBase(tp.target.commit, tp.head),
    policyDigest: resolved.effectiveDigest,
  };
}
