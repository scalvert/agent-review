// How one version change moves, by semver. Anything that is not a clean
// release-to-release step (a prerelease, a downgrade, a range, or a version
// that does not parse) is "other", which no rule treats as a patch.
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;

/**
 * How a version moved from one release to the next.
 */
export type VersionChange = 'patch' | 'minor' | 'major' | 'none' | 'other';

/**
 * Classifies a version change.
 * @param from The version before.
 * @param to The version after.
 * @returns How the version moved.
 */
export function versionChange(from: unknown = '', to: unknown = ''): VersionChange {
  const a = VERSION.exec(String(from ?? ''));
  const b = VERSION.exec(String(to ?? ''));
  if (!a || !b) return 'other';
  const [aM, am, ap] = [Number(a[1]), Number(a[2]), Number(a[3])];
  const [bM, bm, bp] = [Number(b[1]), Number(b[2]), Number(b[3])];
  if (bM === aM && bm === am && bp > ap) return 'patch';
  if (bM === aM && (bm > am || (bm === am && bp === ap))) return bm > am ? 'minor' : 'none';
  if (bM > aM) return 'major';
  return 'other';
}
