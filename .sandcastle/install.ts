import { homedir } from "node:os";
import { commandRunner, installService, uninstallService } from "./service.ts";

/**
 * Installs or removes the factory's LaunchAgent on the owner's Mac.
 *
 *   npm run factory:install      clone, write the plist and load it
 *   npm run factory:uninstall    stop the service and remove the plist
 *
 * The owner runs these on the host, because installing a service is their call.
 */
const action = process.argv[2];
if (action !== "install" && action !== "uninstall") {
  console.error("Usage: npm run factory:install, or npm run factory:uninstall");
  process.exit(2);
}

const machine = { home: homedir(), uid: process.getuid?.() ?? 0, platform: process.platform, runner: commandRunner };
try {
  let done: string[];
  if (action === "install") {
    const origin = commandRunner("git", ["remote", "get-url", "origin"]);
    if (origin.status !== 0) {
      throw new Error("This checkout has no `origin` remote to clone the factory from. Run the installer from a clone of the repository.");
    }
    done = installService({ ...machine, origin: origin.stdout.trim(), searchPath: process.env.PATH ?? "" });
  } else {
    done = uninstallService(machine);
  }
  for (const line of done) console.log(line);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
