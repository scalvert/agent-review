// The factory's login service: the LaunchAgent it installs, the passes it
// supervises, the versions it moves between and the sleep it holds off. A
// fake runner stands in for git, npm, launchctl and caffeinate, and every test
// uses a temporary home directory.
import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  defaultServiceRoot,
  findOnPath,
  installService,
  keepAwake,
  launchAgentPlist,
  OPEN_ALERTS_VARIABLE,
  repoName,
  servicePath,
  servicePaths,
  shouldUpdate,
  supervisePass,
  uninstallService,
  type CommandResult,
  type RunOptions,
} from '../.sandcastle/service.ts';
import {
  checksState,
  eventWaiter,
  waitForChecks,
  type ListenerProcess,
  type RollupEntry,
} from '../.sandcastle/checks.ts';
import {
  openAlertsFrom,
  reportPass,
  sendAlerts,
  type Alert,
  type StatusTracker,
} from '../.sandcastle/status.ts';

const home = () => mkdtempSync(path.join(tmpdir(), 'factory-home-'));
const ok = (stdout = ''): CommandResult => ({ status: 0, stdout, stderr: '' });
const failed = (stderr: string): CommandResult => ({ status: 1, stdout: '', stderr });

interface Call {
  command: string;
  commandArguments: string[];
  options: RunOptions | undefined;
}

/**
 * A runner that records each command and answers from a handler.
 * @param answer Returns the result for one command line, joined by spaces.
 * @returns The runner and the commands it ran.
 */
function recorder(answer: (line: string, options: RunOptions | undefined) => CommandResult) {
  const calls: Call[] = [];
  return {
    calls,
    lines: () => calls.map((call) => [call.command, ...call.commandArguments].join(' ')),
    runner: (command: string, commandArguments: string[], options?: RunOptions) => {
      calls.push({ command, commandArguments, options });
      return answer([command, ...commandArguments].join(' '), options);
    },
  };
}

const ORIGIN = 'https://example.com/owner/widget.git';
const REPOSITORY = 'widget';
const LABEL = 'dev.sandcastle.factory.widget';

/**
 * A temporary machine: a home, a checkout of the repository, and the default
 * place for the factory beside it.
 * @returns The directories, and the service's paths for that place.
 */
function machine() {
  const directory = home();
  const checkout = path.join(directory, 'work', REPOSITORY);
  mkdirSync(checkout, { recursive: true });
  const root = defaultServiceRoot(checkout, REPOSITORY);
  return { home: directory, checkout, root, paths: servicePaths(directory, REPOSITORY, root) };
}

/**
 * Answers the installer's commands the way a working machine does: `git
 * clone` makes the clone's directory, and `launchctl print` finds no service.
 * @param clone The clone's path.
 * @param overrides Returns an answer for a line it handles, or nothing to fall through.
 * @returns The answer function for {@link recorder}.
 */
function installAnswers(clone: string, overrides?: (line: string) => CommandResult | undefined) {
  return (line: string) => {
    const override = overrides?.(line);
    if (override) return override;
    if (line.startsWith('git clone')) {
      mkdirSync(path.join(clone, '.sandcastle'), { recursive: true });
      return ok();
    }
    if (line.startsWith('launchctl print')) return failed('not found');
    if (line.endsWith('git config user.email')) return ok('factory@example.com\n');
    if (line.endsWith('gh api user --jq .login')) return ok('owner\n');
    return ok();
  };
}

const install = (
  setup: ReturnType<typeof machine>,
  runner: ReturnType<typeof recorder>['runner'],
  searchPath = '/usr/bin'
) =>
  installService({
    home: setup.home,
    uid: 501,
    platform: 'darwin',
    runner,
    origin: ORIGIN,
    root: setup.root,
    searchPath,
    user: 'someone',
  });

test('the plist keeps the supervisor alive from the clone and logs to the factory log', () => {
  const paths = servicePaths('/Users/someone', REPOSITORY, '/Users/someone/work/widget-factory');
  const plist = launchAgentPlist(paths, '/opt/homebrew/bin:/usr/bin');
  assert.ok(plist.includes(`<key>Label</key>\n  <string>${LABEL}</string>`));
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(
    plist,
    /<key>WorkingDirectory<\/key>\s*<string>\/Users\/someone\/work\/widget-factory\/clone<\/string>/
  );
  assert.match(
    plist,
    /<array>\s*<string>\/usr\/bin\/env<\/string>\s*<string>npm<\/string>\s*<string>run<\/string>\s*<string>--silent<\/string>\s*<string>factory:service<\/string>\s*<\/array>/
  );
  assert.match(
    plist,
    /<key>StandardOutPath<\/key>\s*<string>\/Users\/someone\/Library\/Logs\/sandcastle-factory-widget.log<\/string>/
  );
  assert.match(
    plist,
    /<key>StandardErrorPath<\/key>\s*<string>\/Users\/someone\/Library\/Logs\/sandcastle-factory-widget.log<\/string>/
  );
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:\/usr\/bin<\/string>/);
});

