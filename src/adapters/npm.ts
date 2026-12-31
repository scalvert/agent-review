// npm dependency changes between two commits, from package-lock.json and
// package.json, never from a pull request's title.
//
// Fails closed. Returns null when either commit has no lockfile, or one
// without a "packages" map (lockfileVersion 1), so a rule that needs
// patch-only changes cannot pass on missing evidence. Every other change is
// reported, and anything that is not a plain version step is reported as
// "other" with what changed, so it can never count as a patch:
//
// - a lockfile entry whose version is unchanged but whose resolved,
//   integrity or any other field changed (a swapped tarball);
// - a version step that also changes the registry host, adds an install
//   script, or changes fields npm does not change for an update;
// - any package.json change outside the dependency sections, such as
//   scripts or overrides;
// - a dependency range whose operator changed (^1.2.3 to ~1.2.4) or that is
//   not a simple version.
import type { DependencyChange } from '../core/decide/eligibility.ts';
import { canonicalJson } from '../core/digest.ts';
import type { GitReader } from '../core/git.ts';

/**
 * A JSON object from package-lock.json or package.json, as it was read.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed lockfile and package.json JSON, whose fields are compared as found
type JsonObject = Record<string, any>;

const SECTIONS = new Set([
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]);
// Fields npm may change in a lockfile entry when the version moves.
const BUMP_FIELDS = new Set([
  'version',
  'resolved',
  'integrity',
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'engines',
  'funding',
  'license',
  'deprecated',
]);
const isObject = (v: unknown): v is JsonObject =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Reads a JSON file at a commit.
 * @param git The git adapter.
 * @param commit The commit to read it at.
 * @param path The file's path in the repository.
 * @returns The parsed JSON; null if the file is absent, undefined if it is not JSON.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed lockfile and package.json JSON, narrowed by the callers
function readJson(git: GitReader, commit: string, path: string): any {
  const bytes = git.readFile(commit, path);
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return;
  }
}

const changedFields = (
  a: JsonObject | null | undefined,
  b: JsonObject | null | undefined
): string[] =>
  [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter(
    (k) => canonicalJson(a?.[k] ?? null) !== canonicalJson(b?.[k] ?? null)
  );

const host = (url: string): string | null => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

// v2 lockfiles also carry a nested "dependencies" tree for npm 6; flatten it
// so its entries get the same checks.
/**
 * Flattens a v2 lockfile's nested "dependencies" tree.
 * @param tree The tree, or a subtree.
 * @param options The traversal prefix and accumulator.
 * @param options.prefix The path of the subtree, ending in a slash.
 * @param options.out Where to put the entries.
 * @returns The entries by path.
 */
function legacyEntries(
  tree: JsonObject | null | undefined,
  { prefix = '', out = {} }: { prefix?: string; out?: Record<string, JsonObject> } = {}
): Record<string, JsonObject> {
  if (!tree) return out;
  const entries = Object.entries(tree);
  for (const [name, entry] of entries) {
    const key = `${prefix}${name}`;
    out[key] = { version: entry.version, resolved: entry.resolved, integrity: entry.integrity };
    if (entry.dependencies) legacyEntries(entry.dependencies, { prefix: `${key}/`, out });
  }
  return out;
}

/**
 * Reports how the entries of two lockfiles differ.
 * @param a The entries before.
 * @param b The entries after.
 * @param source Where the entries came from, for the report.
 * @param changes Where to put the changes.
 */
function compareEntries(
  a: Record<string, JsonObject>,
  b: Record<string, JsonObject>,
  source: string,
  changes: DependencyChange[]
): void {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (key === '') continue;
    const name = key.replace(/^.*node_modules\//, '');
    const x = a[key];
    const y = b[key];
    const where = `${source} ${key}`;
    if (!x) {
      // The key came from a or b, so with no entry in a it is in b.
      const added = y as JsonObject;
      changes.push({ name, from: null, to: added.version ?? null, change: 'added', source: where });
      continue;
    }
    if (!y) {
      changes.push({ name, from: x.version ?? null, to: null, change: 'removed', source: where });
      continue;
    }
    const fields = changedFields(x, y);
    if (fields.length === 0) continue;
    if (x.version === y.version) {
      changes.push({
        name,
        from: x.version,
        to: y.version,
        change: 'other',
        detail: `${fields.join(', ')} changed without a version change`,
        source: where,
      });
      continue;
    }
    const odd = fields.filter((f) => !BUMP_FIELDS.has(f));
    const problems = [];
    if (odd.length > 0) problems.push(`${odd.join(', ')} changed`);
    if (x.resolved && y.resolved && host(x.resolved) !== host(y.resolved))
      problems.push(`the registry changed from ${host(x.resolved)} to ${host(y.resolved)}`);
    if (problems.length > 0)
      changes.push({
        name,
        from: x.version,
        to: y.version,
        change: 'other',
        detail: problems.join('; '),
        source: where,
      });
    else changes.push({ name, from: x.version, to: y.version, change: 'changed', source: where });
  }
}

