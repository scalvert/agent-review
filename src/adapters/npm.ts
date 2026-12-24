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
import { canonicalJson } from "../core/digest.ts";
import type { DependencyChange } from "../core/decide/eligibility.ts";
import type { PolicyGit } from "../core/policy/trust.ts";

// package.json and package-lock.json as read from a commit. They are the
// repository's files, so any field may be missing or of another type; the
// comparison only reads them and reports what differs.
type Json = Record<string, unknown>;
interface Entry {
  version?: string | undefined;
  resolved?: string | undefined;
  integrity?: string | undefined;
  dependencies?: Record<string, Entry> | undefined;
  [field: string]: unknown;
}
interface Lockfile {
  packages?: Record<string, Entry>;
  dependencies?: Record<string, Entry>;
  [field: string]: unknown;
}
type PackageJson = Record<string, Record<string, string> | unknown>;

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
// Fields npm may change in a lockfile entry when the version moves.
const BUMP_FIELDS = new Set(["version", "resolved", "integrity", "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "engines", "funding", "license", "deprecated"]);
const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

// null when the file does not exist; undefined when it is not JSON.
function readJson<T>(git: PolicyGit, commit: string, path: string): T | null | undefined {
  const bytes = git.readFile(commit, path);
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

const changedFields = (a: Json | null | undefined, b: Json | null | undefined): string[] => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter((k) => canonicalJson(a?.[k] ?? null) !== canonicalJson(b?.[k] ?? null));

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

// v2 lockfiles also carry a nested "dependencies" tree for npm 6; flatten it
// so its entries get the same checks.
function legacyEntries(tree: Record<string, Entry> | undefined, prefix = "", out: Record<string, Entry> = {}): Record<string, Entry> {
  for (const [name, e] of Object.entries(tree ?? {})) {
    const key = `${prefix}${name}`;
    out[key] = { version: e.version, resolved: e.resolved, integrity: e.integrity };
    if (e.dependencies) legacyEntries(e.dependencies, `${key}/`, out);
  }
  return out;
}

function compareEntries(a: Record<string, Entry>, b: Record<string, Entry>, source: string, changes: DependencyChange[]): void {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (key === "") continue;
    const name = key.replace(/^.*node_modules\//, "");
    const x = a[key];
    const y = b[key];
    const where = `${source} ${key}`;
    if (!x) {
      // The key came from one side or the other, so y is there.
      changes.push({ name, from: null, to: (y as Entry).version ?? null, change: "added", source: where });
      continue;
    }
    if (!y) {
      changes.push({ name, from: x.version ?? null, to: null, change: "removed", source: where });
      continue;
    }
    const fields = changedFields(x, y);
    if (fields.length === 0) continue;
    if (x.version === y.version) {
      changes.push({ name, from: x.version, to: y.version, change: "other", detail: `${fields.join(", ")} changed without a version change`, source: where });
      continue;
    }
    const odd = fields.filter((f) => !BUMP_FIELDS.has(f));
    const problems: string[] = [];
    if (odd.length) problems.push(`${odd.join(", ")} changed`);
    if (x.resolved && y.resolved && host(x.resolved) !== host(y.resolved)) problems.push(`the registry changed from ${host(x.resolved)} to ${host(y.resolved)}`);
    if (problems.length) changes.push({ name, from: x.version, to: y.version, change: "other", detail: problems.join("; "), source: where });
    else changes.push({ name, from: x.version, to: y.version, change: "changed", source: where });
  }
}

// A simple range: an optional ^ or ~, then x.y.z.
const range = (r: string) => {
  const m = /^([\^~]?)(\d+\.\d+\.\d+)$/.exec(String(r).trim());
  return m ? { op: m[1] as string, version: m[2] as string } : null;
};

function comparePackageJson(pa: PackageJson | undefined, pb: PackageJson | undefined, source: string, changes: DependencyChange[]): void {
  const rest = (p: PackageJson | undefined) => Object.fromEntries(Object.entries(p ?? {}).filter(([k]) => !SECTIONS.includes(k)));
  const other = changedFields(rest(pa), rest(pb));
  if (other.length) changes.push({ name: source, from: null, to: null, change: "other", detail: `${other.join(", ")} changed`, source });
  for (const section of SECTIONS) {
    // A dependency section maps names to ranges.
    const x = (pa?.[section] ?? {}) as Record<string, string>;
    const y = (pb?.[section] ?? {}) as Record<string, string>;
    for (const name of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (x[name] === y[name]) continue;
      const where = `${source} ${section}`;
      const from = x[name];
      const to = y[name];
      if (from === undefined) changes.push({ name, from: null, to: to ?? null, change: "added", source: where });
      else if (to === undefined) changes.push({ name, from, to: null, change: "removed", source: where });
      else {
        const a = range(from);
        const b = range(to);
        if (!a || !b) changes.push({ name, from, to, change: "other", detail: "not a simple version range", source: where });
        else if (a.op !== b.op) changes.push({ name, from, to, change: "other", detail: `the range operator changed from "${a.op}" to "${b.op}"`, source: where });
        else changes.push({ name, from: a.version, to: b.version, change: "changed", source: where });
      }
    }
  }
}

export function npmDependencyChanges(git: PolicyGit, base: string, head: string): DependencyChange[] | null {
  const before = readJson<Lockfile>(git, base, "package-lock.json");
  const after = readJson<Lockfile>(git, head, "package-lock.json");
  if (!before || !after || !isObject(before.packages) || !isObject(after.packages)) return null;
  const changes: DependencyChange[] = [];
  const top = (l: Lockfile) => Object.fromEntries(Object.entries(l).filter(([k]) => k !== "packages" && k !== "dependencies"));
  const topFields = changedFields(top(before), top(after));
  if (topFields.length) changes.push({ name: "package-lock.json", from: null, to: null, change: "other", detail: `${topFields.join(", ")} changed`, source: "package-lock.json" });
  compareEntries(before.packages, after.packages, "package-lock.json", changes);
  if (before.dependencies || after.dependencies) compareEntries(legacyEntries(before.dependencies), legacyEntries(after.dependencies), "package-lock.json dependencies", changes);
  comparePackageJson(before.packages[""], after.packages[""], "package-lock.json root", changes);
  comparePackageJson(readJson<PackageJson>(git, base, "package.json") ?? {}, readJson<PackageJson>(git, head, "package.json") ?? {}, "package.json", changes);
  return changes;
}
