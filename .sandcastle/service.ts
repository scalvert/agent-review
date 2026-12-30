import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ALERTS_VARIABLE, type Alert } from "./status.ts";

/**
 * The factory as a macOS login service. `install.ts` and `supervise.ts` are
 * thin entry points over these functions, which take every command they run
 * from an injected runner, so the tests can check them without `launchctl`,
 * `caffeinate` or GitHub.
 */


/** The script the supervisor runs for each pass, relative to the clone. */
export const FACTORY_SCRIPT = ".sandcastle/factory.ts";

/**
 * Files whose change means the running supervisor is out of date. The
 * supervisor loads them once, so it exits after a good pass of a version that
 * changed them, and launchd starts it again on the new code.
 */
export const SUPERVISOR_FILES = [".sandcastle/supervise.ts", ".sandcastle/service.ts", ".sandcastle/status.ts"];

/** What a command printed and how it exited. */
export interface CommandResult {
  /** The exit status, or null when a signal ended the command. */
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Options for one command. */
export interface RunOptions {
  /** The directory to run the command in. */
  cwd?: string;
  /** Passes the command's output through to this process's output instead of capturing it. */
  inherit?: boolean;
  /** The command's whole environment, in place of this process's. */
  env?: Record<string, string>;
  /** Variables to add to the command's environment. */
  addedEnvironment?: Record<string, string>;
  /** Text to write to the command's standard input, when its output is captured. */
  input?: string;
}

/** Runs a command to completion. The real one wraps `spawnSync`; tests pass a fake. */
export type Runner = (command: string, commandArguments: string[], options?: RunOptions) => CommandResult;

/**
 * The runner the service uses outside tests.
 * @param command The program to run.
 * @param commandArguments Its arguments.
 * @param options The directory to run in, and whether to pass the output through.
 * @returns How the command exited and what it printed.
 */
export const commandRunner: Runner = (command, commandArguments, options = {}) => {
  const result = spawnSync(command, commandArguments, {
    encoding: "utf8",
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.addedEnvironment ? { env: { ...(options.env ?? process.env), ...options.addedEnvironment } } : {}),
    ...(options.input === undefined ? {} : { input: options.input }),
    stdio: options.inherit ? "inherit" : "pipe",
  });
  return {
    status: result.error ? 127 : result.status,
    stdout: result.stdout ?? "",
    stderr: result.error ? result.error.message : (result.stderr ?? ""),
  };
};

/**
 * The name of the repository a clone URL points at, such as `ptal` for
 * `https://github.com/scalvert/ptal.git` or `git@github.com:scalvert/ptal.git`.
 * Every name the service gives its files and its LaunchAgent comes from it, so
 * one Mac can run a factory for each repository that uses one.
 * @param origin The URL of the repository's `origin` remote.
 * @returns The repository's name.
 */
export function repoName(origin: string): string {
  const name = origin.trim().replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:]/).pop() ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(`Cannot name the factory service after ${JSON.stringify(origin)}: it does not end in a repository name.`);
  }
  return name;
}

/** Where the service keeps its clone, state, log and plist, and the label launchd knows it by. */
export interface ServicePaths {
  /** The LaunchAgent's label, also the plist's file name without `.plist`. */
  label: string;
  /** The directory that holds the clone and the version files, chosen at install. */
  root: string;
  /** The factory's own clone of the repository. */
  clone: string;
  /** Holds the last commit that finished a pass before an update. */
  good: string;
  /** Holds the commit that failed its first pass, so the service does not move to it again. */
  bad: string;
  /** Holds the commit to fall back to while a new version runs its first pass. */
  trial: string;
  /** The log launchd writes the service's output to. */
  log: string;
  /** The LaunchAgent's plist. */
  plist: string;
}

/**
 * Where the service keeps its clone unless the owner picks another place: next
 * to the checkout it was installed from. The clone then sits in the same
 * directory tree as that checkout, so whatever the owner's machine sets by
 * directory there, such as a git identity or a mise environment, applies to
 * the factory too.
 * @param checkout The top of the main checkout the installer ran from.
 * @param repository The repository's name, from `repoName`.
 * @returns The directory for the clone and the version files.
 */
export function defaultServiceRoot(checkout: string, repository: string): string {
  return path.join(path.dirname(checkout), `${repository}-factory`);
}

/**
 * The service's paths for one repository's factory.
 * @param home The user's home directory, for the log and the plist.
 * @param repository The repository's name, from `repoName`.
 * @param root The directory for the clone and the version files.
 * @returns The paths.
 */
