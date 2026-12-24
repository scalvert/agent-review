// Path globs for policy: ** matches across folders, * and ? within one
// folder. Paths are repository-relative with forward slashes.

/**
 * A changed path and the glob it matched.
 */
export interface PathMatch {
  path: string;
  glob: string;
}

/**
 * Checks that a policy glob is usable.
 * @param glob The glob from the policy.
 * @returns What is wrong with it, or null when it is fine.
 */
export function checkGlob(glob: unknown): string | null {
  if (typeof glob !== 'string' || glob.length === 0) return 'must be a nonempty string';
  if (glob.startsWith('/')) return 'must be relative to the repository root, without a leading /';
  if (glob.includes('\\')) return 'must use forward slashes';
  if (/(^|\/)\.\.(\/|$)/.test(glob)) return 'must not contain ..';
  return null;
}

/**
 * Compiles a glob to a regular expression that matches a whole path.
 * @param glob A glob that checkGlob accepts.
 * @returns The compiled pattern.
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let index = 0; index < glob.length; index++) {
    // index is inside the string, so there is a character there.
    const c = glob[index] as string;
    if (c === '*' && glob[index + 1] === '*') {
      index += 1;
      if (glob[index + 1] === '/') {
        index += 1;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`);
  }
  return new RegExp(`^${re}$`);
}

/**
 * Every (path, glob) pair that matches, in path order.
 * @param paths Repository-relative paths.
 * @param globs The globs to match them against.
 * @returns The matching pairs.
 */
export function matchPaths(paths: readonly string[], globs: readonly string[]): PathMatch[] {
  const compiled = globs.map((g): [string, RegExp] => [g, globToRegExp(g)]);
  return paths.flatMap((p) =>
    compiled.filter(([, re]) => re.test(p)).map(([g]) => ({ path: p, glob: g }))
  );
}
