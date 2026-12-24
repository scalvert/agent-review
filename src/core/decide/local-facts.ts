// Facts from the local repository for an eligibility check: the merge base
// between the target's tip and the head, and the trusted policy's digest
// now, with the same overrides the round started with. If the target's
// policy file changed, the digest changes, and the check blocks.
import { applyOverrides } from "../policy/overrides.ts";
import { trustedPolicy } from "../policy/trust.ts";
import type { ReviewGit } from "../workflow/review.ts";
import type { Round } from "../workflow/reducer.ts";

type Tree = Record<string, unknown>;

// Rounds from older builds may have no overrides.
function overridesOf(round: Round): Tree {
  const out: Tree = {};
  for (const { path, to } of round.policy.overrides ?? []) {
    const keys = path.split(".");
    const last = keys.pop() as string;
    keys.reduce((o, k) => (o[k] ??= {}) as Tree, out)[last] = to;
  }
  return out;
}

export function localFacts({ git, round, targetRef, head }: { git: ReviewGit; round: Round; targetRef: string; head: string }): {
  target: { ref: string; commit: string };
  head: string;
  mergeBase: string;
  policyDigest: string;
} {
  const tp = trustedPolicy({ git, targetRef, head });
  const resolved = applyOverrides(tp.trusted, overridesOf(round), { source: "round overrides" });
  return {
    target: tp.target,
    head: tp.head,
    mergeBase: git.mergeBase(tp.target.commit, tp.head),
    policyDigest: resolved.effectiveDigest,
  };
}