export function servicePaths(home: string, repository: string, root: string): ServicePaths {
  const label = `dev.sandcastle.factory.${repository}`;
  return {
    label,
    root,
    clone: path.join(root, "clone"),
    good: path.join(root, "good"),
    bad: path.join(root, "bad"),
    trial: path.join(root, "trial"),
    log: path.join(home, "Library", "Logs", `sandcastle-factory-${repository}.log`),
    plist: path.join(home, "Library", "LaunchAgents", `${label}.plist`),
  };
}

const escapeXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * The LaunchAgent's plist. launchd starts the supervisor at login and, through
 * `KeepAlive`, again whenever it exits, with both output streams in one log.
 * @param paths The service's paths.
 * @param searchPath The `PATH` the service runs with. launchd's default finds neither npm nor gh.
 * @param mise The mise binary to start the service through, when the repository uses mise.
 * @returns The plist's XML.
 */
export function launchAgentPlist(paths: ServicePaths, searchPath: string, mise?: string): string {
  const string = (value: string) => `<string>${escapeXml(value)}</string>`;
  const program = [...launchPrefix(paths, mise), "npm", "run", "--silent", "factory:service"];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(paths.label)}
  <key>ProgramArguments</key>
  <array>
${program.map((argument) => `    ${string(argument)}`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  ${string(paths.clone)}
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${string(searchPath)}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  ${string(paths.log)}
  <key>StandardErrorPath</key>
  ${string(paths.log)}
</dict>
</plist>
`;
}

/**
 * The start of every command the service runs from its clone. When the
 * repository declares its tools in a `mise.toml`, the service runs through
 * `mise exec` in the clone, so it gets the repository's tools and whatever
 * environment mise files in the clone's parent directories set, as a shell
 * there would.
 * @param paths The service's paths.
 * @param mise The mise binary, or undefined when the repository does not use mise.
 * @returns The program and arguments that come before the command.
 */
export function launchPrefix(paths: ServicePaths, mise: string | undefined): string[] {
  return mise ? [mise, "exec", "-C", paths.clone, "--"] : ["/usr/bin/env"];
}

/**
 * Finds a program on a `PATH`.
 * @param name The program's name.
 * @param searchPath The `PATH` to search.
 * @returns The program's absolute path, or undefined when no directory has it.
 */
export function findOnPath(name: string, searchPath: string): string | undefined {
  return searchPath
    .split(":")
    .filter(Boolean)
    .map((directory) => path.join(directory, name))
    .find((candidate) => existsSync(candidate));
}

/**
 * The `PATH` to give the service: the installer's own, without the
 * `node_modules/.bin` directories npm adds for the checkout it ran from.
 * @param searchPath The installer's `PATH`.
 * @returns The `PATH` for the plist.
 */
export function servicePath(searchPath: string): string {
  return searchPath
    .split(":")
    .filter((entry) => entry && !entry.includes(`node_modules${path.sep}.bin`) && !entry.includes("node-gyp-bin"))
    .join(":");
}

/**
 * The output of a command that must succeed.
 * @param result How the command exited and what it printed.
 * @param action What the command was for, to name in the error.
 * @returns What it printed, trimmed.
 * @throws When the command exited with a status other than 0.
 */
export function must(result: CommandResult, action: string): string {
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`${action} failed with status ${result.status}${detail ? `: ${detail}` : "."}`);
  }
  return result.stdout.trim();
}

/** What install and uninstall need from the machine they run on. */
export interface InstallOptions {
  /** The user's home directory. */
  home: string;
  /** The user's numeric id, for launchd's `gui/<uid>` domain. */
  uid: number;
  /** The operating system, as `process.platform` names it. */
  platform: string;
  /** Runs `git`, `npm` and `launchctl`. */
  runner: Runner;
  /** The repository's URL. The factory's checkout is cloned from it, and every service name comes from it. */
  origin: string;
  /** The directory for the clone and the version files, usually {@link defaultServiceRoot}. */
  root: string;
}

/** The fields install needs beyond {@link InstallOptions}. */
export interface InstallServiceOptions extends InstallOptions {
  /** The installer's `PATH`. */
  searchPath: string;
  /** The top of the checkout the installer ran from, which holds the `.sandcastle/.env` to copy. */
  checkout: string;
  /** The installer's user name, which launchd also gives the service. */
  user: string;
}

function requireMacOs(platform: string) {
  if (platform !== "darwin") {
    throw new Error(`The factory service runs on macOS under launchd, and this is ${platform}. Run the factory with \`npm run factory -- --watch\` instead.`);
  }
}

