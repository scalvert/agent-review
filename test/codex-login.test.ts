import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hostCodexHome, withCodexLogin } from '../scripts/review/codex-login.ts';
import { readOnlyCodex } from '../scripts/review/agents.ts';

/**
 * A temporary host Codex home with no login, and a directory for the run's home.
 * No test here reads the real login.
 * @returns The host home, the run's parent directory and the host login's path.
 */
function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-login-'));
  const hostHome = path.join(root, 'host');
  const temporary = path.join(root, 'tmp');
  mkdirSync(hostHome);
  mkdirSync(temporary);
  return { hostHome, tmp: temporary, hostAuth: path.join(hostHome, 'auth.json') };
}

/**
 * A temporary host Codex home with a fake login.
 * @returns The paths {@link setup} returns.
 */
function machine() {
  const paths = setup();
  writeFileSync(paths.hostAuth, '{"tokens":"old"}');
  return paths;
}

describe('withCodexLogin', () => {
  it('gives the run a home with the login and only the model set', async () => {
    const { hostHome, tmp } = machine();
    const seen = await withCodexLogin(
      'gpt-test',
      async ({ env, mounts }) => {
        const home = env.CODEX_HOME!;
        return {
          home,
          mounts,
          auth: readFileSync(path.join(home, 'auth.json'), 'utf8'),
          authMode: statSync(path.join(home, 'auth.json')).mode & 0o777,
          config: readFileSync(path.join(home, 'config.toml'), 'utf8'),
        };
      },
      { hostHome, tmp }
    );
    expect(path.dirname(seen.home)).toBe(tmp);
    expect(seen.mounts).toEqual([{ hostPath: seen.home, sandboxPath: seen.home }]);
    expect(seen.auth).toBe('{"tokens":"old"}');
    expect(seen.authMode).toBe(0o600);
    expect(seen.config).toBe('model = "gpt-test"\n');
    expect(existsSync(seen.home)).toBe(false);
  });

  it('writes a refreshed login back to the host', async () => {
    const { hostHome, tmp, hostAuth } = machine();
    await withCodexLogin(
      'gpt-test',
      async ({ env }) => writeFileSync(path.join(env.CODEX_HOME!, 'auth.json'), '{"tokens":"new"}'),
      { hostHome, tmp }
    );
    expect(readFileSync(hostAuth, 'utf8')).toBe('{"tokens":"new"}');
  });

  it('keeps the host login when the host refreshed it during the run', async () => {
    const { hostHome, tmp, hostAuth } = machine();
    await withCodexLogin(
      'gpt-test',
      async ({ env }) => {
        writeFileSync(hostAuth, '{"tokens":"host"}');
        writeFileSync(path.join(env.CODEX_HOME!, 'auth.json'), '{"tokens":"sandbox"}');
      },
      { hostHome, tmp }
    );
    expect(readFileSync(hostAuth, 'utf8')).toBe('{"tokens":"host"}');
  });

  it('writes a refreshed login back and removes the home when the run fails', async () => {
    const { hostHome, tmp, hostAuth } = machine();
    let home = '';
    await expect(
      withCodexLogin(
        'gpt-test',
        async ({ env }) => {
          home = env.CODEX_HOME!;
          writeFileSync(path.join(home, 'auth.json'), '{"tokens":"new"}');
          throw new Error('agent failed');
        },
        { hostHome, tmp }
      )
    ).rejects.toThrow('agent failed');
    expect(readFileSync(hostAuth, 'utf8')).toBe('{"tokens":"new"}');
    expect(existsSync(home)).toBe(false);
  });

  it('refuses to run when the host has no login', async () => {
    const { hostHome, tmp } = setup();
    let isRan = false;
    await expect(
      withCodexLogin(
        'gpt-test',
        async () => {
          isRan = true;
        },
        { hostHome, tmp }
      )
    ).rejects.toThrow(/Codex has no login at .*auth\.json\. Run `codex login`/);
    expect(isRan).toBe(false);
  });
});

describe('hostCodexHome', () => {
  it('reads CODEX_HOME, or else ~/.codex', () => {
    expect(hostCodexHome({ CODEX_HOME: '/codex' }, '/home/me')).toBe('/codex');
    expect(hostCodexHome({}, '/home/me')).toBe(path.join('/home/me', '.codex'));
  });
});

describe('readOnlyCodex', () => {
  it('does not capture sessions, which live in a Codex home made for the run', () => {
    expect(readOnlyCodex('gpt-test').captureSessions).toBe(false);
  });
});
