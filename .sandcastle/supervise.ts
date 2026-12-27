import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { githubStatusBoard, macNotification, sendAlert, type GhCommand } from "./alerts.ts";
import { commandRunner, servicePaths, supervisePass } from "./service.ts";

/**
 * The process the LaunchAgent keeps alive (`npm run factory:service`). It runs
 * one factory pass at a time from the factory's clone, starting a pass at
 * most once a minute, so a new issue waits at most a minute when the factory
 * is idle. Between passes it moves to a newer factory, or back to the last
 * good one; `supervisePass` holds those decisions.
 */
const PASS_INTERVAL_MS = 60_000;

const paths = servicePaths(homedir());
const stamp = () => new Date().toISOString();
const log = (message: string) => console.log(`${stamp()} ${message}`);

const gh: GhCommand = (ghArguments, input) =>
  execFileSync("gh", ghArguments, { encoding: "utf8", ...(input ? { input } : {}) }).trim();
const notify = macNotification(commandRunner);
const alert = (message: string) => {
  console.error(`${stamp()} Alert for the owner: ${message}`);
  let notified = false;
  try {
    const owner = gh(["repo", "view", "--json", "owner", "--jq", ".owner.login"]);
    const notifyOnce = (text: string) => {
      notified = true;
      notify(text);
    };
    sendAlert(message, { owner, board: githubStatusBoard(gh, log), notify: notifyOnce });
  } catch (error) {
    // The service goes on without GitHub, so the owner still gets the notification and the log line.
    if (!notified) notify(message);
    log(`Could not comment the alert on the status issue: ${(error as Error).message}`);
  }
};

if (!existsSync(paths.clone) || realpathSync(process.cwd()) !== realpathSync(paths.clone)) {
  console.error(`The factory service runs from its own clone, ${paths.clone}, and this is ${process.cwd()}. Install it with \`npm run factory:install\`.`);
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