const isLoaded = (options: InstallOptions, paths: ServicePaths) =>
  options.runner("launchctl", ["print", `gui/${options.uid}/${paths.label}`]).status === 0;

/**
 * Runs the checks that show whether the service can do its work, with the
 * environment launchd gives it and through the same launcher: which identity
 * git commits as, which account gh uses, and whether that account reaches the
 * repository. Each one that fails stops the install with what it printed.
 * @returns One line naming the identities the service will use.
 */
function checkService(options: InstallServiceOptions, paths: ServicePaths, run: (command: string[], action: string) => string): string {
  try {
    const email = run(["git", "config", "user.email"], "Reading the git identity the factory commits as");
    const login = run(["gh", "api", "user", "--jq", ".login"], "Reading the GitHub account gh uses");
    run(["gh", "repo", "view", options.origin, "--json", "name"], `Opening ${options.origin} as ${login} with gh`);
    return `The factory in ${paths.clone} commits as ${email} and uses GitHub as ${login}.`;
  } catch (error) {
    throw new Error(
      `${(error as Error).message}\nThe service runs in ${paths.clone} with only HOME, USER, LOGNAME and PATH set, as launchd starts it. Set up that directory so git and gh work there without a shell, or install somewhere that is set up with \`npm run factory:install -- --dir <directory>\`. The service was not loaded.`,
    );
  }
}

/**
 * Makes the factory's clone if it is missing, copies the checkout's
 * `.sandcastle/.env` into it, installs its dependencies, checks that git and
 * gh work the way the service will run them, then writes the LaunchAgent and
 * loads it, replacing a loaded copy.
 * @param options The machine and the repository to install from.
 * @returns What the installer did, one line per step.
 */
export function installService(options: InstallServiceOptions): string[] {
  requireMacOs(options.platform);
  const { runner } = options;
  const paths = servicePaths(options.home, repoName(options.origin), options.root);
  const done: string[] = [];

  if (existsSync(paths.clone)) {
    const cloneOrigin = must(runner("git", ["-C", paths.clone, "remote", "get-url", "origin"]), `Reading the origin of ${paths.clone}`);
    if (cloneOrigin !== options.origin) {
      throw new Error(`${paths.clone} is a clone of ${cloneOrigin}, not ${options.origin}. Move it aside, then run \`npm run factory:install\` again.`);
    }
    done.push(`Kept the factory's clone at ${paths.clone}.`);
  } else {
    mkdirSync(paths.root, { recursive: true });
    must(runner("git", ["clone", "--quiet", options.origin, paths.clone]), `Cloning ${options.origin}`);
    done.push(`Cloned ${options.origin} to ${paths.clone}.`);
  }

  const environmentFile = path.join(".sandcastle", ".env");
  if (existsSync(path.join(paths.clone, environmentFile))) {
    done.push(`Kept the clone's ${environmentFile}.`);
  } else if (existsSync(path.join(options.checkout, environmentFile))) {
    copyFileSync(path.join(options.checkout, environmentFile), path.join(paths.clone, environmentFile));
    chmodSync(path.join(paths.clone, environmentFile), 0o600);
    done.push(`Copied ${environmentFile} from ${options.checkout}.`);
  } else {
    throw new Error(`The factory's agents log in with ${environmentFile}, and neither ${paths.clone} nor ${options.checkout} has one. Create it in either, then run \`npm run factory:install\` again.`);
  }

  const searchPath = servicePath(options.searchPath);
  let mise: string | undefined;
  if (existsSync(path.join(paths.clone, "mise.toml"))) {
    mise = findOnPath("mise", searchPath);
    if (!mise) {
      throw new Error(`The repository declares its tools in mise.toml, so the service runs through mise, and mise is not on the PATH. Install mise, then run \`npm run factory:install\` again.`);
    }
  }
  // launchd gives the service only these, so the checks run with nothing else.
  const environment = { HOME: options.home, USER: options.user, LOGNAME: options.user, PATH: searchPath };
  const prefix = launchPrefix(paths, mise);
  const run = (command: string[], action: string) =>
    must(runner(prefix[0] ?? "", [...prefix.slice(1), ...command], { cwd: paths.clone, env: environment }), action);

  run(["npm", "ci", "--silent"], `Installing dependencies in ${paths.clone}`);
  done.push(checkService(options, paths, run));

  mkdirSync(path.dirname(paths.log), { recursive: true });
  mkdirSync(path.dirname(paths.plist), { recursive: true });
  writeFileSync(paths.plist, launchAgentPlist(paths, searchPath, mise));
  done.push(`Wrote ${paths.plist}.`);

  if (isLoaded(options, paths)) {
    must(runner("launchctl", ["bootout", `gui/${options.uid}/${paths.label}`]), "Stopping the running factory service");
  }
  must(runner("launchctl", ["bootstrap", `gui/${options.uid}`, paths.plist]), "Loading the factory service");
  done.push(`Loaded ${paths.label}. It logs to ${paths.log}.`);
  return done;
}