test('the plist starts the service through mise exec in the clone when given mise', () => {
  const paths = servicePaths('/Users/someone', REPOSITORY, '/Users/someone/work/widget-factory');
  const plist = launchAgentPlist(paths, '/usr/bin', '/opt/homebrew/bin/mise');
  assert.match(
    plist,
    /<array>\s*<string>\/opt\/homebrew\/bin\/mise<\/string>\s*<string>exec<\/string>\s*<string>-C<\/string>\s*<string>\/Users\/someone\/work\/widget-factory\/clone<\/string>\s*<string>--<\/string>\s*<string>npm<\/string>/
  );
});

test('the service names come from the repository the origin points at', () => {
  assert.equal(repoName('https://github.com/scalvert/ptal.git'), 'ptal');
  assert.equal(repoName('git@github.com:scalvert/ptal.git'), 'ptal');
  assert.equal(repoName('https://github.com/scalvert/castlewatch/\n'), 'castlewatch');
  assert.equal(repoName('/srv/git/my.repo'), 'my.repo');
  assert.throws(() => repoName(''), /does not end in a repository name/);
  assert.throws(() => repoName('git@example.com:'), /does not end in a repository name/);
  const paths = servicePaths('/Users/someone', 'ptal', '/Users/someone/work/ptal-factory');
  assert.equal(paths.label, 'dev.sandcastle.factory.ptal');
  assert.equal(paths.clone, '/Users/someone/work/ptal-factory/clone');
  assert.equal(paths.good, '/Users/someone/work/ptal-factory/good');
  assert.equal(paths.log, '/Users/someone/Library/Logs/sandcastle-factory-ptal.log');
  assert.equal(
    paths.plist,
    '/Users/someone/Library/LaunchAgents/dev.sandcastle.factory.ptal.plist'
  );
});

test('the factory lives beside the checkout it was installed from by default', () => {
  assert.equal(
    defaultServiceRoot('/Users/someone/work/ptal', 'ptal'),
    '/Users/someone/work/ptal-factory'
  );
});

test('the plist escapes paths that hold XML characters', () => {
  const plist = launchAgentPlist(
    servicePaths('/Users/a&b', REPOSITORY, '/Users/a&b/w'),
    '/usr/bin'
  );
  assert.match(plist, /\/Users\/a&amp;b\//);
  assert.doesNotMatch(plist, /a&b/);
});

test("the service's PATH drops the installing checkout's node_modules/.bin", () => {
  assert.equal(
    servicePath('/work/repo/node_modules/.bin:/opt/homebrew/bin::/usr/bin'),
    '/opt/homebrew/bin:/usr/bin'
  );
});

test('a program is found on the first PATH directory that has it', () => {
  const directory = home();
  mkdirSync(path.join(directory, 'b'));
  writeFileSync(path.join(directory, 'b', 'mise'), '');
  assert.equal(
    findOnPath('mise', `${directory}/a:${directory}/b`),
    path.join(directory, 'b', 'mise')
  );
  assert.equal(findOnPath('gh', `${directory}/a:${directory}/b`), undefined);
});

test('install clones, checks git and gh as the service, then loads it', () => {
  const setup = machine();
  const { paths } = setup;
  const fake = recorder(installAnswers(paths.clone));
  const done = install(setup, fake.runner);
  assert.deepEqual(fake.lines(), [
    `git clone --quiet ${ORIGIN} ${paths.clone}`,
    '/usr/bin/env npm ci --silent',
    '/usr/bin/env git config user.email',
    '/usr/bin/env gh api user --jq .login',
    `/usr/bin/env gh repo view ${ORIGIN} --json name`,
    `launchctl print gui/501/${LABEL}`,
    `launchctl bootstrap gui/501 ${paths.plist}`,
  ]);
  // The checks run in the clone with only what launchd gives the service.
  assert.equal(fake.calls[2]?.options?.cwd, paths.clone);
  assert.deepEqual(fake.calls[2]?.options?.env, {
    HOME: setup.home,
    USER: 'someone',
    LOGNAME: 'someone',
    PATH: '/usr/bin',
  });
  assert.ok(
    done.includes(
      `The factory in ${paths.clone} commits as factory@example.com and uses GitHub as owner.`
    )
  );
  assert.match(readFileSync(paths.plist, 'utf8'), /<key>KeepAlive<\/key>/);
  assert.ok(existsSync(path.dirname(paths.log)));
});

test('install runs the checks and the service through mise when the repository uses it', () => {
  const setup = machine();
  const { paths } = setup;
  const bin = path.join(setup.home, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'mise'), '');
  const fake = recorder(
    installAnswers(paths.clone, (line) => {
      if (!line.startsWith('git clone')) return;
      mkdirSync(path.join(paths.clone, '.sandcastle'), { recursive: true });
      writeFileSync(path.join(paths.clone, 'mise.toml'), '[tools]\nnode = "22"\n');
      return ok();
    })
  );
  install(setup, fake.runner, `${bin}:/usr/bin`);
  const mise = `${bin}/mise exec -C ${paths.clone} --`;
  assert.deepEqual(fake.lines().slice(1, 5), [
    `${mise} npm ci --silent`,
    `${mise} git config user.email`,
    `${mise} gh api user --jq .login`,
    `${mise} gh repo view ${ORIGIN} --json name`,
  ]);
  assert.match(readFileSync(paths.plist, 'utf8'), /<string>exec<\/string>\s*<string>-C<\/string>/);
});

