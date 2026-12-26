// Choosing the code host: the origin remote, then the user's configuration,
// then the trusted policy, later sources winning; and refusing, with what to
// do, when the host is unknown or its CLI is missing or signed out. No test
// runs a real host CLI: the probe is a fake that answers as gh or glab would.
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  HOST_CLI_MISSING,
  HOST_CONFIG,
  HOST_SIGNED_OUT,
  HOST_UNKNOWN,
  HOST_UNSUPPORTED,
  HostError,
  checkHostCli,
  chooseHost,
  hostAdapterFor,
  readUserHostConfig,
  remoteHostname,
  resolveHost,
  userConfigPath,
  type HostGit,
  type Probe,
  type ResolvedHost,
  type UserHostConfig,
} from '../src/cli/host.ts';
import { POLICY_INVALID } from '../src/index.ts';
import type { HostSettings, PolicyError } from '../src/index.ts';
import { gitRepo, stateRoot } from './helpers.ts';

const TIP = 'a'.repeat(40);
const USER_PATH = '/home/me/.config/ptal/config.json';

const user = (
  host: HostSettings | null,
  hosts: Record<string, HostSettings> = {}
): UserHostConfig => ({ path: USER_PATH, host, hosts });
const policy = (host: HostSettings | null) => ({ host, source: `agent-review.json at ${TIP}` });

const fails = (code: string, pattern?: RegExp) => (error: HostError) => {
  assert.ok(error instanceof HostError, String(error));
  assert.equal(error.code, code, error.message);
  if (pattern) assert.match(error.message, pattern);
  return true;
};

test('reads the host name from each form of remote URL', () => {
  assert.equal(remoteHostname('https://github.com/team/app.git'), 'github.com');
  assert.equal(remoteHostname('https://x-access-token:abc@GitHub.com/team/app'), 'github.com');
  assert.equal(remoteHostname('git@github.com:team/app.git'), 'github.com');
  assert.equal(remoteHostname('ssh://git@gitlab.com:22/team/app.git'), 'gitlab.com');
  assert.equal(remoteHostname('gitlab.example.com:team/app.git'), 'gitlab.example.com');
  assert.equal(remoteHostname('/srv/git/app.git'), null);
  assert.equal(remoteHostname('../app'), null);
});

test('the origin remote chooses the host when nothing else is set', () => {
  assert.deepEqual(resolveHost({ remote: 'git@github.com:team/app.git' }), {
    kind: 'github',
    cli: 'gh',
    url: null,
    source: 'the origin remote (github.com)',
  });
  assert.deepEqual(resolveHost({ remote: 'https://gitlab.com/group/sub/app.git' }), {
    kind: 'gitlab',
    cli: 'glab',
    url: null,
    source: 'the origin remote (gitlab.com)',
  });
});

test('the user configuration wins over the remote', () => {
  const chosen = resolveHost({
    remote: 'git@github.com:team/app.git',
    user: user({ kind: 'gitlab', cli: '/opt/bin/glab' }),
  });
  assert.equal(chosen.kind, 'gitlab');
  assert.equal(chosen.cli, '/opt/bin/glab');
  assert.equal(chosen.source, `host in ${USER_PATH}`);

  // The per-repository entry wins over the user's host for every repository.
  const perRepo = resolveHost({
    remote: 'git@github.com:team/app.git',
    repo: 'team/app',
    user: user({ kind: 'github' }, { 'team/app': { kind: 'gitlab' } }),
  });
  assert.equal(perRepo.kind, 'gitlab');
  assert.equal(perRepo.source, `hosts.team/app in ${USER_PATH}`);
  // Another repository's entry does not apply.
  const other = resolveHost({
    remote: 'git@github.com:team/app.git',
    repo: 'team/web',
    user: user(null, { 'team/app': { kind: 'gitlab' } }),
  });
  assert.equal(other.kind, 'github');
});

