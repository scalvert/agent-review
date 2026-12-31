// Which code host a command talks to, and through which CLI. Three sources,
// later ones winning:
//
//   1. the origin remote's URL: github.com is GitHub, gitlab.com is GitLab;
//      any other address cannot be told apart
//   2. the user's configuration, ~/.config/ptal/config.json: "host" for
//      every repository, then "hosts" by owner/name for one
//   3. "host" in the repository's trusted policy
//
// kind decides the host. cli and url carry over from an earlier source only
// while kind stays the same. Before a command calls the host, the chosen
// CLI must be on the path and signed in; a command that never calls the
// host never checks.
//
// The CLI picks the adapter here, once per command. The core never sees it.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { githubAdapter } from '../adapters/github.ts';
import { gitlabAdapter } from '../adapters/gitlab.ts';
import type { HostAdapter, HostKind } from '../adapters/host.ts';
import { POLICY_FILE, type HostSettings } from '../core/policy/defaults.ts';
import type { PolicyProblem, PolicyWarning } from '../core/policy/load.ts';
import { trustedPolicy } from '../core/policy/trust.ts';
import { validateHostSettings } from '../core/policy/validate.ts';
import type { GitReader } from '../core/git.ts';

export const HOST_UNKNOWN = 'host/unknown';
export const HOST_CONFIG = 'host/invalid-config';
export const HOST_CLI_MISSING = 'host/cli-missing';
export const HOST_SIGNED_OUT = 'host/signed-out';
export const HOST_UNSUPPORTED = 'host/unsupported';

/**
 * A host that cannot be chosen or reached, with the reason and what to do.
 */
export class HostError extends Error {
  declare code: string;
  declare errors: PolicyProblem[];

  /**
   * @param code Why, as one of the host codes.
   * @param message What is wrong and what to do, for a person.
   * @param errors Each problem with a configuration, with its path.
   */
  constructor(code: string, message: string, errors: PolicyProblem[] = []) {
    super(
      errors.length > 0
        ? `${message}\n${errors.map((problem) => `  ${problem.path}: ${problem.message}`).join('\n')}`
        : message
    );
    this.name = 'HostError';
    this.code = code;
    this.errors = errors;
  }
}

// The hosts a remote's address names for certain.
const KNOWN = new Map<string, HostKind>([
  ['github.com', 'github'],
  ['ssh.github.com', 'github'],
  ['gitlab.com', 'gitlab'],
  ['altssh.gitlab.com', 'gitlab'],
]);

const DEFAULT_CLI: Record<HostKind, string> = { github: 'gh', gitlab: 'glab' };
const DEFAULT_HOSTNAME: Record<HostKind, string> = { github: 'github.com', gitlab: 'gitlab.com' };
const HOST_NAME: Record<HostKind, string> = { github: 'GitHub', gitlab: 'GitLab' };

/**
 * The host name in a git remote's URL: https://host/..., ssh://user@host/...
 * or the scp form user@host:path.
 * @param url The remote's URL.
 * @returns The host name in lower case, or null for a local path.
 */
export function remoteHostname(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname) return parsed.hostname.toLowerCase();
  } catch {
    // Not a URL; it may be the scp form.
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/.exec(url);
  return scp?.[1] ? scp[1].toLowerCase() : null;
}

/**
 * The user's configuration file.
 * @param environment The environment variables.
 * @param home The home directory.
 * @returns ~/.config/ptal/config.json, or the same under $XDG_CONFIG_HOME.
 */
export function userConfigPath(
  environment: Record<string, string | undefined> = process.env,
  home: string = homedir()
): string {
  return path.join(
    environment.XDG_CONFIG_HOME || path.join(home, '.config'),
    'ptal',
    'config.json'
  );
}

/**
 * The host settings in the user's configuration: one for every repository,
 * and one per repository, by owner/name.
 */