test('install refuses a repository that uses mise when mise is not on the PATH', () => {
  const setup = machine();
  const { paths } = setup;
  const fake = recorder(
    installAnswers(paths.clone, (line) => {
      if (!line.startsWith('git clone')) return;
      mkdirSync(path.join(paths.clone, '.sandcastle'), { recursive: true });
      writeFileSync(path.join(paths.clone, 'mise.toml'), '');
      return ok();
    })
  );
  assert.throws(
    () => install(setup, fake.runner, path.join(setup.home, 'empty')),
    /mise is not on the PATH/
  );
  assert.ok(!existsSync(paths.plist));
});

test('install stops before loading when gh cannot reach the repository as the service', () => {
  const setup = machine();
  const { paths } = setup;
  const fake = recorder(
    installAnswers(paths.clone, (line) =>
      line.endsWith('gh api user --jq .login')
        ? failed('To get started with GitHub CLI, please run:  gh auth login')
        : undefined
    )
  );
  assert.throws(
    () => install(setup, fake.runner),
    /Reading the GitHub account gh uses failed with status 1: To get started[\s\S]*only HOME, USER, LOGNAME and PATH set[\s\S]*--dir[\s\S]*was not loaded/
  );
  assert.ok(!existsSync(paths.plist));
  assert.ok(fake.lines().every((line) => !line.startsWith('launchctl bootstrap')));
});

test('install replaces a loaded service and keeps an existing clone of the same repository', () => {
  const setup = machine();
  const { paths } = setup;
  mkdirSync(path.join(paths.clone, '.sandcastle'), { recursive: true });
  const fake = recorder(
    installAnswers(paths.clone, (line) =>
      line.endsWith('remote get-url origin')
        ? ok(ORIGIN)
        : line.startsWith('launchctl print')
          ? ok()
          : undefined
    )
  );
  install(setup, fake.runner);
  assert.deepEqual(fake.lines().slice(0, 2), [
    `git -C ${paths.clone} remote get-url origin`,
    '/usr/bin/env npm ci --silent',
  ]);
  assert.deepEqual(fake.lines().slice(-3), [
    `launchctl print gui/501/${LABEL}`,
    `launchctl bootout gui/501/${LABEL}`,
    `launchctl bootstrap gui/501 ${paths.plist}`,
  ]);
});

test('install refuses a clone of another repository and says what to do', () => {
  const setup = machine();
  mkdirSync(setup.paths.clone, { recursive: true });
  const fake = recorder(() => ok('https://example.com/other.git'));
  assert.throws(
    () => install(setup, fake.runner),
    /is a clone of https:\/\/example.com\/other.git.*Move it aside/
  );
  assert.ok(!existsSync(setup.paths.plist));
});