test('the trusted policy wins over the user and the remote', () => {
  // The scenario from the spec: the user says github, the policy says
  // gitlab through glab.
  const chosen = resolveHost({
    remote: 'git@github.com:team/app.git',
    repo: 'team/app',
    user: user(null, { 'team/app': { kind: 'github', cli: 'gh-work' } }),
    policy: policy({ kind: 'gitlab', cli: 'glab' }),
  });
  assert.deepEqual(chosen, {
    kind: 'gitlab',
    cli: 'glab',
    url: null,
    source: `host in agent-review.json at ${TIP}`,
  });
});

test('cli and url carry over from an earlier source only while kind stays the same', () => {
  // The policy names only kind; the user's cli and url for that kind stay.
  const same = resolveHost({
    remote: 'git@gitlab.example.com:team/app.git',
    user: user({ kind: 'gitlab', cli: 'glab-work', url: 'https://gitlab.example.com:8443' }),
    policy: policy({ kind: 'gitlab' }),
  });
  assert.equal(same.cli, 'glab-work');
  assert.equal(same.url, 'https://gitlab.example.com:8443');
  // A different kind drops them.
  const changed = resolveHost({
    remote: 'git@github.com:team/app.git',
    user: user({ kind: 'gitlab', cli: 'glab-work', url: 'https://gitlab.example.com' }),
    policy: policy({ kind: 'github' }),
  });
  assert.deepEqual([changed.kind, changed.cli, changed.url], ['github', 'gh', null]);
});

test('an unknown self-hosted remote refuses with the host field to set', () => {
  assert.throws(
    () => resolveHost({ remote: 'git@gitlab.example.com:team/app.git', userPath: USER_PATH }),
    fails(
      HOST_UNKNOWN,
      /origin remote is on gitlab\.example\.com, which is not github\.com or gitlab\.com\. Set host\.kind in agent-review\.json or in \/home\/me\/\.config\/ptal\/config\.json, such as \{ "host": \{ "kind": "gitlab", "url": "https:\/\/gitlab\.example\.com" \} \}/
    )
  );
  // A token in the remote's URL never reaches the message.
  assert.throws(
    () => resolveHost({ remote: 'https://oauth2:s3cret@git.example.com/team/app.git' }),
    (error: HostError) => {
      fails(HOST_UNKNOWN, /git\.example\.com/)(error);
      assert.doesNotMatch(error.message, /s3cret/);
      return true;
    }
  );
  assert.throws(() => resolveHost({ remote: null }), fails(HOST_UNKNOWN, /no origin remote/));
  assert.throws(
    () => resolveHost({ remote: '/srv/git/app.git' }),
    fails(HOST_UNKNOWN, /a local path/)
  );
});

test('a source that names the host settles a self-hosted remote, with its address', () => {
  const chosen = resolveHost({
    remote: 'git@gitlab.example.com:team/app.git',
    policy: policy({ kind: 'gitlab' }),
  });
  assert.deepEqual(chosen, {
    kind: 'gitlab',
    cli: 'glab',
    url: 'https://gitlab.example.com',
    source: `host in agent-review.json at ${TIP}`,
  });
});

// A probe that answers as an installed, signed-in CLI would, unless told
// otherwise. It records each call.
const probe = ({
  installed = true,
  signedIn = true,
}: { installed?: boolean; signedIn?: boolean } = {}) => {
  const calls: string[][] = [];
  const run: Probe = (command, cliArguments) => {
    calls.push([command, ...cliArguments]);
    if (!installed) return { ok: false, isMissing: true };
    if (cliArguments[0] === 'auth') return { ok: signedIn, isMissing: false };
    return { ok: true, isMissing: false };
  };
  return { run, calls };
};
const GITHUB: ResolvedHost = { kind: 'github', cli: 'gh', url: null, source: 'test' };
const GITLAB: ResolvedHost = {
  kind: 'gitlab',
  cli: 'glab',
  url: 'https://gitlab.example.com',
  source: 'test',
};

test('a missing CLI refuses with its name and the sign-in command', () => {
  assert.throws(
    () => checkHostCli(GITLAB, probe({ installed: false }).run),
    fails(
      HOST_CLI_MISSING,
      /^glab is needed to reach GitLab and is not on the path\. Install it, then sign in with: glab auth login --hostname gitlab\.example\.com$/
    )
  );
  assert.throws(
    () => checkHostCli(GITHUB, probe({ installed: false }).run),
    fails(HOST_CLI_MISSING, /^gh is needed .* gh auth login --hostname github\.com$/)
  );
});

