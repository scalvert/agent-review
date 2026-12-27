/**
 * What the factory does with Dependabot's pull requests. A patch or minor
 * update that passes CI merges with no agent run. A major update, or one that
 * fails CI, goes to an agent that fixes the code on Dependabot's branch, and
 * then through review like any other pull request. These functions read only
 * what the factory hands them, so the tests can check them without GitHub.
 */

/** The login `gh` reports as the author of Dependabot's pull requests. */
export const DEPENDABOT_AUTHOR = "app/dependabot";

/**
 * How far an update moves a package. `unknown` covers versions the factory
 * cannot compare, such as a commit hash or a prerelease, and a pull request
 * whose packages it cannot read.
 */
export type UpdateKind = "patch" | "minor" | "major" | "unknown";

/** One package a Dependabot pull request moves to a new version. */
export interface PackageUpdate {
  name: string;
  from: string;
  to: string;
  kind: UpdateKind;
}

/** A Dependabot pull request's update, as its title and body describe it. */
export interface DependabotUpdate {
  /**
   * What Dependabot updates, such as `eslint-plugin-unicorn` or
   * `the dev-dependencies group`, with the directory when the title names one.
   * Undefined when the title is not one Dependabot writes.
   */
  subject: string | undefined;
  packages: PackageUpdate[];
  /** The largest kind among the packages, or `unknown` when there are none. */
  kind: UpdateKind;
}

const KIND_ORDER: UpdateKind[] = ["patch", "minor", "major", "unknown"];

// Package names and versions reach the agent's prompt, and the rest of a
// Dependabot body is release notes that anyone publishing the package wrote.
// Only text of these shapes passes through.
const PACKAGE_NAME = /^@?[\w.-]+(?:\/[\w.-]+)*$/;
const VERSION = /^v?[\w.+-]+$/;

/**
 * How far moving from one version to another goes. A change that the caret
 * range `^from` would not allow counts as major, so 0.20.0 to 0.21.0 is major,
 * because npm treats the first non-zero part as the breaking one.
 * @param from The version the pull request moves from, such as `1.2.3` or `v4`.
 * @param to The version it moves to.
 * @returns The kind of the update, or `unknown` when either version is not plain numbers.
 */
export function updateKind(from: string, to: string): UpdateKind {
  const parse = (version: string) => {
    const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(version);
    return match ? [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)] : undefined;
  };
  const before = parse(from);
  const after = parse(to);
  if (!before || !after) return "unknown";
  const breaking = before.findIndex((part) => part !== 0);
  const breakingPart = breaking === -1 ? 2 : breaking;
  const changed = before.findIndex((part, index) => part !== after[index]);
  if (changed === -1) return "patch";
  if (changed <= breakingPart) return "major";
  return changed === 1 ? "minor" : "patch";
}

/**
 * Reads the update from a Dependabot pull request: the subject from the title,
 * and the packages from the title for a single update or from the body's
 * ``Updates `name` from a to b`` lines for a group.
 * @param title The pull request's title, such as `build(deps-dev): bump eslint-plugin-unicorn from 73.0.0 to 81.0.0`.
 * @param body The pull request's body.
 * @returns The update. Its kind is `unknown` when the factory finds no packages.
 */