test('install refuses to run off macOS', () => {
  const fake = recorder(() => ok());
  assert.throws(
    () =>
      installService({
        home: home(),
        uid: 1000,
        platform: 'linux',
        runner: fake.runner,
        origin: ORIGIN,
        root: '/r',
        searchPath: '/usr/bin',
        user: 'someone',
      }),
    /runs on macOS under launchd, and this is linux/
  );
  assert.deepEqual(fake.calls, []);
});

test('install reports a failed load with launchctl’s reason', () => {
  const setup = machine();
  const fake = recorder(
    installAnswers(setup.paths.clone, (line) =>
      line.startsWith('launchctl bootstrap')
        ? failed('Bootstrap failed: 5: Input/output error')
        : undefined
    )
  );
  assert.throws(
    () => install(setup, fake.runner),
    /Loading the factory service failed with status 1: Bootstrap failed/
  );
});

test('uninstall stops the service and removes the plist, keeping the clone and the log', () => {
  const setup = machine();
  const { paths } = setup;
  mkdirSync(path.dirname(paths.plist), { recursive: true });
  writeFileSync(paths.plist, 'plist');
  mkdirSync(paths.clone, { recursive: true });
  const fake = recorder(() => ok());
  uninstallService({
    home: setup.home,
    uid: 501,
    platform: 'darwin',
    runner: fake.runner,
    origin: ORIGIN,
    root: setup.root,
  });
  assert.deepEqual(fake.lines(), [
    `launchctl print gui/501/${LABEL}`,
    `launchctl bootout gui/501/${LABEL}`,
  ]);
  assert.ok(!existsSync(paths.plist));
  assert.ok(existsSync(paths.clone));
});

test('uninstall fails with a reason when the service is not installed', () => {
  const fake = recorder(() => failed('not found'));
  assert.throws(
    () =>
      uninstallService({
        home: home(),
        uid: 501,
        platform: 'darwin',
        runner: fake.runner,
        origin: ORIGIN,
        root: '/r',
      }),
    /The factory service is not installed/
  );
});

test('the service moves only to a main that changed .sandcastle/ and has not failed before', () => {
  assert.equal(shouldUpdate('a', 'b', ['.sandcastle/factory.ts'], undefined), true);
  assert.equal(shouldUpdate('a', 'b', ['src/index.ts'], undefined), false);
  assert.equal(shouldUpdate('a', 'a', [], undefined), false);
  assert.equal(shouldUpdate('a', 'b', ['.sandcastle/factory.ts'], []), false);
  assert.equal(shouldUpdate('a', 'c', ['.sandcastle/factory.ts'], ['src/index.ts']), false);
  assert.equal(
    shouldUpdate('a', 'c', ['.sandcastle/factory.ts'], ['.sandcastle/factory.ts']),
    true
  );
});

// The starting state of a fake clone: the commit checked out, the tip of
// main, the files that differ between two commits keyed `from..to`, and the
// factory's exit status at each commit (0 when not listed), and main's
// history, oldest first, for which commit descends from which, and the
// commits Git does not have.
interface CloneSetup {
  head: string;
  main: string;
  changed: Record<string, string[]>;
  factoryStatus: Record<string, number>;
  history?: string[];
  missing?: string[];
}

/**
 * A clone whose HEAD and main the fake git moves, and whose factory exits
 * with the status each commit's version gives.
 * @param options The commits and how each version's factory exits.
 * @returns The runner, the clone's state and the commands it ran.
 */
function fakeClone(options: CloneSetup) {
  const state = { head: options.head, main: options.main, passes: [] as string[] };
  const fake = recorder((line) => {
    if (line === 'git rev-parse HEAD') return ok(state.head);
    if (line === 'git rev-parse origin/main') return ok(state.main);
    if (line === 'npx tsx .sandcastle/factory.ts') {
      state.passes.push(state.head);
      return { status: options.factoryStatus[state.head] ?? 0, stdout: '', stderr: '' };
    }
    const checkout = /^git checkout --quiet --detach (\w+)$/.exec(line);
    if (checkout?.[1]) {
      state.head = checkout[1];
      return ok();
    }
    const ancestry = /^git merge-base --is-ancestor (\w+) (\w+)$/.exec(line);
    if (ancestry?.[1] && ancestry[2]) {
      if (options.missing?.includes(ancestry[1])) {
        return { status: 128, stdout: '', stderr: `fatal: Not a valid commit name ${ancestry[1]}` };
      }
      const history = options.history ?? [];
      const ancestor = history.indexOf(ancestry[1]);
      const descendant = history.indexOf(ancestry[2]);
      return ancestor !== -1 && ancestor <= descendant ? ok() : failed('');
    }
    const diff = /^git diff --name-only (\w+) (\w+)(?: --.*)?$/.exec(line);
    if (diff) {
      const files = options.changed[`${diff[1]}..${diff[2]}`] ?? [];
      const only = line.includes(' -- ') ? files.filter((file) => line.includes(file)) : files;
      return ok(only.join('\n'));
    }
    return ok();
  });
  return { state, ...fake };
}