test('a CLI that is not signed in refuses with the sign-in command', () => {
  const p = probe({ signedIn: false });
  assert.throws(
    () => checkHostCli(GITHUB, p.run),
    fails(
      HOST_SIGNED_OUT,
      /^gh is not signed in to github\.com\. Sign in with: gh auth login --hostname github\.com$/
    )
  );
  assert.deepEqual(p.calls, [
    ['gh', '--version'],
    ['gh', 'auth', 'status', '--hostname', 'github.com'],
  ]);
});

test('the adapter is built only once the CLI checks out, and with the chosen command', () => {
  const p = probe();
  const adapter = hostAdapterFor({ ...GITHUB, cli: 'gh-work' }, p.run);
  assert.equal(adapter.kind, 'github');
  assert.deepEqual(p.calls[0], ['gh-work', '--version']);
  assert.throws(
    () => hostAdapterFor(GITHUB, probe({ installed: false }).run),
    fails(HOST_CLI_MISSING)
  );
  // GitLab gets its adapter once glab checks out, for the instance it names.
  const lab = probe();
  assert.equal(hostAdapterFor({ ...GITLAB, cli: 'glab-work' }, lab.run).kind, 'gitlab');
  assert.deepEqual(lab.calls, [
    ['glab-work', '--version'],
    ['glab-work', 'auth', 'status', '--hostname', 'gitlab.example.com'],
  ]);
  assert.throws(
    () => hostAdapterFor(GITLAB, probe({ installed: false }).run),
    fails(HOST_CLI_MISSING, /glab/)
  );
  // GitHub Enterprise has no adapter yet, and says so before running anything.
  const none = probe();
  assert.throws(
    () => hostAdapterFor({ ...GITHUB, url: 'https://github.example.com' }, none.run),
    fails(HOST_UNSUPPORTED, /github\.example\.com/)
  );
  assert.deepEqual(none.calls, []);
});

const temporary = () => mkdtempSync(path.join(tmpdir(), 'host-'));

test('the user configuration lives under ~/.config/ptal, or $XDG_CONFIG_HOME', () => {
  assert.equal(userConfigPath({}, '/home/me'), USER_PATH);
  assert.equal(
    userConfigPath({ XDG_CONFIG_HOME: '/cfg' }, '/home/me'),
    path.join('/cfg', 'ptal', 'config.json')
  );
});

test('the user configuration is read strictly, and a missing file is no configuration', () => {
  const file = path.join(temporary(), 'config.json');
  assert.equal(readUserHostConfig(file), null);

  writeFileSync(
    file,
    JSON.stringify({
      host: { kind: 'github' },
      hosts: { 'team/app': { kind: 'gitlab' } },
      other: 1,
    })
  );
  assert.deepEqual(readUserHostConfig(file), {
    path: file,
    host: { kind: 'github' },
    hosts: { 'team/app': { kind: 'gitlab' } },
  });

  writeFileSync(file, '{');
  assert.throws(() => readUserHostConfig(file), fails(HOST_CONFIG, /not valid JSON/));
  writeFileSync(file, JSON.stringify({ hosts: { 'team/app': { kind: 'bitbucket' } } }));
  assert.throws(
    () => readUserHostConfig(file),
    (error: HostError) => {
      fails(HOST_CONFIG)(error);
      assert.deepEqual(
        error.errors.map((problem) => problem.path),
        ['hosts.team/app.kind']
      );
      return true;
    }
  );
});

// A repository in memory: an origin remote, and the policy at the target's tip.
const fakeGit = (remote: string | null, policyFile: string | null): HostGit => ({
  remoteUrl: () => remote,
  resolveCommit: (reference) => {
    if (reference !== 'origin/main') throw new Error(`git: ${reference} is not a commit`);
    return TIP;
  },
  readFile: (_commit, file) =>
    file === 'agent-review.json' && policyFile !== null ? Buffer.from(policyFile) : null,
});

