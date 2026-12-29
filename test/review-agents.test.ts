import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentProvider } from '@ai-hero/sandcastle';
import {
  CODEX_BYPASS_FLAG,
  codexModel,
  reviewAgents,
  defineAgent,
  makeCodexReadOnly,
  readOnlyClaudeCode,
  readOnlyCodex,
} from '../scripts/review/agents.ts';
import { MODEL, defaultFamily } from '../src/core/workflow/kinds.ts';

// No test here runs an agent or calls a model: they build print commands and
// read the agents' definitions.
// Codex's model comes from its config, so these read a temporary one.
const codexHome = (config?: string) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'codex-home-'));
  if (config !== undefined) writeFileSync(path.join(directory, 'config.toml'), config);
  return directory;
};
beforeAll(() => {
  vi.stubEnv('CODEX_HOME', codexHome('model = "gpt-test"\n'));
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const PROMPT = { prompt: 'Say hi.' } as Parameters<AgentProvider['buildPrintCommand']>[0];

const fakeProvider = (command: string): AgentProvider => ({
  name: 'fake',
  env: {},
  captureSessions: false,
  buildPrintCommand: () => ({ command, stdin: 'Say hi.' }),
  parseStreamLine: () => [],
});

describe('review agents', () => {
  it('are Claude Code and Codex', () => {
    expect(reviewAgents().map((agent) => agent.name)).toEqual(['claude-code', 'codex']);
  });

  it('carry model IDs the harness accepts', () => {
    for (const agent of reviewAgents()) expect(agent.model).toMatch(MODEL);
  });

  it('derive each family from the provider segment of the model ID', () => {
    const families = Object.fromEntries(reviewAgents().map((agent) => [agent.name, agent.family]));
    expect(families).toEqual({ 'claude-code': 'anthropic', codex: 'openai' });
    for (const agent of reviewAgents()) expect(agent.family).toBe(defaultFamily(agent.model));
  });

  it('come from two different families', () => {
    expect(new Set(reviewAgents().map((agent) => agent.family)).size).toBe(2);
  });

  it('derive a gateway model family from its second segment', () => {
    const agent = defineAgent('codex', 'gateway/OpenAI/some-model', () => fakeProvider('x'));
    expect(agent.family).toBe('openai');
  });
});

describe('Claude Code', () => {
  const command = readOnlyClaudeCode().buildPrintCommand(PROMPT).command;

  it('does not skip permissions', () => {
    expect(command).not.toContain('--dangerously-skip-permissions');
    expect(command).not.toContain('bypassPermissions');
  });

  it('allows read-only commands and denies edits, pushes, gh and publishing', () => {
    for (const rule of ['Bash(git diff:*)', 'Bash(grep:*)']) expect(command).toContain(rule);
    for (const rule of ['Edit', 'Write', 'Bash(git push:*)', 'Bash(gh:*)', 'Bash(npm publish:*)']) {
      expect(command).toContain(rule);
    }
  });
});

describe("Codex's model", () => {
  it("is the top-level model in Codex's config", () => {
    const config =
      'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "high"\n\n[profiles.fast]\nmodel = "other"\n';
    expect(codexModel({ CODEX_HOME: codexHome(config) })).toBe('gpt-6.2-astra');
  });

  it('ignores a model set only inside a table', () => {
    expect(() =>
      codexModel({ CODEX_HOME: codexHome('[profiles.fast]\nmodel = "other"\n') })
    ).toThrow(/it sets none\. Add `model = "<name>"`/);
  });

  it('is read from ~/.codex without CODEX_HOME', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'home-'));
    mkdirSync(path.join(home, '.codex'));
    writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-home"\n');
    expect(codexModel({}, home)).toBe('gpt-home');
  });

  it('fails with the file to fix when there is no config', () => {
    const directory = codexHome();
    expect(() => codexModel({ CODEX_HOME: directory })).toThrow(
      `${path.join(directory, 'config.toml')}, and that file does not exist`
    );
  });

  it('is the model the review records and passes to Codex', () => {
    const codex = reviewAgents().find((agent) => agent.name === 'codex');
    expect(codex?.model).toBe('openai/gpt-test');
    expect(codex?.provider().buildPrintCommand(PROMPT).command).toContain("-m 'gpt-test'");
  });
});

describe('Codex', () => {
  it('runs in its read-only sandbox, never bypassing it', () => {
    const { command } = readOnlyCodex().buildPrintCommand(PROMPT);
    expect(command).toMatch(/^codex exec /);
    expect(command).toContain('--sandbox read-only');
    expect(command).toContain(`approval_policy="never"`);
    expect(command).not.toContain(CODEX_BYPASS_FLAG);
    expect(command).not.toContain('danger-full-access');
  });

  it('keeps the model and the rest of the command', () => {
    const provider = makeCodexReadOnly(
      fakeProvider(`codex exec --json ${CODEX_BYPASS_FLAG} -m 'm'`)
    );
    expect(provider.buildPrintCommand(PROMPT)).toEqual({
      command: `codex exec --json --sandbox read-only -c 'approval_policy="never"' -m 'm'`,
      stdin: 'Say hi.',
    });
  });

  it('refuses a command without the bypass flag to replace', () => {
    const provider = makeCodexReadOnly(
      fakeProvider(`codex exec --json -c 'sandbox_mode="danger-full-access"'`)
    );
    expect(() => provider.buildPrintCommand(PROMPT)).toThrow(/Refusing to run it/);
  });
});