/**
 * Supervisor options over a temporary home.
 * @param runner The fake runner.
 * @returns The options, and the alerts and log lines they collected.
 */
function supervisor(runner: ReturnType<typeof recorder>['runner']) {
  const directory = home();
  const paths = servicePaths(directory, REPOSITORY, path.join(directory, 'factory'));
  mkdirSync(paths.root, { recursive: true });
  const alerts: Alert[] = [];
  const logged: string[] = [];
  return {
    paths,
    alerts,
    logged,
    options: {
      paths,
      runner,
      alert: (raised: Alert) => {
        alerts.push(raised);
      },
      log: (message: string) => {
        logged.push(message);
      },
    },
  };
}

test('after a pass the service restarts on a main that changed .sandcastle/ and records the last good version', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'next5678',
    changed: { 'good1234..next5678': ['.sandcastle/factory.ts'] },
    factoryStatus: {},
  });
  const service = supervisor(clone.runner);
  assert.equal(supervisePass(service.options), 'continue');
  assert.equal(clone.state.head, 'next5678');
  assert.equal(readFileSync(service.paths.good, 'utf8').trim(), 'good1234');
  assert.equal(
    clone.calls.find((call) => call.command === 'npx')?.options?.cwd,
    service.paths.clone
  );

  assert.equal(supervisePass(service.options), 'continue');
  assert.deepEqual(clone.state.passes, ['good1234', 'next5678']);
  assert.deepEqual(service.alerts, []);
});

test('the service stays on its version when main changed only files outside .sandcastle/', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'next5678',
    changed: { 'good1234..next5678': ['src/index.ts'] },
    factoryStatus: {},
  });
  const service = supervisor(clone.runner);
  supervisePass(service.options);
  assert.equal(clone.state.head, 'good1234');
  assert.ok(!existsSync(service.paths.good));
});

test('a factory commit that throws at startup leads to a run on the last good version and an alert', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'broken99',
    changed: { 'good1234..broken99': ['.sandcastle/factory.ts'] },
    factoryStatus: { broken99: 1 },
    history: ['good1234', 'broken99'],
  });
  const service = supervisor(clone.runner);
  supervisePass(service.options);
  assert.equal(clone.state.head, 'broken99');

  supervisePass(service.options);
  assert.equal(clone.state.head, 'good1234');
  assert.equal(service.alerts.length, 1);
  assert.equal(service.alerts[0]?.key, 'failed-version-broken99');
  assert.match(
    service.alerts[0]?.message ?? '',
    /broken9 exited with status 1 during its first pass.*went back to good123/
  );

  supervisePass(service.options);
  assert.deepEqual(clone.state.passes, ['good1234', 'broken99', 'good1234']);
  assert.equal(
    clone.state.head,
    'good1234',
    'the service does not move back to the commit that failed'
  );
  assert.deepEqual(
    new Set(service.alerts.map((raised) => raised.key)),
    new Set(['failed-version-broken99'])
  );
});

