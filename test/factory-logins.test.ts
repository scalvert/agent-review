import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DISABLED_CODEX_FEATURES,
  claudeToken,
  codexConfig,
  factoryLogins,
  missingLogins,
  sandboxLogin,
  storeClaudeToken,
} from '../.sandcastle/logins.ts';

/**
 * The factory's logins under a temporary home, with no login in them. No test
 * here reads the real logins.
 * @returns The logins' paths.
 */
function logins() {
  const home = mkdtempSync(path.join(tmpdir(), 'factory-logins-'));
  return factoryLogins('widget', home);
}

/**
 * Logins with a fake Codex login in the factory's Codex home.
 * @returns The logins' paths.
 */
function withCodex() {
  const paths = logins();
  mkdirSync(paths.codexHome, { recursive: true });
  writeFileSync(path.join(paths.codexHome, 'auth.json'), '{"tokens":"fake"}');
  return paths;
}

describe('factoryLogins', () => {
  it('keeps the logins under the home, named after the repository', () => {
    const paths = factoryLogins('widget', '/home/someone');
    expect(paths).toEqual({
      root: '/home/someone/.local/state/sandcastle-factory/widget',
      codexHome: '/home/someone/.local/state/sandcastle-factory/widget/codex',
      claudeTokenFile: '/home/someone/.local/state/sandcastle-factory/widget/claude-token',
    });
  });

  it('names each missing login', () => {
    const paths = logins();
    expect(missingLogins(paths)).toEqual(['claude', 'codex']);
    storeClaudeToken(paths, 'sk-ant-test');
    expect(missingLogins(paths)).toEqual(['codex']);
  });
});

describe('the Claude token', () => {
  it('is stored readable only by the owner and read back trimmed', () => {
    const paths = logins();
    storeClaudeToken(paths, '  sk-ant-test\n');
    expect(statSync(paths.claudeTokenFile).mode & 0o777).toBe(0o600);
    expect(claudeToken(paths)).toBe('sk-ant-test');
  });

  it('tells the owner to log in when it is missing', () => {
    expect(() => claudeToken(logins())).toThrow(/no Claude login .* Run `npm run factory:login`/);
  });
});

describe('sandboxLogin', () => {
  it('gives Claude Code its token in the environment', () => {
    const paths = logins();
    storeClaudeToken(paths, 'sk-ant-test');
    expect(sandboxLogin('claude-code', paths, () => 'unused')).toEqual({
      env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-test' },
    });
  });

  it("mounts the factory's Codex home with the review config", () => {
    const paths = withCodex();
    expect(sandboxLogin('codex', paths, () => 'gpt-test')).toEqual({
      env: { CODEX_HOME: paths.codexHome },
      mounts: [{ hostPath: paths.codexHome, sandboxPath: paths.codexHome }],
    });
    expect(readFileSync(path.join(paths.codexHome, 'config.toml'), 'utf8')).toBe(
      codexConfig('gpt-test')
    );
    expect(readFileSync(path.join(paths.codexHome, 'auth.json'), 'utf8')).toBe('{"tokens":"fake"}');
  });

  it('refuses a Codex run without a login and writes nothing', () => {
    const paths = logins();
    expect(() => sandboxLogin('codex', paths, () => 'gpt-test')).toThrow(
      /no Codex login .* Run `npm run factory:login`/
    );
    expect(existsSync(paths.codexHome)).toBe(false);
  });
});

describe('codexConfig', () => {
  it('sets the model and turns off every feature that reaches past the sandbox', () => {
    const config = codexConfig('gpt-test');
    expect(config.startsWith('model = "gpt-test"\n\n[features]\n')).toBe(true);
    for (const feature of DISABLED_CODEX_FEATURES) {
      expect(config).toContain(`${feature} = false\n`);
    }
  });
});