export interface UserHostConfig {
  path: string;
  host: HostSettings | null;
  hosts: Record<string, HostSettings>;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Reads the host settings from the user's configuration. Other settings in
 * the file are left to the commands that read them.
 * @param file The configuration file.
 * @returns The settings, or null when there is no file.
 */
export function readUserHostConfig(file: string): UserHostConfig | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (isObject(error) && error.code === 'ENOENT') return null;
    throw new HostError(HOST_CONFIG, `${file}: cannot read (${String(error)})`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new HostError(HOST_CONFIG, `${file}: not valid JSON (${why})`);
  }
  if (!isObject(raw)) throw new HostError(HOST_CONFIG, `${file}: must be a JSON object`);
  const errors: PolicyProblem[] = [];
  if (raw.host !== undefined) errors.push(...validateHostSettings(raw.host, 'host'));
  if (raw.hosts !== undefined) {
    if (isObject(raw.hosts)) {
      for (const [repository, settings] of Object.entries(raw.hosts))
        errors.push(...validateHostSettings(settings, `hosts.${repository}`));
    } else errors.push({ path: 'hosts', message: 'must be an object keyed by owner/name' });
  }
  if (errors.length > 0) throw new HostError(HOST_CONFIG, `${file}: invalid host settings`, errors);
  return {
    path: file,
    // Validated above.
    host: (raw.host as HostSettings | undefined) ?? null,
    hosts: (raw.hosts as Record<string, HostSettings> | undefined) ?? {},
  };
}

/**
 * The host a command talks to, the CLI that reaches it, and the address of
 * a self-hosted instance (null for github.com or gitlab.com). source names
 * the setting that chose kind.
 */
export interface ResolvedHost {
  kind: HostKind;
  cli: string;
  url: string | null;
  source: string;
}

/**
 * The trusted policy's host setting, and where the policy was read from.
 */
export interface PolicyHost {
  host: HostSettings | null;
  source: string;
}

/**
 * Chooses the host from the remote, the user's configuration and the
 * trusted policy, later sources winning.
 * @param options The sources.
 * @param options.remote The origin remote's URL; null when there is none.
 * @param options.repo The repository as owner/name, for the user's per-repository setting.
 * @param options.user The user's host settings; null when there is no file.
 * @param options.userPath The user's configuration file, for messages.
 * @param options.policy The trusted policy's host setting; null when no policy was read.
 * @returns The chosen host.
 */
export function resolveHost({
  remote,
  repo: repository = null,
  user = null,
  userPath = '~/.config/ptal/config.json',
  policy = null,
}: {
  remote: string | null;
  repo?: string | null | undefined;
  user?: UserHostConfig | null | undefined;
  userPath?: string | undefined;
  policy?: PolicyHost | null | undefined;
}): ResolvedHost {
  const hostname = remote ? remoteHostname(remote) : null;
  let kind: HostKind | null = hostname ? (KNOWN.get(hostname) ?? null) : null;
  let cli: string | null = null;
  let url: string | null = null;
  let source = kind ? `the origin remote (${hostname})` : '';

  // Each later source, in order.
  const layers: [HostSettings | null | undefined, string][] = [];
  if (user) {
    layers.push([user.host, `host in ${user.path}`]);
    if (repository && Object.hasOwn(user.hosts, repository))
      layers.push([user.hosts[repository], `hosts.${repository} in ${user.path}`]);
  }
  if (policy) layers.push([policy.host, `host in ${policy.source}`]);
  for (const [settings, from] of layers) {
    if (!settings) continue;
    if (settings.kind !== kind) {
      cli = null;
      url = null;
    }
    kind = settings.kind;
    cli = settings.cli ?? cli;
    url = settings.url ?? url;
    source = from;
  }

  if (!kind) {
    // Only the host name is shown: a remote's URL can carry a token.
    const guess = hostname?.includes('github') ? 'github' : 'gitlab';
    const example = hostname
      ? `{ "host": { "kind": "${guess}", "url": "https://${hostname}" } }`
      : '{ "host": { "kind": "github" } }';
    const why = hostname
      ? `the origin remote is on ${hostname}, which is not github.com or gitlab.com`
      : remote
        ? 'the origin remote is a local path'
        : 'there is no origin remote';
    throw new HostError(
      HOST_UNKNOWN,
      `cannot tell the code host: ${why}. Set host.kind in ${POLICY_FILE} or in ${userPath}, such as ${example}`
    );
  }
  // A self-hosted remote's address is the instance's, unless a source says otherwise.
  if (!url && hostname && !KNOWN.has(hostname)) url = `https://${hostname}`;
  return { kind, cli: cli ?? DEFAULT_CLI[kind], url, source };
}

/**
 * The outcome of running a CLI to check it: whether it ran and succeeded,
 * and whether it was not found at all.
 */
export interface ProbeResult {
  ok: boolean;
  isMissing: boolean;
}

/**
 * Runs a command to check it, without a shell.
 */
export type Probe = (command: string, cliArguments: string[]) => ProbeResult;

/**
 * Runs a command and reports whether it exists and succeeded.
 * @param command The command.
 * @param cliArguments Its arguments.
 * @returns Whether it succeeded, and whether it was missing.
 */
