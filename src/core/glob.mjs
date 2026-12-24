// Path globs for policy: ** matches across folders, * and ? within one
// folder. Paths are repository-relative with forward slashes.

/**
 * Checks that a policy glob is usable.
 * @param {unknown} glob The glob from the policy.
 * @returns {string | null} What is wrong with it, or null when it is fine.
 */
export function checkGlob(glob) {
  if (typeof glob !== 'string' || glob.length === 0) return 'must be a nonempty string';
  if (glob.startsWith('/')) return 'must be relative to the repository root, without a leading /';
  if (glob.includes('\\')) return 'must use forward slashes';
  if (/(^|\/)\.\.(\/|$)/.test(glob)) return 'must not contain ..';
  return null;
}

/**
 * Compiles a glob to a regular expression that matches a whole path.
 * @param {string} glob A glob that checkGlob accepts.
 * @returns {RegExp} The compiled pattern.
 */
export function globToRegExp(glob) {
  let re = '';
  for (let index = 0; index < glob.length; index++) {
    const c = /** @type {string} */ (glob[index]);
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
 * @param {string[]} paths Repository-relative paths.
 * @param {string[]} globs The globs to match them against.
 * @returns {{ path: string, glob: string }[]} The matching pairs.
 */
export function matchPaths(paths, globs) {
  const compiled = globs.map((g) => /** @type {[string, RegExp]} */ ([g, globToRegExp(g)]));
  return paths.flatMap((p) =>
    compiled.filter(([, re]) => re.test(p)).map(([g]) => ({ path: p, glob: g }))
  );
}
