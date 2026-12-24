// The review depth for one run. The first choice that is set wins: the
// --depth flag, the policy's defaultDepth, the user's default, then the
// diff's suggestion. The policy's floors then apply: minDepth, and deep for
// any changed path that matches deepPaths. A floor raises the depth and says
// why; it never lowers it.
import { matchPaths } from '../glob.mjs';
import { DEPTHS } from './defaults.mjs';
import { INVALID, PolicyError } from './load.mjs';

const rank = (d) => DEPTHS.indexOf(d);

/**
 * Chooses the depth for one run, then applies the policy's floors.
 * @param {any} policy The resolved policy.
 * @param {{ flag?: string | null | undefined, user?: string | null | undefined, suggested?: string | undefined, changedPaths?: string[] | undefined }} [options] The --depth flag, the user's default, the diff's suggestion and the changed paths.
 * @returns {{ depth: string, chosen: string, source: string, raisedBy: object[] }} The depth, the choice it started from and where that came from, and each floor that raised it.
 */
export function resolveDepth(
  policy,
  { flag = null, user = null, suggested = 'standard', changedPaths = [] } = {}
) {
  for (const [name, v] of /** @type {[string, string | null][]} */ ([
    ['--depth', flag],
    ['user default', user],
    ['suggestion', suggested],
  ])) {
    if (v !== null && !DEPTHS.includes(v))
      throw new PolicyError(
        INVALID,
        `${name}: depth must be one of ${DEPTHS.join(', ')}, got ${JSON.stringify(v)}`
      );
  }
  const [chosen, source] = flag
    ? [flag, '--depth']
    : policy.review.defaultDepth
      ? [policy.review.defaultDepth, 'policy review.defaultDepth']
      : user
        ? [user, 'user default']
        : [suggested, 'suggested from the diff'];

  let depth = chosen;
  const raisedBy = [];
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
