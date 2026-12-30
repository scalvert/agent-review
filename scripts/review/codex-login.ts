import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { run, type MountConfig, type RunOptions, type RunResult } from '@ai-hero/sandcastle';
import { seatbelt } from '@ai-hero/sandcastle/sandboxes/seatbelt';
import { codexModel } from './agents.js';

/**
What a sandbox needs for Codex to log in: its environment and the paths it mounts.
 */
export interface CodexSandbox {
  readonly env: Record<string, string>;
  readonly mounts: readonly MountConfig[];
}

/**
Where the host's Codex login is read from, and where the sandbox's copy is made.
 */
export interface CodexLoginOptions {
  /**
  The host's Codex home, by default `$CODEX_HOME` or `~/.codex`.
   */
  readonly hostHome?: string;
  /**
  The directory the sandbox's Codex home is created in, by default the system temp directory.
   */
  readonly tmp?: string;
}

/**
 * The host's Codex home: `$CODEX_HOME`, or `~/.codex`.
 * @param environment The environment to read `CODEX_HOME` from.
 * @param home The user's home directory.
 * @returns The directory's path.
 */
export function hostCodexHome(
  environment: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string {
  return environment.CODEX_HOME || path.join(home, '.codex');
}

/**
 * Codex features that reach past the sandbox: the apps and plugins of the
 * ChatGPT account Codex logs in with, which include a GitHub connector, and
 * the browser, computer use and image generation.
 */
export const DISABLED_CODEX_FEATURES = [
  'apps',
  'plugins',
  'remote_plugin',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'image_generation',
] as const;

/**
 * The `config.toml` of a review's Codex home: the model, and the features in
 * {@link DISABLED_CODEX_FEATURES} turned off.
 * @param model The model Codex runs, as Codex names it.
 * @returns The file's text.
 */
export function codexConfig(model: string): string {
  const features = DISABLED_CODEX_FEATURES.map((feature) => `${feature} = false\n`).join('');
  return `model = ${JSON.stringify(model)}\n\n[features]\n${features}`;
}

/**
 * Runs `use` with a Codex home made for one sandboxed run, then removes it.
 *
 * The sandbox has a private home, so Codex finds no login there. Mounting the
 * host's `~/.codex` would show the agent the owner's sessions, memories and
 * settings, so the run gets a temporary home instead: the `config.toml` from
 * {@link codexConfig}, and a copy of `auth.json`. Codex may refresh its tokens
 * during the run. A refresh can replace the refresh token, which makes the
 * host's copy stale, so a changed login is written back to the host after the
 * run, unless the host's login changed meanwhile.
 * @param model The model Codex runs, as Codex names it.
 * @param use Runs the agent in a sandbox with the given environment and mounts.
 * @param options Where the host's login is, and where the copy goes.
 * @returns What `use` returns.
 */
export async function withCodexLogin<T>(
  model: string,
  use: (sandbox: CodexSandbox) => Promise<T>,
  options: CodexLoginOptions = {}
): Promise<T> {
  const hostAuth = path.join(options.hostHome ?? hostCodexHome(), 'auth.json');
  if (!existsSync(hostAuth)) {
    throw new Error(
      `Codex has no login at ${hostAuth}. Run \`codex login\` on the host, then try again.`
    );
  }
  const before = readFileSync(hostAuth);
  const home = mkdtempSync(path.join(options.tmp ?? tmpdir(), 'ptal-codex-'));
  try {
    const sandboxAuth = path.join(home, 'auth.json');
    copyFileSync(hostAuth, sandboxAuth);
    chmodSync(sandboxAuth, 0o600);
    writeFileSync(path.join(home, 'config.toml'), codexConfig(model));
    try {
      return await use({
        env: { CODEX_HOME: home },
        mounts: [{ hostPath: home, sandboxPath: home }],
      });
    } finally {
      const after = readFileSync(sandboxAuth);
      if (!after.equals(before) && readFileSync(hostAuth).equals(before)) {
        writeFileSync(hostAuth, after);
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Runs a review agent in Sandcastle's seatbelt sandbox. A Codex agent gets a
 * login for the run from {@link withCodexLogin}; Claude Code logs in through
 * the environment Sandcastle passes in.
 * @param options The run's options, without the sandbox.
 * @param model The model a Codex agent runs, by default the one Codex's config sets.
 * @returns The run's result.
 */
export function runInSeatbelt(
  options: Omit<RunOptions, 'sandbox'>,
  model: () => string = codexModel
): Promise<RunResult> {
  if (options.agent.name !== 'codex') return run({ ...options, sandbox: seatbelt() });
  return withCodexLogin(model(), (sandbox) => run({ ...options, sandbox: seatbelt(sandbox) }));
}
