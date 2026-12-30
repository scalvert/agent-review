import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { checkoutLogins, missingLogins, storeClaudeToken } from "./logins.ts";

/**
 * Signs the factory's agents in, once, and proves that they work.
 *
 *   npm run factory:login                       sign in each agent that has no login yet
 *   npm run factory:login -- --renew codex      sign Codex in again; also `claude`
 *
 * The logins go to `~/.local/state/sandcastle-factory/<repo>`, where every
 * sandboxed run and the service read them. Claude Code signs in with
 * `claude setup-token`, whose token you paste here, or with the token an
 * older `.sandcastle/.env` holds. Codex signs in with `codex login` into the
 * factory's own Codex home, so it never shares a login with your own Codex.
 * Then it checks the GitHub account gh uses and runs `npm run review:smoke`,
 * which has each agent run a command in the sandbox.
 */
const { values } = parseArgs({ options: { renew: { type: "string", multiple: true } } });
const renew = new Set(values.renew ?? []);
for (const agent of renew) {
  if (agent !== "claude" && agent !== "codex") {
    console.error(`--renew takes claude or codex, not ${agent}.`);
    process.exit(2);
  }
}

/**
 * Asks for a secret without echoing it.
 * @param question The prompt to print.
 * @returns The answer, trimmed.
 */
async function askSecret(question: string): Promise<string> {
  process.stdout.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const prompt = createInterface({ input: process.stdin, output: silent, terminal: true });
  const answer = await prompt.question("");
  prompt.close();
  process.stdout.write("\n");
  return answer.trim();
}

/**
 * The Claude Code token in the checkout's `.sandcastle/.env`, where the
 * factory read it before it had its own logins.
 * @returns The token, or nothing when the file has none.
 */
function tokenFromEnvironmentFile(): string | undefined {
  const file = path.join(".sandcastle", ".env");
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith("CLAUDE_CODE_OAUTH_TOKEN="));
  return line?.slice("CLAUDE_CODE_OAUTH_TOKEN=".length).trim().replace(/^["']|["']$/g, "") || undefined;
}

try {
  const logins = checkoutLogins();
  mkdirSync(logins.root, { recursive: true, mode: 0o700 });
  const missing = new Set(missingLogins(logins));

  if (renew.has("claude") || missing.has("claude")) {
    const fromFile = renew.has("claude") ? undefined : tokenFromEnvironmentFile();
    if (fromFile) {
      storeClaudeToken(logins, fromFile);
      console.log(`Claude: copied the token from .sandcastle/.env to ${logins.claudeTokenFile}.`);
    } else {
      console.log("Claude: signing in with `claude setup-token`.");
      if (spawnSync("claude", ["setup-token"], { stdio: "inherit" }).status !== 0) throw new Error("`claude setup-token` failed.");
      const token = await askSecret("Paste the token it printed: ");
      if (!token.startsWith("sk-ant-")) throw new Error("That is not a Claude Code token: it should start with sk-ant-.");
      storeClaudeToken(logins, token);
      console.log(`Claude: stored the token in ${logins.claudeTokenFile}.`);
    }
  } else {
    console.log(`Claude: signed in, in ${logins.claudeTokenFile}.`);
  }

  if (renew.has("codex") || missing.has("codex")) {
    console.log(`Codex: signing in with \`codex login\`, into ${logins.codexHome}.`);
    mkdirSync(logins.codexHome, { recursive: true, mode: 0o700 });
    const login = spawnSync("codex", ["login"], { stdio: "inherit", env: { ...process.env, CODEX_HOME: logins.codexHome } });
    if (login.status !== 0 || missingLogins(logins).includes("codex")) throw new Error("`codex login` did not finish.");
  } else {
    console.log(`Codex: signed in, in ${logins.codexHome}.`);
  }

  const github = spawnSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" });
  if (github.status !== 0) {
    throw new Error(`GitHub: gh is not signed in here.\n${github.stderr.trim()}\nSign gh in for this directory, then run this again.`);
  }
  console.log(`GitHub: gh uses ${github.stdout.trim()}.`);

  console.log("Checking that each agent runs in the sandbox:");
  const smoke = spawnSync("tsx", ["scripts/review/smoke.ts"], { stdio: "inherit" });
  if (smoke.status !== 0) throw new Error("An agent did not run. Fix its login with `npm run factory:login -- --renew <agent>`.");
  console.log("The factory's logins work.");
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
