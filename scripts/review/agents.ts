import { claudeCode, codex, type AgentProvider } from '@ai-hero/sandcastle';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { defaultFamily } from '../../src/index.ts';

/**
 * The agents a review runs: Claude Code and Codex, two model families, so the
 * harness can meet `minFamilies` and give each finding a verifier from a
 * family other than its author's.
 *
 * Each agent carries the `provider/model` ID the harness records and the
 * family derived from it the way `docs/workflow.md` describes: the provider
 * segment of the ID. Both run read-only. They may read files and run
 * read-only commands such as `git` and `grep`. They may not edit files, push,
 * run `gh` or publish.
 */
export interface ReviewAgent {
  /**
  A short name for logs and the smoke test.
   */
  readonly name: 'claude-code' | 'codex';
  /**
  The `provider/model` ID the harness records for the agent's runs.
   */
  readonly model: string;
  /**
  The model family, derived from `model`.
   */
  readonly family: string;
  /**
  Builds the Sandcastle agent provider that runs the agent read-only.
   */
  readonly provider: () => AgentProvider;
}

/**
The Claude model, as Claude Code names it.
 */
export const CLAUDE_MODEL = 'claude-opus-5-5';
/**
 * The model Codex runs: the top-level `model` setting in Codex's own config,
 * `$CODEX_HOME/config.toml` or else `~/.codex/config.toml`. The review takes
 * it from there instead of naming one, because which models work depends on
 * how Codex logs in: a ChatGPT login refuses models that an API key accepts.
 * @param environment The variables to read `CODEX_HOME` from.
 * @param home The user's home directory.
 * @returns The model's name, as Codex names it.
 */
export function codexModel(
  environment: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string {
  const file = path.join(environment.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
  // Settings after the first [table] header belong to that table, such as a profile's model.
  const firstTable = lines.findIndex((line) => line.trimStart().startsWith('['));
  const topLevel = firstTable === -1 ? lines : lines.slice(0, firstTable);
  const model = topLevel.map((line) => /^\s*model\s*=\s*"([^"]+)"/.exec(line)?.[1]).find(Boolean);
  if (!model) {
    throw new Error(
      `The Codex reviewer runs the model set in ${file}, and ${existsSync(file) ? 'it sets none' : 'that file does not exist'}. Add \`model = "<name>"\` at the top of it, naming a model your Codex login can use.`
    );
  }
  return model;
}

/**
 * Commands a reviewer may run. Each is read-only: it reads the repository or
 * its history and changes nothing.
 */
export const READ_ONLY_COMMANDS = [
  'git diff',
  'git log',
  'git show',
  'git status',
  'git blame',
  'git ls-files',
  'git rev-parse',
  'git merge-base',
  'grep',
  'rg',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
] as const;

/**
 * What a reviewer must never do. Claude Code denies these outright; Codex's
 * read-only sandbox refuses every write and all network access, which covers
 * them.
 */
export const DENIED_TOOLS = [
  'Edit',
  'Write',
  'NotebookEdit',
  'WebFetch',
  'Bash(git commit:*)',
  'Bash(git push:*)',
  'Bash(git tag:*)',
  'Bash(git merge:*)',
  'Bash(git rebase:*)',
  'Bash(git reset:*)',
  'Bash(git checkout:*)',
  'Bash(gh:*)',
  'Bash(npm publish:*)',
  'Bash(npm version:*)',
  'Bash(rm:*)',
] as const;

/**
 * Claude Code, read-only by permissions. In `dontAsk` mode a headless agent is
 * refused any tool not allowed here, and the deny list wins over the allow
 * list.
 * @param model The Claude model, as Claude Code names it.
 * @returns The Sandcastle agent provider.
 */
export function readOnlyClaudeCode(model: string = CLAUDE_MODEL): AgentProvider {
  return claudeCode(model, {
    permissionMode: 'dontAsk',
    config: {
      permissions: {
        allow: [
          'Read',
          'Grep',
          'Glob',
          ...READ_ONLY_COMMANDS.map((command) => `Bash(${command}:*)`),
        ],
        deny: [...DENIED_TOOLS],
      },
    },
  });
}

/**
The flag Sandcastle gives Codex by default, which turns its sandbox off.
 */
export const CODEX_BYPASS_FLAG = '--dangerously-bypass-approvals-and-sandbox';
/**
The flags that replace it: Codex's own read-only sandbox, never asking.
 */
export const CODEX_READ_ONLY_FLAGS = `--sandbox read-only -c 'approval_policy="never"'`;

/**
 * Makes a Codex provider read-only. Sandcastle runs Codex with its sandbox
 * bypassed and has no option for a read-only one, so this swaps the bypass
 * flag in the print command for Codex's read-only sandbox, under which a
 * command may read but not write files or reach the network. It refuses to
 * build a command when the bypass flag is missing, rather than run Codex with
 * whatever sandbox a newer Sandcastle chose.
 * @param base The Codex provider from Sandcastle's `codex()`.
 * @returns The same provider, with a read-only print command.
 */
export function makeCodexReadOnly(base: AgentProvider): AgentProvider {
  return {
    ...base,
    buildPrintCommand(options) {
      const printCommand = base.buildPrintCommand(options);
      const parts = printCommand.command.split(` ${CODEX_BYPASS_FLAG}`);
      if (parts.length !== 2) {
        throw new Error(
          `Expected the Codex command to carry ${CODEX_BYPASS_FLAG} once, so it could be made read-only. Refusing to run it.`
        );
      }
      return { ...printCommand, command: parts.join(` ${CODEX_READ_ONLY_FLAGS}`) };
    },
  };
}

/**
 * Codex, read-only by its own sandbox. Sandcastle's session capture looks for
 * the session under the sandbox's `~/.codex`, and a review runs Codex with its
 * own `CODEX_HOME` (see `withCodexLogin`), so capture is off. A review is
 * never resumed.
 * @param model The Codex model, as Codex names it.
 * @returns The Sandcastle agent provider.
 */
export function readOnlyCodex(model: string = codexModel()): AgentProvider {
  return makeCodexReadOnly(codex(model, { captureSessions: false }));
}

/**
 * Describes a review agent, deriving its family from its `provider/model` ID.
 * @param name The agent's short name.
 * @param model The `provider/model` ID the harness records.
 * @param provider Builds the read-only Sandcastle agent provider.
 * @returns The agent.
 */
export function defineAgent(
  name: ReviewAgent['name'],
  model: string,
  provider: () => AgentProvider
): ReviewAgent {
  return { name, model, family: defaultFamily(model), provider };
}

/**
 * The two agents a review uses, one per model family.
 * @returns Claude Code, and Codex on the model its config sets.
 */
export function reviewAgents(): ReviewAgent[] {
  const model = codexModel();
  return [
    defineAgent('claude-code', `anthropic/${CLAUDE_MODEL}`, () => readOnlyClaudeCode()),
    defineAgent('codex', `openai/${model}`, () => readOnlyCodex(model)),
  ];
}
