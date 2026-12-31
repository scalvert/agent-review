import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { commandRunner, must, repoName, servicePaths, supervisePass } from "./service.ts";
import { ghTracker, macNotifier, sendAlerts, type Alert } from "./status.ts";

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

// Read when the first alert is raised, not at startup, so a network drop
// while launchd starts the supervisor does not stop it.
let owner: string | undefined;
const alert = (raised: Alert) => {
  try {
    owner ??= must(commandRunner("gh", ["repo", "view", "--json", "owner", "--jq", ".owner.login"]), "Reading the repository's owner");
  } catch (error) {
    log(`Could not send alert ${raised.key} (${raised.message}); the next pass tries again: ${(error as Error).message}`);
    return;
  }
  sendAlerts([raised], { tracker: ghTracker(commandRunner, owner), notify: macNotifier(commandRunner, `${repository} factory`), owner, log });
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
