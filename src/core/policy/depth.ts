// The review depth for one run. The first choice that is set wins: the
// --depth flag, the policy's defaultDepth, the user's default, then the
// diff's suggestion. The policy's floors then apply: minDepth, and deep for
// any changed path that matches deepPaths. A floor raises the depth and says
// why; it never lowers it.
import { matchPaths } from '../glob.ts';
import { isOneOf } from '../one-of.ts';
import { DEPTHS, type Depth, type Policy } from './defaults.ts';
import { INVALID, PolicyError } from './load.ts';

/**
 * A policy floor that raised the depth.
 */
export interface DepthRaise {
  rule: string;
  from: Depth;
  to: Depth;
  path?: string;
  glob?: string;
}

/**
 * The depth for one run, the choice it started from and why, and each floor that raised it.
 */
export interface DepthChoice {
  depth: Depth;
  chosen: Depth;
  source: string;
  raisedBy: DepthRaise[];
}

/**
 * The choices resolveDepth weighs, besides the policy.
 */
export interface DepthOptions {
  flag?: string | null | undefined;
  user?: string | null | undefined;
  suggested?: string | undefined;
  changedPaths?: readonly string[] | undefined;
}

const rank = (d: Depth): number => DEPTHS.indexOf(d);

/**
 * Chooses the depth for one run, then applies the policy's floors.
 * @param policy The resolved policy.
 * @param options The --depth flag, the user's default, the diff's suggestion and the changed paths.
 * @param options.flag The --depth flag.
 * @param options.user The user's default.
 * @param options.suggested The diff's suggestion.
 * @param options.changedPaths The changed paths.
 * @returns The depth, the choice it started from and where that came from, and each floor that raised it.
 */
export function resolveDepth(
  policy: Policy,
  { flag = null, user = null, suggested = 'standard', changedPaths = [] }: DepthOptions = {}
): DepthChoice {
  const choices: [string, string | null][] = [
    ['--depth', flag],
    ['user default', user],
    ['suggestion', suggested],
  ];
  for (const [name, v] of choices) {
    if (v !== null && !isOneOf(DEPTHS, v))
      throw new PolicyError(
        INVALID,
        `${name}: depth must be one of ${DEPTHS.join(', ')}, got ${JSON.stringify(v)}`
      );
  }
  // Each choice that is set was checked above.
  const [chosen, source] = (
    flag
      ? [flag, '--depth']
      : policy.review.defaultDepth
        ? [policy.review.defaultDepth, 'policy review.defaultDepth']
        : user
          ? [user, 'user default']
          : [suggested, 'suggested from the diff']
  ) as [Depth, string];

  let depth = chosen;
  const raisedBy: DepthRaise[] = [];
  if (rank(policy.review.minDepth) > rank(depth)) {
    raisedBy.push({ rule: 'review.minDepth', from: depth, to: policy.review.minDepth });
    depth = policy.review.minDepth;
  }
  const [hit] = matchPaths(changedPaths, policy.review.deepPaths);
  if (depth !== 'deep' && hit) {
    raisedBy.push({
      rule: 'review.deepPaths',
      from: depth,
      to: 'deep',
      path: hit.path,
      glob: hit.glob,
    });
    depth = 'deep';
  }
  return { depth, chosen, source, raisedBy };
}