/**
 * A home directory with a user configuration in it.
 * @param config The configuration file's contents, or null for none.
 * @returns The environment that points at it.
 */
function home(config: unknown) {
  const configHome = temporary();
  if (config !== null) {
    mkdirSync(path.join(configHome, 'ptal'));
    writeFileSync(path.join(configHome, 'ptal', 'config.json'), JSON.stringify(config));
  }
  return { XDG_CONFIG_HOME: configHome };
}

test('chooseHost reads the remote, the user configuration and the policy at the target', () => {
  const remote = 'git@github.com:team/app.git';
  const choose = (policyFile: string | null, config: unknown, targetReference = 'origin/main') =>
    chooseHost({
      git: fakeGit(remote, policyFile),
      targetRef: targetReference,
      repo: 'team/app',
      environment: home(config),
    });

  assert.equal(choose(null, null).source, 'the origin remote (github.com)');
  const fromUser = choose(null, { hosts: { 'team/app': { kind: 'gitlab' } } });
  assert.equal(fromUser.kind, 'gitlab');
  assert.match(fromUser.source, /^hosts\.team\/app in .*ptal\/config\.json$/);

  const fromPolicy = choose(
    JSON.stringify({ version: 1, host: { kind: 'github', cli: 'gh-work' } }),
    { host: { kind: 'gitlab' } }
  );
  assert.deepEqual(fromPolicy, {
    kind: 'github',
    cli: 'gh-work',
    url: null,
    source: `host in agent-review.json at ${TIP.slice(0, 12)}`,
  });

  // A policy without host leaves the choice to the earlier sources.
  assert.equal(choose(JSON.stringify({ version: 1 }), { host: { kind: 'gitlab' } }).kind, 'gitlab');
  // With no target to read, there is no policy layer.
  assert.equal(choose(null, null, 'origin/gone').kind, 'github');
  // An invalid policy at the target is refused, not skipped.
  assert.throws(
    () => choose(JSON.stringify({ version: 1, host: { kind: 'bitbucket' } }), null),
    (error: PolicyError) => error.code === POLICY_INVALID && /host\.kind/.test(error.message)
  );
});

const BIN = new URL('../dist/cli/main.js', import.meta.url).pathname;

test('eligibility check --pr refuses before calling a host it cannot choose or reach', () => {
  const repo = gitRepo();
  repo.git('remote', 'add', 'origin', 'git@gitlab.example.com:team/app.git');
  const eligibility = () => {
    // The user's own configuration must not change what this test sees.
    const environment: Record<string, string | undefined> = {
      ...process.env,
      XDG_CONFIG_HOME: temporary(),
    };
    delete environment.AGENT_REVIEW_ACTOR;
    const r = spawnSync(
      'node',
      [
        BIN,
        'eligibility',
        'check',
        '--repo',
        'team/app',
        '--key',
        '1',
        '--pr',
        '1',
        '--target',
        'main',
        '--json',
        '--state',
        stateRoot(),
        '--cwd',
        repo.dir,
      ],
      { encoding: 'utf8', env: environment }
    );
    return { status: r.status, error: JSON.parse(r.stderr).error };
  };

  const unknown = eligibility();
  assert.equal(unknown.status, 1);
  assert.equal(unknown.error.code, HOST_UNKNOWN);
  assert.match(unknown.error.message, /gitlab\.example\.com.*Set host\.kind in agent-review\.json/);

  // The trusted policy settles the host. Its CLI, named so that it cannot
  // be on the path, is checked before anything calls GitLab.
  repo.git('checkout', '-q', 'main');
  repo.write(
    'agent-review.json',
    JSON.stringify({ version: 1, host: { kind: 'gitlab', cli: 'glab-not-installed-for-test' } })
  );
  repo.commit('name the host');
  const gitlab = eligibility();
  assert.equal(gitlab.status, 1);
  assert.equal(gitlab.error.code, HOST_CLI_MISSING);
  assert.match(
    gitlab.error.message,
    /glab-not-installed-for-test is needed to reach GitLab .* glab-not-installed-for-test auth login --hostname gitlab\.example\.com$/
  );
});