test('the full pass after a rollback lists the open alert on the status issue without sending it', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'broken99',
    changed: { 'good1234..broken99': ['.sandcastle/factory.ts'] },
    factoryStatus: { broken99: 1 },
    history: ['good1234', 'broken99'],
  });
  const service = supervisor(clone.runner);
  supervisePass(service.options);
  supervisePass(service.options);
  assert.equal(clone.state.head, 'good1234');
  supervisePass(service.options);

  const passes = clone.calls.filter((call) => call.command === 'npx');
  assert.equal(
    passes[0]?.options?.env,
    undefined,
    'a pass with no open alert keeps the environment'
  );
  const fallbackPass = passes.at(-1)?.options?.env ?? {};
  assert.equal(fallbackPass.PATH, process.env.PATH);
  const alerts = openAlertsFrom(fallbackPass[OPEN_ALERTS_VARIABLE]);
  assert.deepEqual(
    alerts.map((open) => open.key),
    ['failed-version-broken99']
  );

  const bodies: string[] = [];
  const comments: string[] = [];
  reportPass(
    { finishedAt: new Date(), merged: [], split: [], waiting: [], needsHuman: [], alerts },
    {
      namedIssues: [],
      tracker: {
        find: () => ({ number: 3, pinned: true }),
        create: () => 3,
        edit: (_issue, body) => {
          bodies.push(body);
        },
        pin: () => {},
        alertKeys: () => [],
        comment: (_issue, body) => {
          comments.push(body);
        },
      },
      log: () => {},
    }
  );
  assert.match(
    bodies[0] ?? '',
    /### Open alerts\n\n- The factory at broken9 failed its first pass/
  );
  assert.deepEqual(comments, []);
});

test('an alert whose comment fails shows one notification per pass, not one from the supervisor and another from the factory', () => {
  const tracker: StatusTracker = {
    find: () => ({ number: 3, pinned: true }),
    create: () => 3,
    edit: () => {},
    pin: () => {},
    alertKeys: () => [],
    comment: () => {
      throw new Error('GitHub refused the comment.');
    },
  };
  const shown: Alert[] = [];
  const notify = (alert: Alert) => {
    shown.push(alert);
  };
  const clone = fakeClone({
    head: 'good1234',
    main: 'broken99',
    changed: { 'good1234..broken99': ['.sandcastle/factory.ts'] },
    factoryStatus: { broken99: 1 },
    history: ['good1234', 'broken99'],
  });
  // The factory's pass, as `factory.ts` ends it: it reads the open alerts the
  // supervisor handed it and reports them on the status issue.
  const runner = (command: string, commandArguments: string[], options?: RunOptions) => {
    const result = clone.runner(command, commandArguments, options);
    if (command === 'npx') {
      const alerts = openAlertsFrom(options?.env?.[OPEN_ALERTS_VARIABLE]);
      reportPass(
        { finishedAt: new Date(), merged: [], split: [], waiting: [], needsHuman: [], alerts },
        { namedIssues: [], tracker, log: () => {} }
      );
    }
    return result;
  };
  const service = supervisor(runner);
  const options = {
    ...service.options,
    alert: (raised: Alert) => {
      sendAlerts([raised], { tracker, notify, owner: 'owner', log: () => {} });
    },
  };
  supervisePass(options);
  supervisePass(options);
  assert.equal(clone.state.head, 'good1234');
  assert.equal(shown.length, 1, 'the pass that rolled back shows the alert once');

  supervisePass(options);
  supervisePass(options);
  assert.equal(shown.length, 3, 'each later pass shows it once more, until a comment records it');
});

test("a failed version that Git cannot find raises no alert, and the log carries Git's reason", () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'good1234',
    changed: {},
    factoryStatus: {},
    missing: ['gone0000'],
  });
  const service = supervisor(clone.runner);
  writeFileSync(service.paths.bad, 'gone0000\n');
  supervisePass(service.options);
  assert.deepEqual(service.alerts, []);
  assert.deepEqual(clone.state.passes, ['good1234']);
  assert.match(
    service.logged.join('\n'),
    /Could not tell whether gone000.*status 128: fatal: Not a valid commit name gone0000/
  );
});

test('the alert for a failed version is raised again on each pass until the service runs a version after it', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'broken99',
    changed: {
      'good1234..broken99': ['.sandcastle/factory.ts'],
      'good1234..fixed222': ['.sandcastle/factory.ts'],
      'broken99..fixed222': ['.sandcastle/factory.ts'],
    },
    factoryStatus: { broken99: 1 },
    history: ['good1234', 'broken99', 'fixed222'],
  });
  const service = supervisor(clone.runner);
  supervisePass(service.options);
  supervisePass(service.options);
  supervisePass(service.options);
  assert.deepEqual(
    service.alerts.map((raised) => raised.key),
    ['failed-version-broken99', 'failed-version-broken99'],
    'the pass after the rollback raises the same alert, so one that failed to send is retried'
  );

  clone.state.main = 'fixed222';
  supervisePass(service.options);
  assert.equal(clone.state.head, 'fixed222');
  const raisedBefore = service.alerts.length;
  supervisePass(service.options);
  assert.equal(service.alerts.length, raisedBefore);
});