/**
 * Stops the service and removes its plist. The clone and the log stay, so the
 * service's history survives an uninstall.
 * @param options The machine to uninstall from.
 * @returns What the uninstaller did, one line per step.
 */
export function uninstallService(options: InstallOptions): string[] {
  requireMacOs(options.platform);
  const paths = servicePaths(options.home, repoName(options.origin), options.root);
  const loaded = isLoaded(options, paths);
  if (!loaded && !existsSync(paths.plist)) {
    throw new Error(`The factory service is not installed: launchd has no ${paths.label} and ${paths.plist} does not exist.`);
  }
  const done: string[] = [];
  if (loaded) {
    must(options.runner("launchctl", ["bootout", `gui/${options.uid}/${paths.label}`]), "Stopping the factory service");
    done.push(`Stopped ${paths.label}.`);
  }
  rmSync(paths.plist, { force: true });
  done.push(`Removed ${paths.plist}. The clone at ${paths.clone} and the log at ${paths.log} stay.`);
  return done;
}

/**
 * Whether the service moves to the latest main. It moves only when main
 * changed the factory's own files, because nothing else changes how the
 * factory runs. After a version fails its first pass, the service runs the
 * last good version, so every later commit on main still differs from it by
 * the failed `.sandcastle/` changes. The service therefore waits until main
 * changes `.sandcastle/` again since the failed commit.
 * @param current The commit the service runs.
 * @param latest The commit at the tip of main.
 * @param changedFiles The files that differ between the two.
 * @param changedSinceBad The files that differ between the commit that last
 *   failed its first pass and `latest`, or undefined when none failed.
 * @returns True when the service should restart on `latest`.
 */
export function shouldUpdate(
  current: string,
  latest: string,
  changedFiles: string[],
  changedSinceBad: string[] | undefined,
): boolean {
  if (latest === current) return false;
  const changesFactory = (files: string[]) => files.some((file) => file.startsWith(".sandcastle/"));
  if (changedSinceBad && !changesFactory(changedSinceBad)) return false;
  return changesFactory(changedFiles);
}

const changesDependencies = (files: string[]) => files.includes("package-lock.json") || files.includes("package.json");

const readCommit = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() || undefined : undefined);
const short = (commit: string) => commit.slice(0, 7);

/** What one pass of the supervisor needs. */
export interface SuperviseOptions {
  /** The service's paths. */
  paths: ServicePaths;
  /** Runs `git`, `npm` and the factory. */
  runner: Runner;
  /**
   * Sends the alerts open after a pass, through `sendAlerts` in `status.ts`
   * outside tests. It is called after every pass with every open alert, and
   * it skips one already sent, so an alert that failed to go out is retried.
   */
  alert: (alerts: Alert[]) => void;
  /** Writes a line to the service's log. */
  log: (message: string) => void;
}

/**
 * Runs one factory pass from the clone, then decides which version runs next.
 *
 * A version that fails its first pass, as a factory that throws at startup
 * does, cannot fix itself, so the service goes back to the last good version,
 * remembers the failed commit and alerts the owner. Otherwise, when main
 * changed `.sandcastle/`, the service records the commit it ran as the last
 * good version and checks out main for the next pass.
 *
 * After each pass it hands every open alert to `options.alert`, which skips
 * the ones already sent. The alert for a failed version stays open while the
 * service runs the version it fell back to, so a notification or comment that
 * failed goes out on a later pass.
 * @param options The paths, runner, alert and log.
 * @returns "reload" when the supervisor's own files changed and it should
 *   exit for launchd to start the new code, otherwise "continue".
 */
export function supervisePass(options: SuperviseOptions): "continue" | "reload" {
  const next = runPass(options);
  const head = must(options.runner("git", ["rev-parse", "HEAD"], { cwd: options.paths.clone }), "Reading the factory's commit");
  options.alert(openAlerts(options.paths, head));
  return next;
}