export function parseUpdate(title: string, body: string): DependabotUpdate {
  const packages: PackageUpdate[] = [];
  const add = (name: string, from: string, to: string) => {
    const cleanTo = to.replace(/\.$/, "");
    if (!PACKAGE_NAME.test(name) || !VERSION.test(from) || !VERSION.test(cleanTo)) return;
    if (packages.some((update) => update.name === name)) return;
    packages.push({ name, from, to: cleanTo, kind: updateKind(from, cleanTo) });
  };

  let subject: string | undefined;
  const single = /\bbump (\S+) from (\S+) to (\S+?)(?: in (\S+))?\s*$/i.exec(title);
  const group = /\bbump (the \S+ group)\b(?:.*?\bin (\/\S*))?/i.exec(title);
  if (single?.[1] && single[2] && single[3]) {
    subject = single[4] ? `${single[1]} in ${single[4]}` : single[1];
    add(single[1], single[2], single[3]);
  } else if (group?.[1]) {
    subject = group[2] ? `${group[1]} in ${group[2]}` : group[1];
  }
  for (const match of body.matchAll(/^Updates `([^`]+)` from (\S+) to (\S+?)\s*$/gm)) {
    if (match[1] && match[2] && match[3]) add(match[1], match[2], match[3]);
  }

  const kind = packages.length === 0 ? "unknown" : packages.map((update) => update.kind).reduce(largerKind);
  return { subject, packages, kind };
}

function largerKind(first: UpdateKind, second: UpdateKind): UpdateKind {
  return KIND_ORDER.indexOf(first) >= KIND_ORDER.indexOf(second) ? first : second;
}

/** The fields of a pull request that {@link newestPullRequests} reads. */
export interface DependabotPullRequestSummary {
  number: number;
  title: string;
  body: string;
  headRefName: string;
}

/**
 * Keeps the newest open pull request for each dependency. Dependabot usually
 * closes a pull request it replaces, but until it does, both are open, and
 * merging the older one would undo or conflict with the newer. Pull requests
 * whose title the factory cannot read are each kept on their own.
 * @param pullRequests Dependabot's open pull requests.
 * @returns The newest per dependency, oldest first, and the rest, which the factory leaves alone.
 */
export function newestPullRequests<T extends DependabotPullRequestSummary>(pullRequests: T[]): { current: T[]; superseded: T[] } {
  const newest = new Map<string, T>();
  for (const pullRequest of pullRequests) {
    const { subject } = parseUpdate(pullRequest.title, pullRequest.body);
    // The branch's second part is the ecosystem, such as `npm_and_yarn` or `github_actions`.
    const ecosystem = pullRequest.headRefName.split("/")[1] ?? "";
    const key = subject === undefined ? `branch ${pullRequest.headRefName}` : `${ecosystem} ${subject.toLowerCase()}`;
    const kept = newest.get(key);
    if (!kept || kept.number < pullRequest.number) newest.set(key, pullRequest);
  }
  const current = [...newest.values()].sort((first, second) => first.number - second.number);
  const superseded = pullRequests.filter((pullRequest) => !current.includes(pullRequest));
  return { current, superseded };
}

/** A checkout's `package.json` and `package-lock.json`, as text, either of which may be missing. */
export interface PackageFiles {
  manifest: string | undefined;
  lockfile: string | undefined;
}

/**
 * The packages a consumer of this package installs with it: the manifest's
 * dependencies, optional and peer dependencies, and every package in the
 * lockfile that npm does not mark as for development only.
 * @param files The checkout's package files.
 * @returns The packages' names.
 */
export function runtimePackages(files: PackageFiles): Set<string> {
  const names = new Set<string>();
  if (files.manifest) {
    const manifest = JSON.parse(files.manifest) as Record<string, Record<string, string> | undefined>;
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const name of Object.keys(manifest[field] ?? {})) names.add(name);
    }
  }
  if (files.lockfile) {
    const lockfile = JSON.parse(files.lockfile) as { packages?: Record<string, { dev?: boolean; devOptional?: boolean }> };
    for (const [path, entry] of Object.entries(lockfile.packages ?? {})) {
      if (path === "" || entry.dev || entry.devOptional) continue;
      const name = path.split("node_modules/").at(-1);
      if (name) names.add(name);
    }
  }
  return names;
}

/**
 * The runtime packages a branch adds over its base. AGENTS.md asks the owner
 * before adding a runtime dependency, so a pull request that adds one waits
 * for a person.
 * @param base The base branch's package files.
 * @param head The pull request branch's package files.
 * @returns The names the head installs at runtime and the base does not, sorted.
 */
export function addedRuntimeDependencies(base: PackageFiles, head: PackageFiles): string[] {
  const before = runtimePackages(base);
  return [...runtimePackages(head)].filter((name) => !before.has(name)).sort();
}

/**
 * Whether every commit on the branch is Dependabot's. A branch that someone
 * else, such as the factory's agent, has committed to goes through review
 * before it merges, even when the update is a minor one.
 * @param authorEmails The author email of each commit the branch has beyond its base.
 * @returns True when there is at least one commit and Dependabot wrote each one.
 */
export function onlyDependabotCommits(authorEmails: string[]): boolean {
  return authorEmails.length > 0 && authorEmails.every((email) => /\bdependabot\[bot\]@users\.noreply\.github\.com$/.test(email));
}

/**
 * Why the factory leaves a pull request that adds runtime dependencies for a person.
 * @param names The runtime packages it adds, from {@link addedRuntimeDependencies}.
 * @returns The reason, as a clause that follows "The factory stopped on this pull request:".
 */
export function runtimeDependencyReason(names: string[]): string {
  const list = names.map((name) => `\`${name}\``).join(", ");
  return `it adds the runtime ${names.length === 1 ? "dependency" : "dependencies"} ${list}, and AGENTS.md has the owner decide on each new runtime dependency.`;
}