test('after a rollback the service stays on the last good version until main changes .sandcastle/ again', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'broken99',
    changed: {
      'good1234..broken99': ['.sandcastle/factory.ts'],
      'good1234..later111': ['.sandcastle/factory.ts', 'src/index.ts'],
      'broken99..later111': ['src/index.ts'],
      'good1234..fixed222': ['.sandcastle/factory.ts', 'src/index.ts'],
      'broken99..fixed222': ['.sandcastle/factory.ts', 'src/index.ts'],
    },
    factoryStatus: { broken99: 1 },
  });
  const service = supervisor(clone.runner);
  supervisePass(service.options);
  supervisePass(service.options);
  assert.equal(clone.state.head, 'good1234');

  clone.state.main = 'later111';
  supervisePass(service.options);
  supervisePass(service.options);
  assert.equal(clone.state.head, 'good1234');

  clone.state.main = 'fixed222';
  supervisePass(service.options);
  assert.equal(clone.state.head, 'fixed222');
  supervisePass(service.options);
  assert.deepEqual(
    new Set(service.alerts.map((raised) => raised.key)),
    new Set(['failed-version-broken99'])
  );
});

test('a failed pass on a version that already finished one is retried, not rolled back', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'good1234',
    changed: {},
    factoryStatus: { good1234: 1 },
  });
  const service = supervisor(clone.runner);
  supervisePass(service.options);
  assert.equal(clone.state.head, 'good1234');
  assert.deepEqual(service.alerts, []);
  assert.match(service.logged.join('\n'), /exited with status 1\. The next pass retries/);
});

test('the supervisor asks to reload once a version that changed it finishes its first pass', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'next5678',
    changed: { 'good1234..next5678': ['.sandcastle/supervise.ts'] },
    factoryStatus: {},
  });
  const service = supervisor(clone.runner);
  assert.equal(supervisePass(service.options), 'continue');
  assert.equal(supervisePass(service.options), 'reload');
  assert.ok(!existsSync(service.paths.trial));
});

test('the service installs dependencies when the new version changed the lockfile', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'next5678',
    changed: { 'good1234..next5678': ['.sandcastle/main.ts', 'package-lock.json'] },
    factoryStatus: {},
  });
  const service = supervisor(clone.runner);
  supervisePass(service.options);
  assert.ok(clone.lines().includes('npm ci --silent'));
});

test('the service reinstalls the last good dependencies when it falls back from a version that changed the lockfile', () => {
  const clone = fakeClone({
    head: 'good1234',
    main: 'broken99',
    changed: { 'good1234..broken99': ['.sandcastle/factory.ts', 'package-lock.json'] },
    factoryStatus: { broken99: 1 },
  });
  const service = supervisor(clone.runner);
  supervisePass(service.options);
  const installsBefore = clone.lines().filter((line) => line === 'npm ci --silent').length;

  supervisePass(service.options);
  assert.equal(clone.state.head, 'good1234');
  const lines = clone.lines();
  assert.equal(lines.filter((line) => line === 'npm ci --silent').length, installsBefore + 1);
  assert.ok(
    lines.lastIndexOf('npm ci --silent') >
      lines.lastIndexOf('git checkout --quiet --detach good1234'),
    'the install runs after the checkout of the last good version'
  );
});

test('caffeinate holds the Mac awake for the factory process until released', () => {
  const started: string[] = [];
  let wasKilled = false;
  const release = keepAwake((command, commandArguments) => {
    started.push([command, ...commandArguments].join(' '));
    return {
      kill: () => {
        wasKilled = true;
      },
      on: () => {},
    };
  }, 4242);
  assert.deepEqual(started, ['caffeinate -i -w 4242']);
  assert.equal(wasKilled, false);
  release();
  assert.equal(wasKilled, true);
});

const run = (
  name: string,
  conclusion: string,
  completedAt = '2026-12-26T10:00:00Z'
): RollupEntry => ({
  name,
  status: 'COMPLETED',
  conclusion,
  completedAt,
});

test('checks are pending while any runs, failed when a finished one failed, and passed otherwise', () => {
  assert.equal(
    checksState([run('lint', 'SUCCESS'), { name: 'test', status: 'IN_PROGRESS' }]).state,
    'pending'
  );
  assert.equal(checksState([run('lint', 'SUCCESS'), run('test', 'FAILURE')]).state, 'failed');
  assert.equal(checksState([run('lint', 'SUCCESS'), run('docs', 'SKIPPED')]).state, 'passed');
  assert.equal(checksState([{ context: 'ci/legacy', state: 'PENDING' }]).state, 'pending');
  assert.equal(checksState([{ context: 'ci/legacy', state: 'ERROR' }]).state, 'failed');
  assert.equal(checksState([]).state, 'passed');
});