export const spawnProbe: Probe = (command, cliArguments) => {
  const run = spawnSync(command, cliArguments, { stdio: 'ignore', timeout: 30_000 });
  const isMissing = isObject(run.error) && run.error.code === 'ENOENT';
  return { ok: !run.error && run.status === 0, isMissing };
};

/**
 * The host name a host's CLI signs in to.
 * @param host The chosen host.
 * @returns Its host name, such as github.com.
 */
function hostnameOf(host: ResolvedHost): string {
  return host.url ? new URL(host.url).hostname : DEFAULT_HOSTNAME[host.kind];
}

/**
 * The command that signs the host's CLI in.
 * @param host The chosen host.
 * @returns A command such as "gh auth login --hostname github.com".
 */
export function signInCommand(host: ResolvedHost): string {
  return `${host.cli} auth login --hostname ${hostnameOf(host)}`;
}

/**
 * Checks that the host's CLI is on the path and signed in.
 * @param host The chosen host.
 * @param probe Runs the CLI; the real one by default.
 */
export function checkHostCli(host: ResolvedHost, probe: Probe = spawnProbe): void {
  const name = HOST_NAME[host.kind];
  const hostname = hostnameOf(host);
  const version = probe(host.cli, ['--version']);
  if (version.isMissing || !version.ok)
    throw new HostError(
      HOST_CLI_MISSING,
      `${host.cli} is needed to reach ${name} and ${version.isMissing ? 'is not on the path' : 'did not run'}. Install it, then sign in with: ${signInCommand(host)}`
    );
  if (!probe(host.cli, ['auth', 'status', '--hostname', hostname]).ok)
    throw new HostError(
      HOST_SIGNED_OUT,
      `${host.cli} is not signed in to ${hostname}. Sign in with: ${signInCommand(host)}`
    );
}

/**
 * The adapter for a chosen host, after checking its CLI.
 * @param host The chosen host.
 * @param probe Runs the CLI to check it; the real one by default.
 * @returns The adapter.
 */
export function hostAdapterFor(host: ResolvedHost, probe: Probe = spawnProbe): HostAdapter {
  if (host.kind === 'gitlab') {
    checkHostCli(host, probe);
    // glab reaches a self-hosted instance it is signed in to by its host name.
    return gitlabAdapter({ cli: host.cli, hostname: host.url ? hostnameOf(host) : null });
  }
  if (host.url && hostnameOf(host) !== DEFAULT_HOSTNAME.github)
    throw new HostError(
      HOST_UNSUPPORTED,
      `GitHub at ${hostnameOf(host)}, chosen by ${host.source}, is not supported yet; only github.com is`
    );
  checkHostCli(host, probe);
  return githubAdapter({ cli: host.cli });
}

/**
 * A local repository, as far as choosing its host needs.
 */
export interface HostGit extends GitReader {
  remoteUrl(remote?: string): string | null;
}

/**
 * Chooses the host for a command run in a repository: from its origin
 * remote, the user's configuration and the trusted policy at the target.
 * @param options Where to look.
 * @param options.git The local repository.
 * @param options.targetRef The target branch, whose tip holds the trusted policy.
 * @param options.repo The repository as owner/name, if known.
 * @param options.environment The environment variables, for the configuration's path.
 * @param options.home The home directory.
 * @param options.warn Told of each warning about the legacy policy file.
 * @returns The chosen host.
 */
export function chooseHost({
  git,
  targetRef,
  repo: repository = null,
  environment = process.env,
  home = homedir(),
  warn,
}: {
  warn?: ((warning: PolicyWarning) => void) | undefined;
  git: HostGit;
  targetRef: string;
  repo?: string | null | undefined;
  environment?: Record<string, string | undefined> | undefined;
  home?: string | undefined;
}): ResolvedHost {
  const remote = git.remoteUrl('origin');
  const userPath = userConfigPath(environment, home);
  const user = readUserHostConfig(userPath);
  // No target to read, such as outside a repository, means no policy
  // layer. A policy that is there but invalid is refused, as everywhere.
  let hasTarget = true;
  try {
    git.resolveCommit(targetRef);
  } catch {
    hasTarget = false;
  }
  let policy: PolicyHost | null = null;
  if (hasTarget) {
    const t = trustedPolicy({ git, targetRef, head: targetRef, warn }).trusted;
    const at = t.source.commit ? ` at ${t.source.commit.slice(0, 12)}` : '';
    policy = { host: t.policy.host ?? null, source: `${t.source.path ?? POLICY_FILE}${at}` };
  }
  return resolveHost({ remote, repo: repository, user, userPath, policy });
}