/** What the factory does next with a Dependabot pull request. */
export type DependabotStep =
  | { action: "merge" }
  /** An agent fixes the branch, and the result goes through review. */
  | { action: "fix"; reason: string }
  | { action: "needs-human"; reason: string };

/**
 * Decides what the factory does with a Dependabot pull request once its checks
 * have finished.
 * @param state What the factory knows about the pull request.
 * @param state.update The update, from {@link parseUpdate}.
 * @param state.addedRuntimeDependencies The runtime packages the branch adds, from {@link addedRuntimeDependencies}.
 * @param state.checksPassed Whether CI passed on the branch's head.
 * @param state.onlyDependabotCommits Whether Dependabot wrote every commit on the branch.
 * @returns Merge it with no agent run, have an agent fix it, or leave it for a person.
 */
export function dependabotStep(state: {
  update: DependabotUpdate;
  addedRuntimeDependencies: string[];
  checksPassed: boolean;
  onlyDependabotCommits: boolean;
}): DependabotStep {
  if (state.addedRuntimeDependencies.length > 0) {
    return { action: "needs-human", reason: runtimeDependencyReason(state.addedRuntimeDependencies) };
  }
  if (!state.checksPassed) return { action: "fix", reason: "CI fails on it." };
  if (state.update.kind === "major") return { action: "fix", reason: "it is a major update." };
  if (state.update.kind === "unknown") {
    return { action: "fix", reason: "the factory could not tell from its title and body whether it is a patch, minor or major update." };
  }
  if (!state.onlyDependabotCommits) {
    return { action: "fix", reason: "someone other than Dependabot has committed to its branch, so it goes through review." };
  }
  return { action: "merge" };
}

/**
 * The task the factory gives the agent that fixes a Dependabot pull request,
 * and the reviewer that reviews the fix. It names the packages and versions
 * only, never Dependabot's body, because the body quotes release notes that
 * the packages' publishers wrote.
 * @param pullRequest The pull request's number.
 * @param update The update, from {@link parseUpdate}.
 * @returns The task as Markdown, ending with its "Done when" line.
 */
export function dependabotTask(pullRequest: number, update: DependabotUpdate): string {
  const packages =
    update.packages.length > 0
      ? update.packages.map((item) => `- \`${item.name}\` from ${item.from} to ${item.to} (${item.kind === "unknown" ? "an update the factory could not classify" : `a ${item.kind} update`})`).join("\n")
      : "- The factory could not read the packages from the pull request. Read them from the branch's diff against main.";
  return [
    `Dependabot opened pull request #${pullRequest} on this branch. It updates:`,
    "",
    packages,
    "",
    "The factory hands a Dependabot update to an agent when it is a major update or when CI fails on it. Make the repository's checks pass with the new versions, on this branch.",
    "",
    "- Fix the cause in the code. For example, fix the findings of a new lint rule, or move code off an API the new version changed or removed. Read the package's changelog or migration guide in `node_modules` to find what changed.",
    "- Never pin or roll back the old version, narrow a version range, or turn off or weaken a lint rule, a type check or a test to get past a failure. Keep version ranges, not exact pins.",
    "- Change no other dependency, and do not edit `.sandcastle/`. When the fix needs either, stop and say why.",
    "- When the update adds a runtime dependency, stop and say so, because AGENTS.md has the owner decide on those.",
    "- When the code needs no change for a major update, say what you checked, commit nothing, and signal completion.",
    "",
    "Done when: `npm test`, `npm run typecheck`, `npm run lint` and `npm run format:check` pass with the new versions, and `package.json` still asks for them.",
  ].join("\n");
}