// A simple range: an optional ^ or ~, then x.y.z.
const range = (r: unknown): { op: string; version: string } | null => {
  const m = /^([\^~]?)(\d+\.\d+\.\d+)$/.exec(String(r).trim());
  if (!m) return null;
  // Both groups always take part in a match.
  const [, op = '', version = ''] = m;
  return { op, version };
};

// A package.json without its dependency sections.
const nonDependencyFields = (p: JsonObject | null | undefined = {}): JsonObject =>
  Object.fromEntries(Object.entries(p ?? {}).filter(([k]) => !SECTIONS.has(k)));

/**
 * Reports how one dependency section of two package.json files differs.
 * @param x The section before.
 * @param y The section after.
 * @param where Where the section came from, for the report.
 * @param changes Where to put the changes.
 */
function compareSection(
  x: JsonObject,
  y: JsonObject,
  where: string,
  changes: DependencyChange[]
): void {
  const names = new Set([...Object.keys(x), ...Object.keys(y)]);
  for (const name of names) {
    if (x[name] === y[name]) continue;
    if (x[name] === undefined)
      changes.push({ name, from: null, to: y[name], change: 'added', source: where });
    else if (y[name] === undefined)
      changes.push({ name, from: x[name], to: null, change: 'removed', source: where });
    else {
      const a = range(x[name]);
      const b = range(y[name]);
      if (!a || !b)
        changes.push({
          name,
          from: x[name],
          to: y[name],
          change: 'other',
          detail: 'not a simple version range',
          source: where,
        });
      else if (a.op === b.op)
        changes.push({ name, from: a.version, to: b.version, change: 'changed', source: where });
      else
        changes.push({
          name,
          from: x[name],
          to: y[name],
          change: 'other',
          detail: `the range operator changed from "${a.op}" to "${b.op}"`,
          source: where,
        });
    }
  }
}

/**
 * Reports how two package.json files differ.
 * @param pa The package.json before.
 * @param pb The package.json after.
 * @param source Where they came from, for the report.
 * @param changes Where to put the changes.
 */
function comparePackageJson(
  pa: JsonObject | null | undefined,
  pb: JsonObject | null | undefined,
  source: string,
  changes: DependencyChange[]
): void {
  const other = changedFields(nonDependencyFields(pa), nonDependencyFields(pb));
  if (other.length > 0)
    changes.push({
      name: source,
      from: null,
      to: null,
      change: 'other',
      detail: `${other.join(', ')} changed`,
      source,
    });
  for (const section of SECTIONS)
    compareSection(pa?.[section] ?? {}, pb?.[section] ?? {}, `${source} ${section}`, changes);
}

// A lockfile without its package trees.
const topLevelFields = (l: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(l).filter(([k]) => k !== 'packages' && k !== 'dependencies'));

/**
 * The npm dependency changes between two commits.
 * @param git The git adapter.
 * @param base The commit before.
 * @param head The commit after.
 * @returns The changes, or null when either commit lacks a lockfile with a "packages" map.
 */
export function npmDependencyChanges(
  git: GitReader,
  base: string,
  head: string
): DependencyChange[] | null {
  const before = readJson(git, base, 'package-lock.json');
  const after = readJson(git, head, 'package-lock.json');
  if (!before || !after || !isObject(before.packages) || !isObject(after.packages)) return null;
  const changes: DependencyChange[] = [];
  const topFields = changedFields(topLevelFields(before), topLevelFields(after));
  if (topFields.length > 0)
    changes.push({
      name: 'package-lock.json',
      from: null,
      to: null,
      change: 'other',
      detail: `${topFields.join(', ')} changed`,
      source: 'package-lock.json',
    });
  compareEntries(before.packages, after.packages, 'package-lock.json', changes);
  if (before.dependencies || after.dependencies)
    compareEntries(
      legacyEntries(before.dependencies),
      legacyEntries(after.dependencies),
      'package-lock.json dependencies',
      changes
    );
  comparePackageJson(before.packages[''], after.packages[''], 'package-lock.json root', changes);
  comparePackageJson(
    readJson(git, base, 'package.json') ?? {},
    readJson(git, head, 'package.json') ?? {},
    'package.json',
    changes
  );
  return changes;
}
