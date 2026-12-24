// The review depth for one run. The first choice that is set wins: the
// --depth flag, the policy's defaultDepth, the user's default, then the
// diff's suggestion. The policy's floors then apply: minDepth, and deep for
// any changed path that matches deepPaths. A floor raises the depth and says
// why; it never lowers it.
import { matchPaths } from "../glob.ts";
import { DEPTHS } from "./defaults.ts";
import type { Depth, Policy } from "./defaults.ts";
import { INVALID, PolicyError } from "./load.ts";
import { isOneOf } from "../one-of.ts";

const rank = (d: Depth) => DEPTHS.indexOf(d);

// A floor that raised the depth, and why.
export interface DepthRaise {
  rule: string;
  from: Depth;
  to: Depth;
  path?: string;
  glob?: string;
}

export interface DepthResolution {
  depth: Depth;
  chosen: Depth;
  source: string;
  raisedBy: DepthRaise[];
}

// The choices come from callers and are checked here, so they are any
// string until then.
export function resolveDepth(
  policy: Policy,
  { flag = null, user = null, suggested = "standard", changedPaths = [] }: { flag?: string | null | undefined; user?: string | null | undefined; suggested?: string | undefined; changedPaths?: string[] | undefined } = {},
): DepthResolution {
  const choices: [string, string | null][] = [["--depth", flag], ["user default", user], ["suggestion", suggested]];
  for (const [name, v] of choices) {
    if (v !== null && !isOneOf(DEPTHS, v)) throw new PolicyError(INVALID, `${name}: depth must be one of ${DEPTHS.join(", ")}, got ${JSON.stringify(v)}`);
  }
  // Every choice was checked above.
  const [chosen, source] = (
    flag ? [flag, "--depth"]
    : policy.review.defaultDepth ? [policy.review.defaultDepth, "policy review.defaultDepth"]
    : user ? [user, "user default"]
    : [suggested, "suggested from the diff"]) as [Depth, string];

  let depth = chosen;
  const raisedBy: DepthRaise[] = [];
  if (rank(policy.review.minDepth) > rank(depth)) {
    raisedBy.push({ rule: "review.minDepth", from: depth, to: policy.review.minDepth });
    depth = policy.review.minDepth;
  }
  const [hit] = matchPaths(changedPaths, policy.review.deepPaths);
  if (hit && depth !== "deep") {
    raisedBy.push({ rule: "review.deepPaths", from: depth, to: "deep", path: hit.path, glob: hit.glob });
    depth = "deep";
  }
  return { depth, chosen, source, raisedBy };
}
