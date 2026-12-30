import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { commandRunner, repoName, servicePaths, supervisePass, type Runner } from "./service.ts";
import { githubStatusHost, macNotifier, sendAlerts, type Alert } from "./status.ts";

/**
 * The process the LaunchAgent keeps alive (`npm run factory:service`). It runs
 * one factory pass at a time from the factory's clone, starting a pass at
 * most once a minute, so a new issue waits at most a minute when the factory
 * is idle. Between passes it moves to a newer factory, or back to the last
 * good one; `supervisePass` holds those decisions.
 */
const PASS_INTERVAL_MS = 60_000;

const origin = commandRunner("git", ["remote", "get-url", "origin"]);
if (origin.status !== 0) {
  console.error(`The factory service runs from its own clone, and ${process.cwd()} has no \`origin\` remote. Install it with \`npm run factory:install\`.`);
  process.exit(1);
}
const repository = repoName(origin.stdout);
// The service starts in its clone, and the clone's parent holds the version files.
const paths = servicePaths(homedir(), repository, path.dirname(realpathSync(process.cwd())));
const stamp = () => new Date().toISOString();
const log = (message: string) => console.log(`${stamp()} ${message}`);

const inClone: Runner = (command, commandArguments, options = {}) =>
  commandRunner(command, commandArguments, { cwd: paths.clone, ...options });
const alert = (alerts: Alert[]) => {
  if (alerts.length === 0) return;
  const owner = inClone("gh", ["repo", "view", "--json", "owner", "--jq", ".owner.login"]);
  if (owner.status !== 0) {
    log(`The service could not read the repository's owner, so it sends no alert until the next pass: ${owner.stderr.trim()}`);
    return;
  }
  sendAlerts(alerts, { host: githubStatusHost(inClone), owner: owner.stdout.trim(), notify: macNotifier(inClone, `${repository} factory`), log });
};

if (path.basename(paths.clone) !== path.basename(process.cwd()) || !existsSync(paths.plist)) {
  console.error(`The factory service runs from the clone that \`npm run factory:install\` makes, and ${process.cwd()} is not one. Install it with \`npm run factory:install\`.`);
  process.exit(1);
}

for (;;) {
  const started = Date.now();
  try {
    if (supervisePass({ paths, runner: commandRunner, alert, log }) === "reload") {
      log("The supervisor changed, so it exits for launchd to start the new one.");
      process.exit(0);
    }
  } catch (error) {
    // A failed fetch (a network drop) must not stop the service. Its state is on disk, so the next pass picks it up.
    log(`The service could not finish this pass and retries in a minute: ${(error as Error).message}`);
  }
  const rest = PASS_INTERVAL_MS - (Date.now() - started);
  if (rest > 0) await new Promise((resolve) => setTimeout(resolve, rest));
}