/**
 * The alerts the service's state holds open: one while the service runs the
 * last good version because a newer one failed its first pass, keyed by the
 * failed commit.
 */
function openAlerts(paths: ServicePaths, head: string): Alert[] {
  const bad = readCommit(paths.bad);
  const good = readCommit(paths.good);
  if (!bad || !good || head !== good || readCommit(paths.trial)) return [];
  return [
    {
      key: `factory-failed-first-pass:${bad}`,
      message: `The factory at ${short(bad)} failed its first pass. The service went back to ${short(good)}, the last good version, and stays there until main changes .sandcastle/ again.`,
    },
  ];
}

function runPass(options: SuperviseOptions): "continue" | "reload" {
  const { paths, runner, log } = options;
  const inClone = { cwd: paths.clone };
  const git = (gitArguments: string[], action: string) => must(runner("git", gitArguments, inClone), action);

  const current = git(["rev-parse", "HEAD"], "Reading the factory's commit");
  const fallback = readCommit(paths.trial);
  const status = runner("npx", ["tsx", FACTORY_SCRIPT], {
    ...inClone,
    inherit: true,
    addedEnvironment: { [ALERTS_VARIABLE]: JSON.stringify(openAlerts(paths, current)) },
  }).status;

  if (fallback) {
    if (status !== 0) {
      const failedChanges = git(["diff", "--name-only", fallback, current], "Comparing the failed version with the last good one").split("\n");
      git(["checkout", "--quiet", "--detach", fallback], `Checking out the last good version ${short(fallback)}`);
      if (changesDependencies(failedChanges)) {
        must(runner("npm", ["ci", "--silent"], inClone), "Reinstalling the last good version's dependencies");
      }
      writeFileSync(paths.bad, `${current}\n`);
      rmSync(paths.trial, { force: true });
      log(`The factory at ${short(current)} exited with status ${status} during its first pass, so the service went back to ${short(fallback)}.`);
      return "continue";
    }
    rmSync(paths.trial, { force: true });
    log(`The factory at ${short(current)} finished its first pass.`);
    const supervisorChanged = git(["diff", "--name-only", fallback, current, "--", ...SUPERVISOR_FILES], "Comparing the supervisor's files");
    if (supervisorChanged) return "reload";
  } else if (status !== 0) {
    log(`The factory pass exited with status ${status}. The next pass retries.`);
  }

  git(["fetch", "--quiet", "origin", "main"], "Fetching main");
  const latest = git(["rev-parse", "origin/main"], "Reading main's commit");
  const changed = git(["diff", "--name-only", current, latest], "Comparing the factory with main").split("\n").filter(Boolean);
  const bad = readCommit(paths.bad);
  const changedSinceBad = bad
    ? git(["diff", "--name-only", bad, latest], "Comparing main with the version that failed").split("\n").filter(Boolean)
    : undefined;
  if (!shouldUpdate(current, latest, changed, changedSinceBad)) return "continue";

  writeFileSync(paths.good, `${current}\n`);
  git(["checkout", "--quiet", "--detach", latest], `Checking out main at ${short(latest)}`);
  writeFileSync(paths.trial, `${current}\n`);
  if (changesDependencies(changed)) {
    must(runner("npm", ["ci", "--silent"], inClone), "Installing the new dependencies");
  }
  log(`Main changed .sandcastle/, so the next pass runs ${short(latest)}. The last good version is ${short(current)}.`);
  return "continue";
}

/** The part of a child process that {@link keepAwake} uses. */
export interface AwakeProcess {
  kill: () => unknown;
  on: (event: "error", handler: (error: Error) => void) => unknown;
}

/**
 * Keeps the Mac from idle sleep until the returned function runs, with
 * `caffeinate -i -w`, so the assertion also ends if the factory dies first.
 * Between issues nothing holds it, so the Mac may sleep.
 * @param spawnProcess Starts a process, as `child_process.spawn` does.
 * @param pid The factory's process id.
 * @returns A function that lets the Mac sleep again.
 */
export function keepAwake(
  spawnProcess: (command: string, commandArguments: string[]) => AwakeProcess,
  pid: number,
): () => void {
  const caffeinate = spawnProcess("caffeinate", ["-i", "-w", String(pid)]);
  // Without caffeinate (off macOS) the factory still runs; the Mac's sleep is not its concern there.
  caffeinate.on("error", () => {});
  return () => {
    caffeinate.kill();
  };
}
