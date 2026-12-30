import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { run, type RunOptions, type RunResult } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import { codexModel } from "../scripts/review/agents.ts";
import { repoName } from "./service.ts";

/**
 * Where the factory keeps its agents' logins. `npm run factory:login` makes
 * them, and every sandboxed run reads them from here.
 *
 * The logins belong to the factory, not to the owner's own tools. Codex
 * rotates its refresh token on each refresh, so two homes sharing one login
 * break each other when a refresh's reply is lost. The factory signs in on its
 * own and keeps its own Codex home, so a broken factory login never breaks the
 * owner's Codex, and the owner's never breaks the factory's.
 */
export interface FactoryLogins {
  /** The directory that holds the logins. */
  readonly root: string;
  /** The Codex home the factory's Codex runs with, holding its `auth.json`. */
  readonly codexHome: string;
  /** The file that holds the Claude Code token from `claude setup-token`. */
  readonly claudeTokenFile: string;
}

/**
 * The logins of the factory for one repository, in
 * `~/.local/state/sandcastle-factory/<repository>`. The path depends only on
 * the home directory and the repository, so every checkout, the service's
 * clone and the service under launchd find the same logins.
 * @param repository The repository's name, as {@link repoName} gives it.
 * @param home The user's home directory.
 * @returns The paths of the logins.
 */
export function factoryLogins(repository: string, home: string = homedir()): FactoryLogins {
  const root = path.join(home, ".local", "state", "sandcastle-factory", repository);
  return { root, codexHome: path.join(root, "codex"), claudeTokenFile: path.join(root, "claude-token") };
}

/**
 * The logins of the factory for the repository checked out in `cwd`, named
 * after its `origin` remote.
 * @param cwd A directory inside the checkout.
 * @returns The paths of the logins.
 */
export function checkoutLogins(cwd: string = process.cwd()): FactoryLogins {
  const origin = execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8" });
  return factoryLogins(repoName(origin));
}

/** The command that makes the logins, named in every error about a missing one. */
export const LOGIN_COMMAND = "npm run factory:login";

/**
 * The agents whose logins are missing.
 * @param logins The logins to check.
 * @returns `claude` and `codex`, each when its login is missing.
 */
export function missingLogins(logins: FactoryLogins): string[] {
  const missing: string[] = [];
  if (!existsSync(logins.claudeTokenFile)) missing.push("claude");
  if (!existsSync(path.join(logins.codexHome, "auth.json"))) missing.push("codex");
  return missing;
}

/**
 * Reads the Claude Code token.
 * @param logins The logins to read it from.
 * @returns The token.
 */
export function claudeToken(logins: FactoryLogins): string {
  const token = existsSync(logins.claudeTokenFile) ? readFileSync(logins.claudeTokenFile, "utf8").trim() : "";
  if (!token) throw new Error(`The factory has no Claude login at ${logins.claudeTokenFile}. Run \`${LOGIN_COMMAND}\`, then try again.`);
  return token;
}

/**
 * Stores the Claude Code token, readable only by the owner.
 * @param logins The logins to store it in.
 * @param token The token from `claude setup-token`.
 */
export function storeClaudeToken(logins: FactoryLogins, token: string): void {
  mkdirSync(logins.root, { recursive: true, mode: 0o700 });
  writeFileSync(logins.claudeTokenFile, `${token.trim()}\n`, { mode: 0o600 });
  chmodSync(logins.claudeTokenFile, 0o600);
}

/**
 * Codex features that reach past the sandbox: the apps and plugins of the
 * ChatGPT account Codex logs in with, which include a GitHub connector, and
 * the browser, computer use and image generation.
 */
export const DISABLED_CODEX_FEATURES = [
  "apps",
  "plugins",
  "remote_plugin",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "computer_use",
  "image_generation",
] as const;

/**
 * The `config.toml` of the factory's Codex home: the model, and the features
 * in {@link DISABLED_CODEX_FEATURES} turned off.
 * @param model The model Codex runs, as Codex names it.
 * @returns The file's text.
 */
export function codexConfig(model: string): string {
  const features = DISABLED_CODEX_FEATURES.map((feature) => `${feature} = false\n`).join("");
  return `model = ${JSON.stringify(model)}\n\n[features]\n${features}`;
}

/**
 * The environment and mounts a sandbox needs for an agent to log in. Claude
 * Code gets its token in the environment. Codex gets the factory's Codex home,
 * mounted so that Codex can refresh its login there, with the config from
 * {@link codexConfig} written before each run.
 * @param agent The agent provider's name: `codex`, or another for Claude Code.
 * @param logins The factory's logins.
 * @param model The model a Codex agent runs.
 * @returns The options for `seatbelt`.
 */
export function sandboxLogin(agent: string, logins: FactoryLogins, model: () => string): Parameters<typeof seatbelt>[0] {
  if (agent !== "codex") return { env: { CLAUDE_CODE_OAUTH_TOKEN: claudeToken(logins) } };
  if (!existsSync(path.join(logins.codexHome, "auth.json"))) {
    throw new Error(`The factory has no Codex login in ${logins.codexHome}. Run \`${LOGIN_COMMAND}\`, then try again.`);
  }
  writeFileSync(path.join(logins.codexHome, "config.toml"), codexConfig(model()));
  return {
    env: { CODEX_HOME: logins.codexHome },
    mounts: [{ hostPath: logins.codexHome, sandboxPath: logins.codexHome }],
  };
}

/**
 * Runs an agent in Sandcastle's seatbelt sandbox, logged in with the factory's
 * logins.
 * @param options The run's options, without the sandbox.
 * @param logins The factory's logins, by default those of the current checkout's repository.
 * @param model The model a Codex agent runs, by default the one Codex's config sets.
 * @returns The run's result.
 */
export function runInSeatbelt(
  options: Omit<RunOptions, "sandbox">,
  logins: FactoryLogins = checkoutLogins(),
  model: () => string = codexModel,
): Promise<RunResult> {
  return run({ ...options, sandbox: seatbelt(sandboxLogin(options.agent.name, logins, model)) });
}
