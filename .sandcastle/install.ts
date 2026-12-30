import { homedir, userInfo } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { factoryLogins, LOGIN_COMMAND, missingLogins } from "./logins.ts";
import { commandRunner, defaultServiceRoot, installService, repoName, uninstallService } from "./service.ts";

/**
 * Installs or removes the factory's LaunchAgent on the owner's Mac.
 *
 *   npm run factory:install                    clone next to this checkout, check, write the plist and load it
 *   npm run factory:install -- --dir <path>    keep the clone and its state in <path> instead
 *   npm run factory:uninstall                  stop the service and remove the plist
 *
 * The owner runs these on the host, because installing a service is their call.
 * Install needs the agents' logins, so `npm run factory:login` comes first.
 */
const { positionals, values } = parseArgs({ allowPositionals: true, options: { dir: { type: "string" } } });
const action = positionals[0];
if (action !== "install" && action !== "uninstall") {
  console.error("Usage: npm run factory:install [-- --dir <path>], or npm run factory:uninstall [-- --dir <path>]");
  process.exit(2);
}

const git = (gitArguments: string[], missing: string) => {
  const result = commandRunner("git", gitArguments);
  if (result.status !== 0) throw new Error(missing);
  return result.stdout.trim();
};

try {
  const origin = git(["remote", "get-url", "origin"], "This checkout has no `origin` remote, which names the factory and its clone. Run the installer from a clone of the repository.");
  // The main checkout, not a linked worktree, so the default clone sits beside the repository itself.
  const checkout = path.dirname(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], "The installer must run inside a git checkout."));
  const root = values.dir ? path.resolve(values.dir) : defaultServiceRoot(checkout, repoName(origin));
  if (action === "install") {
    const missing = missingLogins(factoryLogins(repoName(origin)));
    if (missing.length > 0) {
      throw new Error(`The factory has no ${missing.join(" or ")} login. Run \`${LOGIN_COMMAND}\`, then \`npm run factory:install\` again.`);
    }
  }
  const machine = { home: homedir(), uid: process.getuid?.() ?? 0, platform: process.platform, runner: commandRunner, origin, root };
  const done =
    action === "install"
      ? installService({ ...machine, searchPath: process.env.PATH ?? "", user: userInfo().username })
      : uninstallService(machine);
  for (const line of done) console.log(line);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
