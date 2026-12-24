import { describe, expect, it } from 'vitest';
import type { AgentProvider } from '@ai-hero/sandcastle';
import {
  CODEX_BYPASS_FLAG,
  REVIEW_AGENTS,
  defineAgent,
  makeCodexReadOnly,
  readOnlyClaudeCode,
  readOnlyCodex,
} from '../scripts/review/agents.js';
import { MODEL, defaultFamily } from '../src/core/workflow/kinds.mjs';

// No test here runs an agent or calls a model: they build print commands and
// read the agents' definitions.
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
    expect(REVIEW_AGENTS.map((agent) => agent.name)).toEqual(['claude-code', 'codex']);
  });

  it('carry model IDs the harness accepts', () => {
    for (const agent of REVIEW_AGENTS) expect(agent.model).toMatch(MODEL);
  });

  it('derive each family from the provider segment of the model ID', () => {
    const families = Object.fromEntries(REVIEW_AGENTS.map((agent) => [agent.name, agent.family]));
    expect(families).toEqual({ 'claude-code': 'anthropic', codex: 'openai' });
    for (const agent of REVIEW_AGENTS) expect(agent.family).toBe(defaultFamily(agent.model));
  });

  it('come from two different families', () => {
    expect(new Set(REVIEW_AGENTS.map((agent) => agent.family)).size).toBe(2);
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