test('the wait ends as passed on the first read after the last check passes', async () => {
  const reads = [[{ name: 'test', status: 'IN_PROGRESS' }], [run('test', 'SUCCESS')]];
  let events = 0;
  const outcome = await waitForChecks({
    read: () => reads[Math.min(events, reads.length - 1)] ?? [],
    rerunFailed: () => assert.fail('nothing failed'),
    nextEvent: async () => {
      events++;
    },
  });
  assert.deepEqual(outcome, { passed: true, flakyChecks: [] });
  assert.equal(events, 1);
});

test('a repeated event with the same failure reruns the failed jobs only once', async () => {
  const first = [run('test', 'FAILURE', '2026-12-26T10:00:00Z')];
  const reads = [first, first, first, [run('test', 'SUCCESS', '2026-12-26T10:05:00Z')]];
  let events = 0;
  let reruns = 0;
  const outcome = await waitForChecks({
    read: () => reads[Math.min(events, reads.length - 1)] ?? [],
    rerunFailed: () => {
      reruns++;
    },
    nextEvent: async () => {
      events++;
    },
  });
  assert.deepEqual(outcome, { passed: true, flakyChecks: ['test'] });
  assert.equal(reruns, 1);
});

test('a failure after the rerun ends the wait as failed', async () => {
  const reads = [
    [run('test', 'FAILURE', '2026-12-26T10:00:00Z')],
    [{ name: 'test', status: 'IN_PROGRESS' }],
    [run('test', 'FAILURE', '2026-12-26T10:05:00Z')],
  ];
  let events = 0;
  let reruns = 0;
  const outcome = await waitForChecks({
    read: () => reads[Math.min(events, reads.length - 1)] ?? [],
    rerunFailed: () => {
      reruns++;
    },
    nextEvent: async () => {
      events++;
    },
  });
  assert.deepEqual(outcome, { passed: false, flakyChecks: [] });
  assert.equal(reruns, 1);
});

/**
 * A stand-in for a `gh event listen` process.
 * @returns The process, a function that makes it print an event and one that makes it exit.
 */
function fakeListener() {
  const exitHandlers: (() => void)[] = [];
  const dataHandlers: ((chunk: unknown) => void)[] = [];
  const exit = () => {
    for (const handler of exitHandlers) handler();
  };
  const listener: ListenerProcess = {
    stdout: {
      on: (_event, handler) => {
        dataHandlers.push(handler);
      },
    },
    on: (event, handler) => {
      if (event === 'exit') exitHandlers.push(handler);
    },
    kill: exit,
  };
  return {
    listener,
    exit,
    printEvent: () => {
      for (const handler of dataHandlers) handler('event\n');
    },
  };
}

/**
 * Follows a promise, so a test can check whether it has settled yet.
 * @param promise The promise to follow.
 * @returns A record whose `isSettled` turns true when the promise settles.
 */
function follow(promise: Promise<void>) {
  const record = { isSettled: false };
  void (async () => {
    await promise;
    record.isSettled = true;
  })();
  return record;
}

test('the event wait ends on the next pull request event', async () => {
  vi.useFakeTimers();
  try {
    const fake = fakeListener();
    const waiter = eventWaiter(() => fake.listener, 45_000);
    const next = waiter.next();
    const followed = follow(next);
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(followed.isSettled, false);
    fake.printEvent();
    await next;
    waiter.stop();
  } finally {
    vi.useRealTimers();
  }
});

test('without events the wait ends after the fallback interval, and an exited listener is started again', async () => {
  vi.useFakeTimers();
  try {
    let starts = 0;
    const fake = fakeListener();
    const waiter = eventWaiter(() => {
      starts++;
      return fake.listener;
    }, 45_000);
    const followed = follow(waiter.next());
    await vi.advanceTimersByTimeAsync(44_000);
    assert.equal(followed.isSettled, false);
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(followed.isSettled, true);

    fake.exit();
    const again = waiter.next();
    assert.equal(starts, 2);
    await vi.advanceTimersByTimeAsync(45_000);
    await again;
    waiter.stop();
  } finally {
    vi.useRealTimers();
  }
});
